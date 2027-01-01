import { spawn } from "child_process";
import {
  ImageAttachment,
  SendTurnRequest,
  SendTurnResult,
} from "../../types";
import { needsWindowsShell } from "../base";
import { encodeImageBlock } from "./adapterUtils";

export interface StreamJsonRunnerConfig {
  providerLabel: string;
  cliLabel: string;
  turnIdPrefix: string;
  command: string;
  env: NodeJS.ProcessEnv;
  resolveCwd: (sessionId: string, defaultCwd: string) => string;
  buildArgs: (opts: {
    sessionId: string;
    vaultPath?: string;
    model?: string;
  }) => string[];
  formatToolLabel?: (name: string, input: unknown) => string;
  formatError?: (rawError: string) => string;
}

interface SingleStreamTurnResult {
  sessionId: string;
  replyText: string;
  turnId?: string;
  model?: string;
  toolsUsed: string[];
  error?: string;
}

/**
 * Unified NDJSON `stream-json` turn executor shared by Claude Code and WorkBuddy / CodeBuddy.
 * Handles process lifecycle, AbortSignal, cancel-and-resend mid-turn Steering,
 * base64 multimodal images, streaming progress updates, and verified `syncCursor` reporting.
 */
export async function runStreamJsonTurn(
  request: SendTurnRequest,
  config: StreamJsonRunnerConfig
): Promise<SendTurnResult> {
  const startedAt = Date.now();
  let activeSessionId = request.threadId?.trim() || "";
  let currentPrompt = request.prompt;
  let currentImages = request.images ?? [];
  const allToolsUsed: string[] = [];

  const state: {
    steerPending: { prompt: string; images?: ImageAttachment[] } | null;
    currentChild: ReturnType<typeof spawn> | null;
    steerInterrupting: boolean;
    userAborted: boolean;
  } = {
    steerPending: null,
    currentChild: null,
    steerInterrupting: false,
    userAborted: false,
  };

  const onOuterAbort = () => {
    state.userAborted = true;
    if (state.currentChild && !state.currentChild.killed) {
      try {
        state.currentChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };
  if (request.signal) {
    if (request.signal.aborted) {
      throw new Error("任务已被用户中止");
    }
    request.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  request.onSteerReady?.({
    mode: "cancel-and-resend",
    steer: async (steerText: string, images?: ImageAttachment[]) => {
      if (state.userAborted) {
        return { mode: "cancel-and-resend", accepted: false };
      }
      if (state.steerPending) {
        state.steerPending = {
          prompt: `${state.steerPending.prompt}\n\n${steerText}`,
          images: [...(state.steerPending.images ?? []), ...(images ?? [])],
        };
      } else {
        state.steerPending = { prompt: steerText, images };
      }
      state.steerInterrupting = true;
      request.onProgress?.({
        stage: "thinking",
        message: "收到中途纠偏，正在同会话转向新指令...",
      });
      if (state.currentChild && !state.currentChild.killed) {
        try {
          state.currentChild.kill("SIGINT");
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (
            state.currentChild &&
            !state.currentChild.killed &&
            state.steerInterrupting
          ) {
            try {
              state.currentChild.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }, 1500);
      }
      return { mode: "cancel-and-resend", accepted: true };
    },
  });

  try {
    while (true) {
      if (state.userAborted) {
        throw new Error("任务已被用户中止");
      }

      state.steerInterrupting = false;
      const spawnCwd = config.resolveCwd(activeSessionId, request.cwd);
      const args = config.buildArgs({
        sessionId: activeSessionId,
        vaultPath: request.vaultPath,
        model: request.model,
      });

      request.onProgress?.({
        stage: "starting",
        message: activeSessionId
          ? `正在通过 ${config.providerLabel} 续接会话...`
          : `正在通过 ${config.providerLabel} 启动新会话...`,
      });

      const runResult = await executeSingleStreamTurn({
        command: config.command,
        args,
        cwd: spawnCwd,
        env: config.env,
        prompt: currentPrompt,
        images: currentImages,
        providerLabel: config.providerLabel,
        cliLabel: config.cliLabel,
        turnIdPrefix: config.turnIdPrefix,
        formatToolLabel: config.formatToolLabel,
        onChild: (child) => {
          state.currentChild = child;
        },
        onSessionId: (sid) => {
          if (sid) activeSessionId = sid;
        },
        onProgress: request.onProgress,
      });
      state.currentChild = null;

      for (const tool of runResult.toolsUsed) {
        if (!allToolsUsed.includes(tool)) allToolsUsed.push(tool);
      }
      if (runResult.sessionId) {
        activeSessionId = runResult.sessionId;
      }

      if (state.userAborted) {
        throw new Error("任务已被用户中止");
      }

      if (state.steerPending) {
        const next = state.steerPending;
        state.steerPending = null;
        currentPrompt = `[Mid-turn Steering from @me]\n${next.prompt}`;
        currentImages = next.images ?? [];
        continue;
      }

      if (runResult.error) {
        const formatted = config.formatError
          ? config.formatError(runResult.error)
          : runResult.error;
        throw new Error(formatted);
      }

      const replyText = runResult.replyText.trim();
      if (!replyText) {
        throw new Error(`${config.providerLabel} 未返回有效回复文本`);
      }

      return {
        threadId: activeSessionId,
        replyText,
        turnId: runResult.turnId,
        syncCursor: runResult.turnId,
        durationMs: Date.now() - startedAt,
        toolsUsed: allToolsUsed,
        model: runResult.model || request.model,
      };
    }
  } finally {
    request.signal?.removeEventListener("abort", onOuterAbort);
    if (state.currentChild && !state.currentChild.killed) {
      try {
        state.currentChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

function executeSingleStreamTurn(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  images: ImageAttachment[];
  providerLabel: string;
  cliLabel: string;
  turnIdPrefix: string;
  formatToolLabel?: (name: string, input: unknown) => string;
  onChild: (child: ReturnType<typeof spawn>) => void;
  onSessionId: (sid: string) => void;
  onProgress?: SendTurnRequest["onProgress"];
}): Promise<SingleStreamTurnResult> {
  return new Promise((resolve) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: needsWindowsShell(opts.command),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    opts.onChild(child);

    let stdoutBuf = "";
    let stderrBuf = "";
    let sessionId = "";
    let model = "";
    let turnId: string | undefined;
    let resultText = "";
    const assistantTexts: string[] = [];
    const toolsUsed: string[] = [];
    let errorMsg: string | undefined;
    let stepCount = 0;

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof obj.session_id === "string" && obj.session_id) {
        sessionId = obj.session_id;
        opts.onSessionId(sessionId);
      }

      const type = String(obj.type ?? "");
      if (type === "system" && obj.subtype === "init") {
        if (typeof obj.model === "string") model = obj.model;
        opts.onProgress?.({
          stage: "thinking",
          message: `${opts.providerLabel} 已就绪，正在思考...`,
        });
        return;
      }

      if (type === "assistant") {
        const msg = obj.message as Record<string, unknown> | undefined;
        if (msg && typeof msg.model === "string" && !model) {
          model = msg.model;
        }
        if (typeof obj.uuid === "string") {
          turnId = `${opts.turnIdPrefix}${obj.uuid}`;
        }
        const content = msg && Array.isArray(msg.content) ? msg.content : [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "tool_use" && typeof b.name === "string") {
            stepCount++;
            const label = opts.formatToolLabel
              ? opts.formatToolLabel(b.name, b.input)
              : b.name;
            toolsUsed.push(label);
            opts.onProgress?.({
              stage: "tool",
              toolName: b.name,
              message: `第 ${stepCount} 步 · ${label}`,
            });
          } else if (
            b.type === "text" &&
            typeof b.text === "string" &&
            b.text.trim()
          ) {
            assistantTexts.push(b.text);
            opts.onProgress?.({
              stage: "streaming",
              message: `${opts.providerLabel} 正在生成回复...`,
            });
          }
        }
        return;
      }

      if (type === "result") {
        const isErr = Boolean(obj.is_error);
        if (typeof obj.result === "string" && obj.result.trim()) {
          resultText = obj.result.trim();
        }
        if (isErr) {
          const errs = Array.isArray(obj.errors)
            ? obj.errors.map((e) => String(e)).join("；")
            : "";
          errorMsg = errs || resultText || `${opts.providerLabel} 执行失败`;
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const l of lines) handleLine(l);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      resolve({
        sessionId,
        replyText: "",
        toolsUsed,
        error: `启动 ${opts.cliLabel} 失败：${err.message}`,
      });
    });

    child.on("close", (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const finalReply = resultText || assistantTexts.join("\n\n").trim();
      if (!errorMsg && code !== 0 && !finalReply) {
        errorMsg =
          stderrBuf.trim() || `${opts.cliLabel} 异常退出 (code=${code})`;
      }
      resolve({
        sessionId,
        replyText: finalReply,
        turnId,
        model,
        toolsUsed,
        error: errorMsg,
      });
    });

    // Write single NDJSON user turn (text + optional base64 images) and close stdin cleanly
    const contentBlocks: Array<Record<string, unknown>> = [
      { type: "text", text: opts.prompt },
    ];
    for (const img of opts.images) {
      const encoded = encodeImageBlock(img);
      if (encoded) contentBlocks.push(encoded);
    }
    const userFrame = {
      type: "user",
      message: {
        role: "user",
        content: contentBlocks,
      },
    };
    try {
      child.stdin.write(JSON.stringify(userFrame) + "\n");
      child.stdin.end();
    } catch {
      // child may have exited early
    }
  });
}

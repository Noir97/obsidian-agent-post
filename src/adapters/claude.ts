import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentAdapter,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  ImageAttachment,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";
import {
  buildAugmentedPath,
  hydrateLoginShellPath,
  needsWindowsShell,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import { formatTimestamp } from "../protocol/formatter";

interface ClaudeSessionMeta {
  sessionId: string;
  jsonlPath: string;
  cwd?: string;
}

/**
 * Claude Code (`claude`) adapter using official headless NDJSON streaming:
 * `claude -p --input-format stream-json --output-format stream-json --verbose --dangerously-skip-permissions`
 *
 * Supports:
 * - Zero-config session discovery from `~/.claude/projects/` + `~/.claude/history.jsonl` (excluding subagents/sidechains)
 * - Cross-directory `--resume` (spawns in original session cwd + `--add-dir <vaultPath>`)
 * - Native multimodal base64 image attachments
 * - Mid-turn Steering via same-session cancel-and-resend
 * - Real-time external running state detection from JSONL tail
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude" as const;
  private sessionCache = new Map<string, ClaudeSessionMeta>();

  constructor(
    private getExecutableOverride: () => string,
    private getExtraEnv?: () => Record<string, string>
  ) {}

  private claudeHome(): string {
    return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  }

  private resolveBin(): string | null {
    const resolved = resolveExecutable("claude", this.getExecutableOverride());
    if (resolved) return resolved;
    const candidates =
      process.platform === "win32"
        ? [
            path.join(os.homedir(), ".local", "bin", "claude.exe"),
            path.join(
              process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
              "npm",
              "claude.cmd"
            ),
          ]
        : [path.join(os.homedir(), ".local", "bin", "claude")];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      return {
        provider: "claude",
        available: false,
        error: "未找到 claude CLI，请在设置中指定可执行文件路径或安装 Claude Code。",
      };
    }

    const ver = await runQuickCommand(bin, ["--version"], 5000);
    const hasHome = fs.existsSync(this.claudeHome());
    const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
    const authHint = hasKey
      ? "环境变量 API Key/Token (stream-json)"
      : hasHome
        ? "复用本机 Claude Code 登录态 (stream-json)"
        : "未检测到登录态，请先在终端运行 claude 登录";

    return {
      provider: "claude",
      available: ver.exitCode === 0,
      executablePath: bin,
      version: ver.stdout.trim() || ver.stderr.trim() || "claude",
      authHint,
      error: ver.exitCode === 0 ? undefined : ver.stderr.trim() || "claude --version 执行失败",
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    const projectsDir = path.join(this.claudeHome(), "projects");
    if (!fs.existsSync(projectsDir)) return [];

    const historyHints = readClaudeHistoryHints(
      path.join(this.claudeHome(), "history.jsonl")
    );

    const candidates: Array<{
      sessionId: string;
      jsonlPath: string;
      mtimeMs: number;
      size: number;
    }> = [];

    let projectEntries: fs.Dirent[];
    try {
      projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const proj of projectEntries) {
      if (!proj.isDirectory()) continue;
      const projDir = path.join(projectsDir, proj.name);
      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(projDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        // Top-level .jsonl only (skips <sessionId>/subagents/*.jsonl)
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const sessionId = f.name.slice(0, -6);
        if (!sessionId) continue;
        const fullPath = path.join(projDir, f.name);
        try {
          const st = fs.statSync(fullPath);
          if (st.size < 20) continue;
          candidates.push({
            sessionId,
            jsonlPath: fullPath,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          continue;
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const summaries: ExternalThreadSummary[] = [];
    const safeLimit = Math.max(1, Math.min(300, limit));

    for (const cand of candidates) {
      if (summaries.length >= safeLimit) break;
      const parsed = inspectClaudeJsonlHeadTail(cand.jsonlPath, cand.size);
      if (parsed.isSidechainOnly && !historyHints.has(cand.sessionId)) {
        continue;
      }

      const hist = historyHints.get(cand.sessionId);
      const cwd = parsed.cwd || hist?.project;
      this.sessionCache.set(cand.sessionId, {
        sessionId: cand.sessionId,
        jsonlPath: cand.jsonlPath,
        cwd,
      });

      const rawTitle =
        parsed.title ||
        parsed.firstUserText ||
        hist?.display ||
        "";
      const cleanTitle = stripEnvelopePrefix(rawTitle).replace(/\s+/g, " ").trim();
      if (!cleanTitle) continue;

      const rawPreview = parsed.firstUserText || hist?.display || cleanTitle;
      const cleanPreview = stripEnvelopePrefix(rawPreview).replace(/\s+/g, " ").trim();

      summaries.push({
        provider: "claude",
        externalId: cand.sessionId,
        title: cleanTitle.slice(0, 80),
        preview: cleanPreview.slice(0, 140),
        updatedAt: Math.max(cand.mtimeMs, hist?.timestamp ?? 0),
        transcriptPath: cand.jsonlPath,
      });
    }

    return summaries;
  }

  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit = 40
  ): Promise<ExternalTurn[]> {
    const meta =
      summary.transcriptPath && fs.existsSync(summary.transcriptPath)
        ? { sessionId: summary.externalId, jsonlPath: summary.transcriptPath }
        : this.findSessionMeta(summary.externalId);
    if (!meta || !fs.existsSync(meta.jsonlPath)) return [];

    const raw = fs.readFileSync(meta.jsonlPath, "utf8");
    const allTurns = parseClaudeJsonlTurns(raw);

    if (afterTurnId) {
      const idx = allTurns.findIndex((t) => t.id === afterTurnId);
      if (idx !== -1) {
        return allTurns.slice(idx + 1, idx + 1 + limit);
      }
    }

    return allTurns.slice(-limit);
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    const meta = this.findSessionMeta(threadId);
    return Boolean(meta && fs.existsSync(meta.jsonlPath));
  }

  async detectExternalRun(threadId: string): Promise<ExternalRunInfo | null> {
    if (!threadId) return null;
    const meta = this.findSessionMeta(threadId);
    if (!meta || !fs.existsSync(meta.jsonlPath)) return null;

    let st: fs.Stats;
    try {
      st = fs.statSync(meta.jsonlPath);
    } catch {
      return null;
    }

    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs > 5 * 60 * 1000) return null;

    const tail = readFileTailUtf8(meta.jsonlPath, st.size, 32 * 1024);
    const detected = detectClaudeJsonlRunningState(tail, ageMs);
    if (!detected) return null;

    return {
      provider: "claude",
      threadId,
      stage: detected.stage,
      statusText: detected.statusText,
      lastActivityAt: st.mtimeMs,
    };
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      throw new Error("未找到 claude CLI，请检查设置中的路径配置。");
    }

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
        if (state.userAborted) return { mode: "cancel-and-resend", accepted: false };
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
            if (state.currentChild && !state.currentChild.killed && state.steerInterrupting) {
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
        const meta = activeSessionId
          ? this.findSessionMeta(activeSessionId)
          : null;
        const spawnCwd =
          meta?.cwd && fs.existsSync(meta.cwd) ? meta.cwd : request.cwd;

        const args = [
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--dangerously-skip-permissions",
        ];

        if (request.vaultPath && fs.existsSync(request.vaultPath)) {
          args.push("--add-dir", request.vaultPath);
        }
        if (activeSessionId) {
          args.push("--resume", activeSessionId);
        }
        if (request.model) {
          args.push("--model", request.model);
        }

        request.onProgress?.({
          stage: "starting",
          message: activeSessionId
            ? "正在通过 Claude Code 续接会话..."
            : "正在通过 Claude Code 启动新会话...",
        });

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: buildAugmentedPath(),
          LANG: process.env.LANG || "en_US.UTF-8",
          ...(this.getExtraEnv ? this.getExtraEnv() : {}),
        };

        const runResult = await this.executeSingleStreamTurn({
          bin,
          args,
          cwd: spawnCwd,
          env,
          prompt: currentPrompt,
          images: currentImages,
          onChild: (child) => {
            state.currentChild = child;
          },
          onSessionId: (sid) => {
            if (sid) activeSessionId = sid;
          },
          onProgress: request.onProgress,
        });
        state.currentChild = null;

        for (const t of runResult.toolsUsed) {
          if (!allToolsUsed.includes(t)) allToolsUsed.push(t);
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
          throw new Error(runResult.error);
        }

        const replyText = runResult.replyText.trim();
        if (!replyText) {
          throw new Error("Claude Code 未返回有效回复文本");
        }

        return {
          threadId: activeSessionId,
          replyText,
          turnId: runResult.turnId,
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

  private executeSingleStreamTurn(opts: {
    bin: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    prompt: string;
    images: ImageAttachment[];
    onChild: (child: ReturnType<typeof spawn>) => void;
    onSessionId: (sid: string) => void;
    onProgress?: SendTurnRequest["onProgress"];
  }): Promise<{
    sessionId: string;
    replyText: string;
    turnId?: string;
    model?: string;
    toolsUsed: string[];
    error?: string;
  }> {
    return new Promise((resolve) => {
      const child = spawn(opts.bin, opts.args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: needsWindowsShell(opts.bin),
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
        if (!trimmed) return;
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
            message: "Claude Code 已就绪，正在思考...",
          });
          return;
        }

        if (type === "assistant") {
          const msg = obj.message as Record<string, unknown> | undefined;
          if (msg && typeof msg.model === "string" && !model) {
            model = msg.model;
          }
          if (typeof obj.uuid === "string") {
            turnId = `claude_${obj.uuid}`;
          }
          const content = Array.isArray(msg?.content) ? msg!.content : [];
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.name === "string") {
              stepCount++;
              const label = formatToolCallLabel(b.name, b.input);
              toolsUsed.push(label);
              opts.onProgress?.({
                stage: "tool",
                toolName: b.name,
                message: `第 ${stepCount} 步 · ${label}`,
              });
            } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
              assistantTexts.push(b.text);
              opts.onProgress?.({
                stage: "streaming",
                message: "Claude Code 正在生成回复...",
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
            errorMsg = errs || resultText || "Claude Code 执行失败";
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
          error: `启动 claude CLI 失败：${err.message}`,
        });
      });

      child.on("close", (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        const finalReply = resultText || assistantTexts.join("\n\n").trim();
        if (!errorMsg && code !== 0 && !finalReply) {
          errorMsg = stderrBuf.trim() || `claude CLI 异常退出 (code=${code})`;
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

  private findSessionMeta(sessionId: string): ClaudeSessionMeta | null {
    const cached = this.sessionCache.get(sessionId);
    if (cached && fs.existsSync(cached.jsonlPath)) return cached;

    const projectsDir = path.join(this.claudeHome(), "projects");
    if (!fs.existsSync(projectsDir)) return null;

    let projectEntries: fs.Dirent[];
    try {
      projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return null;
    }

    const targetName = `${sessionId}.jsonl`;
    for (const proj of projectEntries) {
      if (!proj.isDirectory()) continue;
      const candidate = path.join(projectsDir, proj.name, targetName);
      if (fs.existsSync(candidate)) {
        const st = fs.statSync(candidate);
        const info = inspectClaudeJsonlHeadTail(candidate, st.size);
        const meta: ClaudeSessionMeta = {
          sessionId,
          jsonlPath: candidate,
          cwd: info.cwd,
        };
        this.sessionCache.set(sessionId, meta);
        return meta;
      }
    }
    return null;
  }
}

function readClaudeHistoryHints(
  historyPath: string
): Map<string, { display: string; project?: string; timestamp: number }> {
  const map = new Map<
    string,
    { display: string; project?: string; timestamp: number }
  >();
  if (!fs.existsSync(historyPath)) return map;
  try {
    const raw = fs.readFileSync(historyPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const sid = typeof obj.sessionId === "string" ? obj.sessionId : "";
        if (!sid) continue;
        const display = typeof obj.display === "string" ? obj.display.trim() : "";
        const project = typeof obj.project === "string" ? obj.project : undefined;
        const ts = typeof obj.timestamp === "number" ? obj.timestamp : 0;
        const prev = map.get(sid);
        if (!prev || ts >= prev.timestamp) {
          map.set(sid, {
            display: display || prev?.display || "",
            project: project || prev?.project,
            timestamp: Math.max(ts, prev?.timestamp ?? 0),
          });
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore unreadable history
  }
  return map;
}

function inspectClaudeJsonlHeadTail(
  jsonlPath: string,
  fileSize: number
): {
  cwd?: string;
  title?: string;
  firstUserText?: string;
  isSidechainOnly: boolean;
} {
  let headText = "";
  let tailText = "";
  let fd: number | null = null;
  try {
    fd = fs.openSync(jsonlPath, "r");
    const headLen = Math.min(fileSize, 64 * 1024);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    headText = headBuf.toString("utf8");

    if (fileSize > 64 * 1024) {
      const tailLen = Math.min(fileSize - headLen, 24 * 1024);
      const tailBuf = Buffer.alloc(tailLen);
      fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);
      tailText = tailBuf.toString("utf8");
    }
  } catch {
    return { isSidechainOnly: false };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  let cwd: string | undefined;
  let title: string | undefined;
  let firstUserText: string | undefined;
  let sawNonSidechainUser = false;
  let sawAnyUser = false;

  const parseLines = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || !s.startsWith("{")) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(s) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!cwd && typeof obj.cwd === "string" && obj.cwd) {
        cwd = obj.cwd;
      }
      const type = String(obj.type ?? "");
      if (type === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
        title = obj.customTitle.trim();
      } else if (type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
        title = obj.aiTitle.trim();
      } else if (type === "summary" && !title && typeof obj.summary === "string" && obj.summary.trim()) {
        title = obj.summary.trim();
      } else if (type === "user") {
        sawAnyUser = true;
        if (!obj.isSidechain) sawNonSidechainUser = true;
        if (!firstUserText && !obj.isMeta && !obj.isSidechain) {
          const text = extractClaudeMessageText(obj.message);
          if (text) firstUserText = text;
        }
      }
    }
  };

  parseLines(headText);
  if (tailText) parseLines(tailText);

  return {
    cwd,
    title,
    firstUserText,
    isSidechainOnly: sawAnyUser && !sawNonSidechainUser,
  };
}

export function parseClaudeJsonlTurns(raw: string): ExternalTurn[] {
  const lines = raw.split(/\r?\n/);
  const turns: ExternalTurn[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (obj.isSidechain || obj.isMeta) continue;
    const type = String(obj.type ?? "");
    if (type !== "user" && type !== "assistant") continue;

    const text = extractClaudeMessageText(obj.message);
    if (!text) continue;

    const cleaned = stripEnvelopePrefix(text);
    if (!cleaned) continue;

    const tsRaw = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    const timestamp = tsRaw ? formatTimestamp(new Date(tsRaw)) : undefined;
    const id =
      typeof obj.uuid === "string" && obj.uuid
        ? `claude_${obj.uuid}`
        : `claude_line_${i}`;

    turns.push({
      id,
      role: type === "user" ? "user" : "assistant",
      text: cleaned,
      timestamp,
    });
  }

  return turns;
}

function extractClaudeMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const msg = message as Record<string, unknown>;
  const content = msg.content;
  if (typeof content === "string") {
    return cleanClaudeSystemTags(content);
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      const cleaned = cleanClaudeSystemTags(b.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n").trim();
}

function cleanClaudeSystemTags(text: string): string {
  const cleaned = text
    .replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, "")
    .replace(/<local-command-[a-z-]+>[\s\S]*?<\/local-command-[a-z-]+>/gi, "")
    .trim();
  if (!cleaned || cleaned === "[Request interrupted by user]") return "";
  return cleaned;
}

export function detectClaudeJsonlRunningState(
  tailText: string,
  fileAgeMs: number
): { stage: "thinking" | "tool" | "streaming"; statusText: string } | null {
  if (fileAgeMs > 5 * 60 * 1000) return null;
  const lines = tailText.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(obj.type ?? "");
    if (type === "system" && obj.subtype === "turn_duration") {
      return null;
    }
    if (type === "result") {
      return null;
    }
    if (type === "assistant") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const stopReason = msg?.stop_reason;
      const content = Array.isArray(msg?.content) ? msg!.content : [];
      const toolUse = content.find(
        (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_use"
      ) as Record<string, unknown> | undefined;
      if (toolUse || stopReason === "tool_use") {
        const name = typeof toolUse?.name === "string" ? toolUse.name : "工具";
        return {
          stage: "tool",
          statusText: `Claude Code 外部运行中 · ${name}`,
        };
      }
      if (stopReason === "end_turn") {
        return null;
      }
      if (fileAgeMs < 90_000) {
        return {
          stage: "streaming",
          statusText: "Claude Code 外部正在生成回复...",
        };
      }
      return null;
    }
    if (type === "user" && !obj.isSidechain) {
      if (fileAgeMs < 120_000) {
        return {
          stage: "thinking",
          statusText: "Claude Code 外部正在处理请求...",
        };
      }
      return null;
    }
  }
  return null;
}

export function encodeImageBlock(
  img: ImageAttachment
): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(img.absPath)) return null;
    const buf = fs.readFileSync(img.absPath);
    if (buf.length === 0 || buf.length > 10 * 1024 * 1024) return null;
    const mimeType = sniffImageMime(buf) || img.mimeType || "image/png";
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: mimeType,
        data: buf.toString("base64"),
      },
    };
  } catch {
    return null;
  }
}

export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf.toString("ascii", 0, 4) === "GIF8") {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function formatToolCallLabel(name: string, input: unknown): string {
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const hint =
      (typeof rec.command === "string" && rec.command) ||
      (typeof rec.file_path === "string" && rec.file_path) ||
      (typeof rec.pattern === "string" && rec.pattern) ||
      (typeof rec.query === "string" && rec.query);
    if (hint) {
      const compact = hint.replace(/\s+/g, " ").trim().slice(0, 42);
      return `${name}: ${compact}`;
    }
  }
  return name;
}

function readFileTailUtf8(
  filePath: string,
  fileSize: number,
  maxBytes: number
): string {
  const start = Math.max(0, fileSize - maxBytes);
  const len = fileSize - start;
  if (len <= 0) return "";
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function stripEnvelopePrefix(text: string): string {
  const marker = "[Message from ";
  const idx = text.indexOf(marker);
  if (idx !== -1) {
    const nl = text.indexOf("\n", idx);
    if (nl !== -1) {
      return text.slice(nl + 1).trim();
    }
  }
  const steerRe = /^\[Mid-turn Steering from [^\]]+\]\s*/i;
  if (steerRe.test(text)) {
    return text.replace(steerRe, "").trim();
  }
  return text.trim();
}

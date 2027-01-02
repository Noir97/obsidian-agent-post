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
  querySqliteJson,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import {
  DEFAULT_MAX_JSONL_BYTES,
  readFileTailUtf8,
  readJsonlTailLines,
  sliceExternalTurns,
} from "./shared/adapterUtils";
import {
  extractEnvelopeMessageId,
  isRoomEnvelope,
  stripEnvelopePrefix,
} from "../protocol/envelope";
import { formatTimestamp } from "../protocol/formatter";

interface CodexJsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface CodexSqliteRow {
  id: string;
  title?: string;
  name?: string;
  first_user_message?: string;
  rollout_path?: string;
  updated_at?: number;
}

const SYSTEM_PREFIXES = [
  "<environment_context>",
  "<INSTRUCTIONS>",
  "<permissions",
  "# AGENTS.md",
  "<collaboration_mode",
  "<turn_aborted",
  "<user_instructions>",
  "<external_codex_apps_open_page>",
];

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;
  private rolloutPathCache = new Map<string, string>();

  constructor(private getExecutableOverride: () => string) {}

  private codexHome(): string {
    return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  }

  private resolveBin(): string | null {
    return resolveExecutable("codex", this.getExecutableOverride());
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      return {
        provider: "codex",
        available: false,
        error: "未找到 codex CLI，请在设置中指定可执行文件路径或安装 Codex CLI。",
      };
    }

    const ver = await runQuickCommand(bin, ["--version"], 5000);
    const authPath = path.join(this.codexHome(), "auth.json");
    const hasAuth = fs.existsSync(authPath);

    return {
      provider: "codex",
      available: ver.exitCode === 0,
      executablePath: bin,
      version: ver.stdout.trim() || ver.stderr.trim(),
      authHint: hasAuth
        ? "已检测到本地登录态 (app-server · 原生 Steering)"
        : "未检测到 auth.json，可能需要先运行 codex login",
      error: ver.exitCode === 0 ? undefined : ver.stderr.trim() || "codex --version 执行失败",
    };
  }

  async listExternalThreads(limit = 60): Promise<ExternalThreadSummary[]> {
    const dbCandidates = [
      path.join(this.codexHome(), "state_5.sqlite"),
      path.join(this.codexHome(), "sqlite", "state_5.sqlite"),
    ];
    const dbPath = dbCandidates.find((p) => fs.existsSync(p));
    if (!dbPath) return [];

    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await querySqliteJson<CodexSqliteRow>(
      dbPath,
      `SELECT id, title, name, first_user_message, rollout_path, updated_at
       FROM threads
       WHERE COALESCE(archived, 0) = 0
         AND COALESCE(thread_source, 'user') NOT IN ('subagent', 'guardian_review')
         AND COALESCE(source, '') NOT LIKE '{%'
         AND attached_thread_parent_id IS NULL
         AND TRIM(COALESCE(name, '') || COALESCE(title, '') || COALESCE(first_user_message, '') || COALESCE(preview, '')) != ''
       ORDER BY updated_at DESC
       LIMIT ${safeLimit};`
    );

    return rows
      .filter((r) => Boolean(r.id))
      .map((r) => {
        if (r.rollout_path) {
          this.rolloutPathCache.set(r.id, r.rollout_path);
        }
        const rawTitle =
          (r.name && r.name.trim()) ||
          (r.title && r.title.trim()) ||
          (r.first_user_message && r.first_user_message.trim()) ||
          r.id;
        const displayTitle = stripEnvelopePrefix(rawTitle);
        const rawPreview = stripEnvelopePrefix(r.first_user_message || r.title || "");
        return {
          provider: "codex" as const,
          externalId: r.id,
          title: displayTitle.replace(/\s+/g, " ").slice(0, 80),
          preview: rawPreview.replace(/\s+/g, " ").slice(0, 140),
          updatedAt: r.updated_at ? r.updated_at * 1000 : Date.now(),
          rolloutPath: r.rollout_path || undefined,
        };
      });
  }

  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit = 40
  ): Promise<ExternalTurn[]> {
    const rolloutPath = summary.rolloutPath;
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return [];

    // O(1) seek directly to byte offset when resuming from a large-file `codex_off_<N>` cursor
    const offMatch = afterTurnId ? /^codex_off_(\d+)$/.exec(afterTurnId) : null;
    const fromByteOffset = offMatch ? Number(offMatch[1]) : undefined;

    const { lines, truncatedFromHead } = readJsonlTailLines(rolloutPath, {
      maxBytes: DEFAULT_MAX_JSONL_BYTES,
      fromByteOffset,
    });
    const allTurns: ExternalTurn[] = [];
    let pendingUserMessageId: string | undefined;
    let pendingUserFromRoom = false;

    for (const entry of lines) {
      const line = entry.text.trim();
      if (!line || !line.includes('"response_item"')) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type !== "response_item") continue;
      const payload = obj.payload as Record<string, unknown> | undefined;
      if (!payload || payload.type !== "message") continue;
      const role = payload.role;
      if (role !== "user" && role !== "assistant") continue;

      const content = Array.isArray(payload.content) ? payload.content : [];
      const textParts: string[] = [];
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        const block = item as Record<string, unknown>;
        if (
          block.type === "input_text" ||
          block.type === "output_text" ||
          block.type === "text"
        ) {
          const t = typeof block.text === "string" ? block.text.trim() : "";
          if (!t) continue;
          if (SYSTEM_PREFIXES.some((prefix) => t.startsWith(prefix))) continue;
          textParts.push(t);
        }
      }

      const fullText = textParts.join("\n").trim();
      if (!fullText) continue;

      // Strip Agent Post's own envelope wrapper if synced back from a turn sent by us
      const cleaned = stripEnvelopePrefix(fullText);
      if (!cleaned) continue;
      const tsRaw = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
      const timestamp = tsRaw ? formatTimestamp(new Date(tsRaw)) : undefined;

      // Small files (<= 4 MB) keep `codex_line_<N>` for backwards compatibility;
      // Large files (> 4 MB, up to multi-GB) use stable file byte offsets `codex_off_<byte>`.
      const id = truncatedFromHead
        ? `codex_off_${entry.byteOffset}`
        : `codex_line_${entry.lineIndex}`;

      if (role === "user") {
        const fromRoom = isRoomEnvelope(fullText);
        const msgId = extractEnvelopeMessageId(fullText);
        pendingUserMessageId = msgId;
        pendingUserFromRoom = fromRoom;
        allTurns.push({
          id,
          role,
          text: cleaned,
          timestamp,
          ...(fromRoom ? { fromRoom: true } : {}),
          ...(msgId ? { messageId: msgId } : {}),
        });
      } else {
        const phase = typeof payload.phase === "string" ? payload.phase : undefined;
        const completionState =
          phase === "final_answer"
            ? ("final" as const)
            : phase === "commentary"
              ? ("intermediate" as const)
              : undefined;
        allTurns.push({
          id,
          role,
          text: cleaned,
          timestamp,
          ...(pendingUserFromRoom ? { fromRoom: true } : {}),
          ...(pendingUserMessageId ? { replyToMessageId: pendingUserMessageId } : {}),
          ...(completionState ? { completionState } : {}),
        });
      }
    }

    return sliceExternalTurns(allTurns, afterTurnId, limit);
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    const p = await this.resolveRolloutPath(threadId);
    return Boolean(p && fs.existsSync(p));
  }

  async detectExternalRun(threadId: string): Promise<ExternalRunInfo | null> {
    if (!threadId) return null;
    const rolloutPath = await this.resolveRolloutPath(threadId);
    if (!rolloutPath || !fs.existsSync(rolloutPath)) return null;

    let st: fs.Stats;
    try {
      st = fs.statSync(rolloutPath);
    } catch {
      return null;
    }

    const ageMs = Date.now() - st.mtimeMs;
    // Any rollout untouched for >10 minutes is treated as idle (guards against crashed external runs)
    if (ageMs > 10 * 60 * 1000) return null;

    const tailText = readFileTailUtf8(rolloutPath, st.size, 48 * 1024);
    const detected = detectCodexRolloutRunningState(tailText, ageMs);
    if (!detected) return null;

    return {
      provider: "codex",
      threadId,
      stage: detected.stage,
      statusText: detected.statusText,
      lastActivityAt: st.mtimeMs,
    };
  }

  private async resolveRolloutPath(threadId: string): Promise<string | null> {
    const cached = this.rolloutPathCache.get(threadId);
    if (cached && fs.existsSync(cached)) return cached;

    const dbCandidates = [
      path.join(this.codexHome(), "state_5.sqlite"),
      path.join(this.codexHome(), "sqlite", "state_5.sqlite"),
    ];
    const dbPath = dbCandidates.find((p) => fs.existsSync(p));
    if (!dbPath) return null;

    const safeId = threadId.replace(/'/g, "''");
    const rows = await querySqliteJson<{ rollout_path?: string }>(
      dbPath,
      `SELECT rollout_path FROM threads WHERE id = '${safeId}' LIMIT 1;`
    );
    const p = rows[0]?.rollout_path;
    if (p) {
      this.rolloutPathCache.set(threadId, p);
      return p;
    }
    return null;
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      throw new Error("未找到 codex CLI，请检查设置中的路径配置。");
    }

    const startedAt = Date.now();
    request.onProgress?.({
      stage: "starting",
      message: request.threadId
        ? "正在通过 Codex app-server 续接会话..."
        : "正在通过 Codex app-server 启动新会话...",
    });

    const env = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
    };

    const child = spawn(bin, ["app-server", "--stdio"], {
      cwd: request.cwd,
      env,
      shell: needsWindowsShell(bin),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let nextRpcId = 1;
    let stdoutBuf = "";
    let stderrBuf = "";
    let activeThreadId = request.threadId ?? "";
    let activeTurnId = "";
    let finished = false;
    let finalReply = "";
    let fallbackReply = "";
    let streamedReply = "";
    let lastTurnId: string | undefined;
    const toolsUsed: string[] = [];

    const pending = new Map<
      number,
      {
        resolve: (res: Record<string, unknown>) => void;
        reject: (err: Error) => void;
        resetTimeout: () => void;
      }
    >();

    let resolveTurnDone!: (turn: Record<string, unknown>) => void;
    let rejectTurnDone!: (err: Error) => void;
    const turnDonePromise = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        resolveTurnDone = resolve;
        rejectTurnDone = reject;
      }
    );

    let turnIdleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetTurnIdleTimer = () => {
      if (turnIdleTimer) clearTimeout(turnIdleTimer);
      turnIdleTimer = setTimeout(() => {
        if (!finished) {
          finished = true;
          rejectTurnDone(
            new Error("Codex app-server 长时间无响应（超过 300 秒无新事件）")
          );
        }
      }, 300_000);
    };

    const sendRpc = (msg: Record<string, unknown>): void => {
      if (!child.killed && child.stdin.writable) {
        child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
      }
    };

    const callRpc = (
      method: string,
      params: Record<string, unknown>,
      idleTimeoutMs = 30_000
    ): Promise<Record<string, unknown>> => {
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const resetTimeout = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            pending.delete(id);
            reject(
              new Error(
                `Codex app-server 方法 ${method} 超时（超过 ${Math.round(
                  idleTimeoutMs / 1000
                )}s）`
              )
            );
          }, idleTimeoutMs);
        };
        resetTimeout();

        pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
          resetTimeout,
        });

        sendRpc({ jsonrpc: "2.0", id, method, params });
      });
    };

    const failAll = (err: Error): void => {
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
      if (!finished) {
        finished = true;
        rejectTurnDone(err);
      }
    };

    const handleServerRequest = (msg: CodexJsonRpcMessage): void => {
      // Full-permission auto-approve fallback if server ever asks for approval
      const m = msg.method ?? "";
      if (
        m === "item/commandExecution/requestApproval" ||
        m === "item/fileChange/requestApproval" ||
        m === "applyPatchApproval" ||
        m === "execCommandApproval"
      ) {
        sendRpc({
          jsonrpc: "2.0",
          id: msg.id,
          result: { decision: "accept" },
        });
      } else if (m === "item/permissions/requestApproval") {
        sendRpc({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            permissions: request.permissionMode === "full" ? msg.params?.permissions ?? {} : {},
            scope: "turn",
          },
        });
      } else {
        sendRpc({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${m}` },
        });
      }
    };

    const handleMessage = (line: string): void => {
      let msg: CodexJsonRpcMessage;
      try {
        msg = JSON.parse(line) as CodexJsonRpcMessage;
      } catch {
        return;
      }

      if (activeTurnId) resetTurnIdleTimer();

      // Response to our outgoing JSON-RPC request
      if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(msg.error.message || `Codex RPC error (${msg.error.code})`)
          );
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }

      // Incoming Server -> Client request
      if (msg.id !== undefined && msg.method) {
        handleServerRequest(msg);
        return;
      }

      // Any incoming notification keeps pending calls alive
      for (const entry of pending.values()) {
        entry.resetTimeout();
      }

      const method = msg.method ?? "";
      const params = msg.params ?? {};

      if (method === "turn/started") {
        const turn = params.turn as Record<string, unknown> | undefined;
        if (typeof turn?.id === "string" && !activeTurnId) {
          activeTurnId = turn.id;
        }
        request.onProgress?.({
          stage: "thinking",
          message: "Codex 思考中...",
        });
        return;
      }

      if (method === "item/agentMessage/delta") {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) {
          streamedReply += delta;
          request.onProgress?.({
            stage: "streaming",
            message: `Codex 正在回复（已生成 ${streamedReply.length} 字）...`,
            deltaText: delta,
          });
        }
        return;
      }

      if (method === "item/started") {
        const item = params.item as Record<string, unknown> | undefined;
        const itemType = String(item?.type ?? "");
        if (
          item &&
          itemType &&
          itemType !== "userMessage" &&
          itemType !== "agentMessage" &&
          itemType !== "reasoning"
        ) {
          const label = formatCodexToolLabel(item);
          request.onProgress?.({
            stage: "tool",
            message: `第 ${toolsUsed.length + 1} 步 · ${label}`,
            toolName: label,
          });
        }
        return;
      }

      if (method === "item/completed") {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item) return;
        const itemType = String(item.type ?? "");
        if (itemType === "agentMessage" && typeof item.text === "string") {
          fallbackReply = item.text;
          if (item.phase === "final_answer" || !item.phase) {
            finalReply = item.text;
          }
          if (typeof item.id === "string") {
            lastTurnId = item.id;
          }
        } else if (
          itemType &&
          itemType !== "userMessage" &&
          itemType !== "reasoning"
        ) {
          toolsUsed.push(formatCodexToolLabel(item));
        }
        return;
      }

      if (method === "turn/completed") {
        const turn = (params.turn as Record<string, unknown> | undefined) ?? {};
        if (!finished) {
          finished = true;
          resolveTurnDone(turn);
        }
        return;
      }

      if (method === "error") {
        const errObj = params.error as Record<string, unknown> | undefined;
        const errMsg =
          (typeof errObj?.message === "string" && errObj.message) ||
          (typeof params.message === "string" && params.message) ||
          "";
        if (errMsg) {
          request.onProgress?.({
            stage: "error",
            message: errMsg,
          });
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const ln of lines) {
        if (ln.trim()) handleMessage(ln);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => failAll(err));
    child.on("close", (code) => {
      if (!finished) {
        failAll(
          new Error(stderrBuf.trim() || `codex app-server 进程意外退出 (${code})`)
        );
      }
    });

    const onAbort = () => {
      if (activeThreadId && activeTurnId) {
        sendRpc({
          jsonrpc: "2.0",
          id: nextRpcId++,
          method: "turn/interrupt",
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
      }
      failAll(new Error("已手动取消执行"));
      cleanupChild();
    };

    const cleanupChild = () => {
      if (turnIdleTimer) {
        clearTimeout(turnIdleTimer);
        turnIdleTimer = null;
      }
      if (request.signal) {
        request.signal.removeEventListener("abort", onAbort);
      }
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }, 1200);
      } catch {
        // ignore
      }
    };

    if (request.signal) {
      if (request.signal.aborted) {
        cleanupChild();
        throw new Error("已手动取消执行");
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      await callRpc(
        "initialize",
        {
          clientInfo: { name: "agent-post", version: "0.1.0" },
          capabilities: null,
        },
        20_000
      );
      sendRpc({ jsonrpc: "2.0", method: "initialized", params: {} });

      const threadParams: Record<string, unknown> = {
        cwd: request.cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      };
      if (request.model) {
        threadParams.model = request.model;
      }

      if (request.threadId) {
        try {
          const resumed = await callRpc(
            "thread/resume",
            { ...threadParams, threadId: request.threadId },
            30_000
          );
          const threadObj = resumed.thread as Record<string, unknown> | undefined;
          activeThreadId =
            (typeof threadObj?.id === "string" && threadObj.id) ||
            request.threadId;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // When Codex Desktop App holds an active writer lock on an open thread
          // (`~/.codex/thread-writer-locks/<id>.lock`), deliver seamlessly into the SAME
          // thread via official `codex queue --thread <id>` + rollout.jsonl tailing
          // (no forking, keeping Codex Desktop App and Obsidian 100% unified on one thread).
          if (/already has an active writer/i.test(msg)) {
            finished = true;
            cleanupChild();
            return await this.sendTurnViaQueue(bin, request, startedAt);
          }
          throw err;
        }
      } else {
        const created = await callRpc("thread/start", threadParams, 30_000);
        const threadObj = created.thread as Record<string, unknown> | undefined;
        if (typeof threadObj?.id !== "string" || !threadObj.id) {
          throw new Error("Codex app-server 未返回 thread.id");
        }
        activeThreadId = threadObj.id;
      }

      resetTurnIdleTimer();
      const turnStarted = await callRpc(
        "turn/start",
        {
          threadId: activeThreadId,
          input: buildCodexUserInput(request.prompt, request.images),
        },
        30_000
      );
      const startedTurnObj = turnStarted.turn as
        | Record<string, unknown>
        | undefined;
      if (typeof startedTurnObj?.id === "string") {
        activeTurnId = startedTurnObj.id;
      }

      // Register native mid-turn steering (`turn/steer`) immediately once turn is live
      request.onSteerReady?.({
        mode: "native",
        steer: async (steerText, steerImages) => {
          if (!activeThreadId || !activeTurnId || finished) {
            return { mode: "native", accepted: false };
          }
          const steerRes = await callRpc(
            "turn/steer",
            {
              threadId: activeThreadId,
              expectedTurnId: activeTurnId,
              input: buildCodexUserInput(steerText, steerImages),
            },
            15_000
          );
          if (typeof steerRes.turnId === "string" && steerRes.turnId) {
            activeTurnId = steerRes.turnId;
          }
          request.onProgress?.({
            stage: "thinking",
            message: "Codex 已收到中途纠偏，正在调整...",
          });
          return { mode: "native", accepted: true };
        },
      });

      const completedTurn = await turnDonePromise;
      const status = String(completedTurn.status ?? "completed");
      if (status === "interrupted") {
        throw new Error("已手动取消执行");
      }
      if (status === "failed") {
        const errObj = completedTurn.error as Record<string, unknown> | undefined;
        throw new Error(
          (typeof errObj?.message === "string" && errObj.message) ||
            "Codex 执行失败"
        );
      }

      const replyText = (finalReply || fallbackReply || streamedReply).trim();
      if (!replyText) {
        throw new Error("Codex 未返回有效回复文本。");
      }

      request.onProgress?.({
        stage: "done",
        message: "Codex 已完成回复",
      });

      const rolloutTurnId = await this.getLatestRolloutTurnId(activeThreadId);
      return {
        threadId: activeThreadId,
        replyText,
        turnId: rolloutTurnId ?? lastTurnId ?? (activeTurnId || undefined),
        syncCursor: rolloutTurnId,
        durationMs: Date.now() - startedAt,
        toolsUsed,
      };
    } finally {
      finished = true;
      cleanupChild();
    }
  }

  /**
   * Delivers a turn into a thread currently locked by Codex Desktop App (`already has an active writer`)
   * using the official `codex queue --thread <id> --message <text>` command, then tails `rollout.jsonl`
   * until Codex Desktop App executes our queued turn and emits `task_complete`.
   */
  private async sendTurnViaQueue(
    bin: string,
    request: SendTurnRequest,
    startedAt: number
  ): Promise<SendTurnResult> {
    const threadId = request.threadId;
    if (!threadId) {
      throw new Error("缺少 Codex threadId，无法通过队列投递");
    }

    const rolloutPath = await this.resolveRolloutPath(threadId);
    if (!rolloutPath || !fs.existsSync(rolloutPath)) {
      throw new Error(
        `原会话正被 Codex 桌面端占用，且未找到本地 rollout 日志，无法队列投递（${threadId}）`
      );
    }

    let cursorOffset = fs.statSync(rolloutPath).size;
    let partialBuf = "";
    const queueMessage = formatQueueMessageWithImages(
      request.prompt,
      request.images
    );

    request.onProgress?.({
      stage: "starting",
      message: "原会话正由 Codex 桌面端持有，正在通过队列投递到原线程...",
    });

    const queueRes = await runQuickCommand(
      bin,
      ["queue", "--thread", threadId, "--message", queueMessage],
      20_000
    );
    if (queueRes.exitCode !== 0) {
      throw new Error(
        `投递至 Codex 原线程队列失败：${queueRes.stderr.trim() || queueRes.stdout.trim()}`
      );
    }

    request.onProgress?.({
      stage: "thinking",
      message: "已投递至 Codex 桌面端原线程，等待桌面端执行...",
    });

    let done = false;
    request.onSteerReady?.({
      mode: "native",
      steer: async (steerText, steerImages) => {
        if (done || request.signal?.aborted) {
          return { mode: "native", accepted: false };
        }
        const steerMsg = formatQueueMessageWithImages(steerText, steerImages);
        const res = await runQuickCommand(
          bin,
          ["queue", "--thread", threadId, "--message", steerMsg],
          15_000
        );
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim() || "队列纠偏投递失败");
        }
        request.onProgress?.({
          stage: "thinking",
          message: "已追加至 Codex 桌面端原线程队列...",
        });
        return { mode: "native", accepted: true };
      },
    });

    // Fingerprint to match OUR queued user message in rollout.jsonl (ignoring any prior in-flight turn)
    const cleanExpected = stripEnvelopePrefix(queueMessage).trim();
    const matchNeedle = (
      cleanExpected.slice(0, 48) || queueMessage.trim().slice(-48)
    ).trim();

    let sawOurUserMsg = false;
    let finalReply = "";
    let fallbackReply = "";
    const toolsUsed: string[] = [];
    let lastActivityAt = Date.now();
    const IDLE_TIMEOUT_MS = 600_000; // 10 min max idle between rollout writes

    try {
      while (true) {
        if (request.signal?.aborted) {
          throw new Error("已手动取消等待（桌面端原线程可能仍在后台继续）");
        }
        if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
          throw new Error(
            "等待 Codex 桌面端执行超时（10 分钟无新事件，请检查 Codex 桌面端状态）"
          );
        }

        await new Promise((r) => setTimeout(r, 700));

        let st: fs.Stats;
        try {
          st = fs.statSync(rolloutPath);
        } catch {
          continue;
        }
        if (st.size <= cursorOffset) continue;

        lastActivityAt = Date.now();
        const deltaLen = st.size - cursorOffset;
        const fd = fs.openSync(rolloutPath, "r");
        let chunk = "";
        try {
          const buf = Buffer.alloc(deltaLen);
          fs.readSync(fd, buf, 0, deltaLen, cursorOffset);
          cursorOffset += deltaLen;
          chunk = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }

        partialBuf += chunk;
        const lines = partialBuf.split(/\r?\n/);
        partialBuf = lines.pop() ?? "";

        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed || !trimmed.startsWith("{")) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(trimmed);
          } catch {
            continue;
          }

          const ev = parseCodexRolloutEvent(obj);
          if (!ev) continue;

          if (!sawOurUserMsg) {
            if (
              ev.kind === "user_message" &&
              (!matchNeedle || ev.text.includes(matchNeedle))
            ) {
              sawOurUserMsg = true;
              request.onProgress?.({
                stage: "thinking",
                message: "Codex 桌面端已接单，思考中...",
              });
            }
            continue;
          }

          if (ev.kind === "tool_call") {
            toolsUsed.push(ev.label);
            request.onProgress?.({
              stage: "tool",
              message: `Codex 桌面端 · 第 ${toolsUsed.length} 步 · ${ev.label}`,
              toolName: ev.label,
            });
          } else if (ev.kind === "reasoning") {
            request.onProgress?.({
              stage: "thinking",
              message:
                toolsUsed.length > 0
                  ? `Codex 桌面端思考中（已完成 ${toolsUsed.length} 步）...`
                  : "Codex 桌面端思考中...",
            });
          } else if (ev.kind === "assistant_message") {
            fallbackReply = ev.text;
            if (ev.phase === "final_answer" || !ev.phase) {
              finalReply = ev.text;
            }
            request.onProgress?.({
              stage: "streaming",
              message: `Codex 桌面端正在输出（${ev.text.length} 字）...`,
            });
          } else if (ev.kind === "turn_aborted") {
            throw new Error("Codex 桌面端已中止本轮执行");
          } else if (ev.kind === "task_complete") {
            const replyText = (finalReply || fallbackReply).trim();
            if (!replyText) {
              throw new Error("Codex 桌面端执行完成但未产生回复文本");
            }
            request.onProgress?.({
              stage: "done",
              message: "Codex 桌面端已完成回复",
            });
            const rolloutTurnId = await this.getLatestRolloutTurnId(threadId);
            return {
              threadId,
              replyText,
              turnId: rolloutTurnId,
              syncCursor: rolloutTurnId,
              durationMs: Date.now() - startedAt,
              toolsUsed,
            };
          }
        }
      }
    } finally {
      done = true;
    }
  }

  /**
   * Finds the `codex_line_<N>` cursor of the most recent user/assistant message
   * in the thread's `rollout.jsonl` so `last_synced_turn` advances cleanly after
   * `sendTurn` / `codex queue` and external sync never replays intermediate commentary
   * out of order below the final reply.
   */
  private async getLatestRolloutTurnId(
    threadId: string
  ): Promise<string | undefined> {
    if (!threadId) return undefined;
    try {
      const rolloutPath = await this.resolveRolloutPath(threadId);
      if (!rolloutPath || !fs.existsSync(rolloutPath)) return undefined;
      // Bounded tail read (512 KB for small/medium, or up to 4 MB if tail is tool-heavy)
      // — NEVER reads the entire multi-GB rollout file into memory!
      const { lines, truncatedFromHead } = readJsonlTailLines(rolloutPath, {
        maxBytes: DEFAULT_MAX_JSONL_BYTES,
      });
      for (let i = lines.length - 1; i >= 0; i--) {
        const entry = lines[i];
        const line = entry.text.trim();
        if (!line || !line.includes('"response_item"')) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type !== "response_item") continue;
          const payload = obj.payload as Record<string, unknown> | undefined;
          if (
            payload?.type === "message" &&
            (payload.role === "assistant" || payload.role === "user")
          ) {
            return truncatedFromHead
              ? `codex_off_${entry.byteOffset}`
              : `codex_line_${entry.lineIndex}`;
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore read errors
    }
    return undefined;
  }
}

function buildCodexUserInput(
  text: string,
  images?: ImageAttachment[]
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [{ type: "text", text }];
  for (const img of images ?? []) {
    if (fs.existsSync(img.absPath)) {
      input.push({ type: "localImage", path: img.absPath });
    }
  }
  return input;
}

function formatQueueMessageWithImages(
  text: string,
  images?: ImageAttachment[]
): string {
  const validImgs = (images ?? []).filter((img) => fs.existsSync(img.absPath));
  if (validImgs.length === 0) return text;
  const imgLines = validImgs
    .map((img) => `- ${img.absPath}`)
    .join("\n");
  return `${text}\n\n[Attached local image paths]\n${imgLines}`;
}

export type ParsedCodexRolloutEvent =
  | { kind: "user_message"; text: string }
  | { kind: "assistant_message"; text: string; phase: string }
  | { kind: "tool_call"; label: string }
  | { kind: "reasoning" }
  | { kind: "task_complete" }
  | { kind: "turn_aborted" };

export function parseCodexRolloutEvent(
  obj: Record<string, unknown>
): ParsedCodexRolloutEvent | null {
  const type = String(obj.type ?? "");
  const payload = (obj.payload as Record<string, unknown> | undefined) ?? {};
  const pt = String(payload.type ?? "");

  if (type === "event_msg") {
    if (pt === "task_complete" || pt === "turn_complete") {
      return { kind: "task_complete" };
    }
    if (pt === "turn_aborted") {
      return { kind: "turn_aborted" };
    }
    return null;
  }

  if (type === "response_item") {
    if (pt === "reasoning") return { kind: "reasoning" };
    if (pt === "function_call" || pt === "custom_tool_call" || pt === "web_search_call") {
      const label =
        (typeof payload.name === "string" && payload.name) ||
        (typeof payload.tool === "string" && payload.tool) ||
        pt;
      return { kind: "tool_call", label };
    }
    if (pt === "message") {
      const role = String(payload.role ?? "");
      const phase = String(payload.phase ?? "");
      const content = Array.isArray(payload.content) ? payload.content : [];
      const parts: string[] = [];
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        const block = item as Record<string, unknown>;
        if (
          (block.type === "input_text" ||
            block.type === "output_text" ||
            block.type === "text") &&
          typeof block.text === "string"
        ) {
          parts.push(block.text);
        }
      }
      const text = parts.join("\n").trim();
      if (!text) return null;
      if (role === "user") return { kind: "user_message", text };
      if (role === "assistant") return { kind: "assistant_message", text, phase };
    }
  }
  return null;
}

/**
 * Pure detector inspecting the tail lines of a Codex `rollout.jsonl` file
 * to determine whether an external Codex Desktop / CLI turn is currently in-flight.
 */
export function detectCodexRolloutRunningState(
  tailText: string,
  mtimeAgeMs: number
): { stage: "thinking" | "tool" | "streaming"; statusText: string } | null {
  if (mtimeAgeMs > 10 * 60 * 1000) return null;
  const lines = tailText.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || !raw.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }

    const type = String(obj.type ?? "");
    const payload = (obj.payload as Record<string, unknown> | undefined) ?? {};
    const pt = String(payload.type ?? "");

    if (type === "event_msg") {
      if (
        pt === "task_complete" ||
        pt === "turn_aborted" ||
        pt === "turn_complete" ||
        pt === "error"
      ) {
        return null;
      }
      if (pt === "task_started" || pt === "agent_reasoning") {
        return { stage: "thinking", statusText: "Codex 外部运行中 · 思考中" };
      }
      if (pt === "exec_command_begin" || pt === "mcp_tool_call_begin") {
        return { stage: "tool", statusText: "Codex 外部运行中 · 执行工具" };
      }
      // token_count / item_completed: keep scanning backwards for the underlying item/terminal marker
      continue;
    }

    if (type === "response_item") {
      if (pt === "message") {
        const phase = String(payload.phase ?? "");
        const role = String(payload.role ?? "");
        if (phase === "final_answer") {
          // If final_answer was written >15s ago without task_complete, treat as finished
          return mtimeAgeMs < 15_000
            ? { stage: "streaming", statusText: "Codex 外部运行中 · 收尾中" }
            : null;
        }
        if (phase === "commentary") {
          return { stage: "streaming", statusText: "Codex 外部运行中 · 推进中" };
        }
        if (role === "user") {
          return { stage: "thinking", statusText: "Codex 外部运行中 · 思考中" };
        }
        continue;
      }
      if (pt === "reasoning") {
        return { stage: "thinking", statusText: "Codex 外部运行中 · 思考中" };
      }
      if (
        pt === "function_call" ||
        pt === "function_call_output" ||
        pt === "custom_tool_call" ||
        pt === "custom_tool_call_output" ||
        pt === "web_search_call"
      ) {
        return { stage: "tool", statusText: "Codex 外部运行中 · 执行工具" };
      }
    }
  }

  return null;
}

function formatCodexToolLabel(item: Record<string, unknown>): string {
  const t = String(item.type ?? "tool");
  if (typeof item.command === "string") {
    return `${t}: ${item.command.slice(0, 60)}`;
  }
  if (Array.isArray(item.command)) {
    return `${t}: ${item.command.map(String).join(" ").slice(0, 60)}`;
  }
  if (typeof item.tool === "string") {
    return `${t}: ${item.tool}`;
  }
  if (typeof item.name === "string") {
    return item.name;
  }
  return t;
}

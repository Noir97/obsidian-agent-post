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
  querySqliteJson,
  resolveExecutable,
  runQuickCommand,
} from "./base";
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

    const raw = fs.readFileSync(rolloutPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const allTurns: ExternalTurn[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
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
      const tsRaw = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
      const timestamp = tsRaw ? formatTimestamp(new Date(tsRaw)) : undefined;

      allTurns.push({
        id: `codex_line_${i}`,
        role,
        text: cleaned,
        timestamp,
      });
    }

    if (afterTurnId) {
      const idx = allTurns.findIndex((t) => t.id === afterTurnId);
      if (idx !== -1) {
        return allTurns.slice(idx + 1, idx + 1 + limit);
      }
    }

    return allTurns.slice(-limit);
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
      stdio: ["pipe", "pipe", "pipe"],
    });

    let nextRpcId = 1;
    let stdoutBuf = "";
    let stderrBuf = "";
    let activeThreadId = request.threadId ?? "";
    let forkedFromThreadId: string | undefined;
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
          result: { permissions: {}, scope: "turn" },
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
          // (`~/.codex/thread-writer-locks/<id>.lock`), seamlessly fork a full-history
          // Obsidian-owned copy via native `thread/fork` instead of failing.
          if (/already has an active writer/i.test(msg)) {
            request.onProgress?.({
              stage: "starting",
              message: "原会话正被 Codex 桌面端占用，正在无损分叉继续...",
            });
            const forked = await callRpc(
              "thread/fork",
              { ...threadParams, threadId: request.threadId },
              30_000
            );
            const forkedObj = forked.thread as
              | Record<string, unknown>
              | undefined;
            if (typeof forkedObj?.id !== "string" || !forkedObj.id) {
              throw new Error(
                `原会话正被 Codex 桌面端占用，自动分叉失败：未返回新 thread.id`
              );
            }
            activeThreadId = forkedObj.id;
            forkedFromThreadId = request.threadId;
          } else {
            throw err;
          }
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

      return {
        threadId: activeThreadId,
        replyText,
        turnId: lastTurnId ?? (activeTurnId || undefined),
        durationMs: Date.now() - startedAt,
        toolsUsed,
        forkedFrom: forkedFromThreadId,
      };
    } finally {
      finished = true;
      cleanupChild();
    }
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

function readFileTailUtf8(filePath: string, size: number, maxBytes: number): string {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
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

function stripEnvelopePrefix(text: string): string {
  const marker = "[Message from ";
  if (
    text.startsWith("[Obsidian Agent Post Envelope]") ||
    text.startsWith("[Obsidian Agent Post]")
  ) {
    const idx = text.lastIndexOf(marker);
    if (idx !== -1) {
      const nl = text.indexOf("\n", idx);
      if (nl !== -1) return text.slice(nl + 1).trim();
    }
  }
  return text;
}

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentAdapter,
  AgyAppSource,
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
import { WarmJsonRpcPool, WarmRpcWorker } from "./rpcPool";
import { formatTimestamp } from "../protocol/formatter";

interface AgySummaryRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  last_modified_time?: string;
  parent_conversation_id?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/**
 * Antigravity (`agy`) adapter powered by the official Agent Client Protocol (`agy acp --stdio`)
 * for fast (~3–5s) stateful multi-turn execution, plus read-only discovery across both
 * `~/.gemini/antigravity-cli` (CLI/ACP) and `~/.gemini/antigravity` (Desktop App).
 */
export class AgyAdapter implements AgentAdapter {
  readonly id = "agy" as const;
  private transcriptPathCache = new Map<string, string>();
  private acpPool = new WarmJsonRpcPool(5 * 60 * 1000, 2);

  constructor(private getExecutableOverride: () => string) {}

  dispose(): void {
    this.acpPool.disposeAll();
  }

  private geminiDir(): string {
    return path.join(os.homedir(), ".gemini");
  }

  private resolveBin(): string | null {
    return resolveExecutable("agy", this.getExecutableOverride());
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      return {
        provider: "agy",
        available: false,
        error: "未找到 agy CLI，请在设置中指定可执行文件路径或安装 Antigravity CLI。",
      };
    }

    const ver = await runQuickCommand(bin, ["--version"], 5000);
    return {
      provider: "agy",
      available: ver.exitCode === 0,
      executablePath: bin,
      version: ver.stdout.trim() || ver.stderr.trim() || "agy",
      authHint: "ACP JSON-RPC 2.0 (agy acp --stdio)",
      error: ver.exitCode === 0 ? undefined : ver.stderr.trim() || "agy --version 执行失败",
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    const half = Math.max(10, Math.floor(limit / 2));
    const [cliThreads, appThreads] = await Promise.all([
      this.querySummaryDb(
        path.join(this.geminiDir(), "antigravity-cli"),
        "cli",
        half
      ),
      this.querySummaryDb(
        path.join(this.geminiDir(), "antigravity"),
        "desktop-app",
        half
      ),
    ]);

    const seen = new Set<string>();
    const merged: ExternalThreadSummary[] = [];
    for (const item of [...cliThreads, ...appThreads]) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      merged.push(item);
    }
    return merged.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  private async querySummaryDb(
    dataDir: string,
    appSource: AgyAppSource,
    limit: number
  ): Promise<ExternalThreadSummary[]> {
    const dbPath = path.join(dataDir, "conversation_summaries.db");
    if (!fs.existsSync(dbPath)) return [];

    const safeLimit = Math.max(1, Math.min(300, limit));
    // Filter out sub-agents / workflow workers across both DB schemas:
    // - Desktop App DB can have sub-agents with agent_name ('self'/'research'/'browser') even when nesting_depth = 0
    // - CLI DB additionally tracks non_top_level and spawner_conversation_id
    const extraFilter =
      appSource === "cli"
        ? "AND COALESCE(non_top_level, 0) = 0 AND COALESCE(spawner_conversation_id, '') = ''"
        : "";
    const rows = await querySqliteJson<AgySummaryRow>(
      dbPath,
      `SELECT conversation_id, title, preview, last_modified_time, parent_conversation_id
       FROM conversation_summaries
       WHERE COALESCE(parent_conversation_id, '') = ''
         AND COALESCE(nesting_depth, 0) = 0
         AND COALESCE(killed, 0) = 0
         AND COALESCE(agent_name, '') = ''
         ${extraFilter}
         AND TRIM(COALESCE(title, '') || COALESCE(preview, '')) != ''
       ORDER BY last_modified_time DESC
       LIMIT ${safeLimit};`
    );

    return rows
      .filter((r) => Boolean(r.conversation_id))
      .map((r) => {
        const transcriptPath = path.join(
          dataDir,
          "brain",
          r.conversation_id,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        const updatedMs = r.last_modified_time
          ? Date.parse(r.last_modified_time) || Date.now()
          : Date.now();
        const rawTitle =
          (r.title && r.title.trim()) ||
          (r.preview && r.preview.trim()) ||
          r.conversation_id;
        const title = stripEnvelopePrefix(rawTitle);
        const preview = stripEnvelopePrefix(r.preview || r.title || "");

        return {
          provider: "agy" as const,
          externalId: r.conversation_id,
          title: title.replace(/\s+/g, " ").slice(0, 80),
          preview: preview.replace(/\s+/g, " ").slice(0, 140),
          updatedAt: updatedMs,
          appSource,
          transcriptPath: fs.existsSync(transcriptPath)
            ? transcriptPath
            : undefined,
        };
      });
  }

  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit = 40
  ): Promise<ExternalTurn[]> {
    const transcriptPath =
      summary.transcriptPath || this.findTranscriptPath(summary.externalId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];

    const raw = fs.readFileSync(transcriptPath, "utf8");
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

      const type = String(obj.type ?? "");
      const stepIdx =
        typeof obj.step_index === "number" ? obj.step_index : i;
      const createdAt =
        typeof obj.created_at === "string"
          ? formatTimestamp(new Date(obj.created_at))
          : undefined;

      if (type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
        const content =
          typeof obj.content === "string"
            ? extractCleanUserRequest(obj.content)
            : "";
        if (!content) continue;
        allTurns.push({
          id: `agy_step_${stepIdx}`,
          role: "user",
          text: stripEnvelopePrefix(content),
          timestamp: createdAt,
        });
      } else if (type === "PLANNER_RESPONSE") {
        const content =
          typeof obj.content === "string" ? obj.content.trim() : "";
        if (!content) continue;
        allTurns.push({
          id: `agy_step_${stepIdx}`,
          role: "assistant",
          text: content,
          timestamp: createdAt,
        });
      }
    }

    if (afterTurnId) {
      const normalizedCursor = normalizeAgyTurnId(afterTurnId);
      const idx = allTurns.findIndex(
        (t) => t.id === afterTurnId || t.id === normalizedCursor
      );
      if (idx !== -1) {
        return allTurns.slice(idx + 1, idx + 1 + limit);
      }
    }

    return allTurns.slice(-limit);
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    if (this.findTranscriptPath(threadId)) return true;
    const safeId = threadId.replace(/'/g, "''");
    for (const sub of ["antigravity-cli", "antigravity"]) {
      const dbPath = path.join(
        this.geminiDir(),
        sub,
        "conversation_summaries.db"
      );
      if (!fs.existsSync(dbPath)) continue;
      const rows = await querySqliteJson<{ conversation_id?: string }>(
        dbPath,
        `SELECT conversation_id FROM conversation_summaries WHERE conversation_id = '${safeId}' LIMIT 1;`
      );
      if (rows.length > 0) return true;
    }
    return false;
  }

  async detectExternalRun(threadId: string): Promise<ExternalRunInfo | null> {
    if (!threadId) return null;
    const cached = this.transcriptPathCache.get(threadId);
    const transcriptPath =
      cached && fs.existsSync(cached)
        ? cached
        : this.findTranscriptPath(threadId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
    this.transcriptPathCache.set(threadId, transcriptPath);

    let st: fs.Stats;
    try {
      st = fs.statSync(transcriptPath);
    } catch {
      return null;
    }

    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs > 5 * 60 * 1000) return null;

    const start = Math.max(0, st.size - 32 * 1024);
    const len = st.size - start;
    if (len <= 0) return null;
    const fd = fs.openSync(transcriptPath, "r");
    let tailText = "";
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      tailText = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const detected = detectAgyTranscriptRunningState(tailText, ageMs);
    if (!detected) return null;

    return {
      provider: "agy",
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
      throw new Error("未找到 agy CLI，请检查设置中的路径配置。");
    }

    const startedAt = Date.now();
    const args = this.buildAcpArgs(request);

    request.onProgress?.({
      stage: "starting",
      message: request.threadId
        ? "正在通过 ACP 续接 Antigravity 会话..."
        : "正在通过 ACP 启动新 Antigravity 会话...",
    });

    const env = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
    };

    const poolKey = `${bin}\0${request.cwd}\0${args.join("\0")}`;
    let nextRpcId = Math.floor(Math.random() * 100_000) + 10;
    let stderrBuf = "";
    let activeSessionId = request.threadId ?? "";
    let streamedReply = "";
    let lastMessageId: string | undefined;
    let finished = false;
    let reusable = false;
    let worker: WarmRpcWorker | null = null;
    const toolsUsed: string[] = [];
    const queuedSteers: Array<{ text: string; images?: ImageAttachment[] }> = [];

    const pending = new Map<
      number,
      {
        resolve: (res: Record<string, unknown>) => void;
        reject: (err: Error) => void;
        resetTimeout: () => void;
      }
    >();

    const sendRpc = (msg: Record<string, unknown>): void => {
      worker?.send(msg);
    };

    const callRpc = (
      method: string,
      params: Record<string, unknown>,
      idleTimeoutMs = 300_000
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
                `Antigravity ACP 方法 ${method} 长时间无响应（超过 ${Math.round(
                  idleTimeoutMs / 1000
                )}s 无新事件）`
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

    const handlePermissionRequest = (msg: JsonRpcMessage): void => {
      const options = Array.isArray(msg.params?.options)
        ? (msg.params?.options as Array<{ optionId?: string; kind?: string }>)
        : [];
      const chosen =
        options.find((o) => o.kind === "allow_always" || o.kind === "allow_once") ??
        options[0];

      sendRpc({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          outcome: chosen?.optionId
            ? { outcome: "selected", optionId: chosen.optionId }
            : { outcome: "cancelled" },
        },
      });
    };

    const handleMessage = (line: string): void => {
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        return;
      }

      // Response to one of our outgoing JSON-RPC requests
      if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(msg.error.message || `ACP error (${msg.error.code})`)
          );
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }

      // Server -> Client request (e.g. session/request_permission)
      if (msg.id !== undefined && msg.method) {
        if (msg.method === "session/request_permission") {
          handlePermissionRequest(msg);
        } else {
          sendRpc({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
          });
        }
        return;
      }

      // Any incoming JSON-RPC frame means the agent is alive; reset idle timers
      for (const entry of pending.values()) {
        entry.resetTimeout();
      }

      // Streaming session/update notification
      if (msg.method === "session/update") {
        const update = msg.params?.update as Record<string, unknown> | undefined;
        if (!update) return;
        const kind = String(update.sessionUpdate ?? "");

        if (kind === "agent_message_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          if (content && content.type === "text" && typeof content.text === "string") {
            streamedReply += content.text;
            if (typeof update.messageId === "string") {
              lastMessageId = update.messageId;
            }
            request.onProgress?.({
              stage: "streaming",
              message: `Antigravity 正在回复（已生成 ${streamedReply.length} 字）...`,
              deltaText: content.text,
            });
          }
        } else if (kind === "agent_thought_chunk") {
          request.onProgress?.({
            stage: "thinking",
            message:
              toolsUsed.length > 0
                ? `Antigravity 思考中（已完成 ${toolsUsed.length} 次工具调用）...`
                : "Antigravity 思考中...",
          });
        } else if (kind === "tool_call" || kind === "tool_call_update") {
          const rawTitle = String(update.title ?? update.kind ?? "tool")
            .replace(/\s+/g, " ")
            .trim();
          const shortTitle =
            rawTitle.length > 56 ? rawTitle.slice(0, 56) + "…" : rawTitle;
          if (kind === "tool_call") {
            toolsUsed.push(shortTitle);
          }
          request.onProgress?.({
            stage: "tool",
            message: `第 ${Math.max(1, toolsUsed.length)} 步 · ${shortTitle}`,
            toolName: shortTitle,
          });
        }
      }
    };

    const failAllPending = (err: Error): void => {
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
    };

    const attachTurnHandlers = (w: WarmRpcWorker) => {
      w.setHandlers({
        onMessage: handleMessage,
        onStderr: (chunk) => {
          stderrBuf += chunk;
        },
        onError: (err) => failAllPending(err),
        onClose: (code) => {
          if (pending.size > 0) {
            failAllPending(
              new Error(stderrBuf.trim() || `agy acp 进程意外退出 (${code})`)
            );
          }
        },
      });
    };

    const onAbort = () => {
      reusable = false;
      if (activeSessionId) {
        sendRpc({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: activeSessionId },
        });
      }
      failAllPending(new Error("已手动取消执行"));
      if (worker) {
        this.acpPool.discard(worker);
        worker = null;
      }
    };

    if (request.signal) {
      if (request.signal.aborted) {
        throw new Error("已手动取消执行");
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
    }

    const openSessionOnWorker = async (
      sessionToResume: string
    ): Promise<{ worker: WarmRpcWorker; reused: boolean }> => {
      const acquired = await this.acpPool.acquire({
        poolKey,
        command: bin,
        args,
        cwd: request.cwd,
        env,
        shell: needsWindowsShell(bin),
        initialize: async (freshWorker) => {
          worker = freshWorker;
          attachTurnHandlers(freshWorker);
          await callRpc(
            "initialize",
            {
              protocolVersion: 1,
              clientCapabilities: {},
            },
            20_000
          );
        },
      });
      worker = acquired.worker;
      attachTurnHandlers(worker);

      if (sessionToResume) {
        const resumed = await callRpc(
          "session/resume",
          {
            sessionId: sessionToResume,
            cwd: request.cwd,
            mcpServers: [],
          },
          30_000
        );
        activeSessionId =
          typeof resumed.sessionId === "string" && resumed.sessionId
            ? resumed.sessionId
            : sessionToResume;
      } else {
        const created = await callRpc(
          "session/new",
          {
            cwd: request.cwd,
            mcpServers: [],
          },
          30_000
        );
        if (typeof created.sessionId !== "string" || !created.sessionId) {
          throw new Error("Antigravity ACP 未返回 sessionId");
        }
        activeSessionId = created.sessionId;
      }

      if (request.model) {
        try {
          await callRpc(
            "session/set_model",
            {
              sessionId: activeSessionId,
              modelId: request.model,
            },
            10_000
          );
        } catch {
          // Non-fatal: continue with default model if requested model is unavailable
        }
      }
      return { worker: acquired.worker, reused: acquired.reused };
    };

    try {
      const opened = await openSessionOnWorker(request.threadId ?? "");
      worker = opened.worker;

      request.onProgress?.({
        stage: "thinking",
        message: opened.reused
          ? "Antigravity 思考中（复用常驻会话）..."
          : "Antigravity 思考中...",
      });

      // Register cancel-and-resend steering controller on the live ACP session
      request.onSteerReady?.({
        mode: "cancel-and-resend",
        steer: async (steerText, steerImages) => {
          if (!activeSessionId || finished || request.signal?.aborted) {
            return { mode: "cancel-and-resend", accepted: false };
          }
          queuedSteers.push({ text: steerText, images: steerImages });
          request.onProgress?.({
            stage: "thinking",
            message: "Antigravity 正在中止当前步骤并转向新指令...",
          });
          sendRpc({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: activeSessionId },
          });
          return { mode: "cancel-and-resend", accepted: true };
        },
      });

      let currentPromptText = request.prompt;
      let currentImages = request.images;
      let executorRetryCount = 0;

      while (true) {
        streamedReply = "";
        let promptResult: Record<string, unknown> | undefined;
        try {
          promptResult = await callRpc(
            "session/prompt",
            {
              sessionId: activeSessionId,
              prompt: buildAgyPromptItems(currentPromptText, currentImages),
            },
            300_000
          );
        } catch (err) {
          if (queuedSteers.length > 0 && !request.signal?.aborted) {
            // Expected cancellation triggered by mid-turn steering; proceed to resend below
          } else {
            throw err;
          }
        }

        if (queuedSteers.length > 0 && !request.signal?.aborted) {
          const batch = queuedSteers.splice(0, queuedSteers.length);
          currentPromptText = batch
            .map((s) => `[Mid-turn Steering from @me]\n${s.text}`)
            .join("\n\n");
          currentImages = batch.flatMap((s) => s.images ?? []);
          request.onProgress?.({
            stage: "thinking",
            message: "Antigravity 已收到转向指令，正在继续...",
          });
          continue;
        }

        const replyText = streamedReply.trim();

        // Guard against Antigravity cold-start model-catalog race (`unknown model key MODEL_PLACEHOLDER_...`)
        // which ACP surfaces as a normal text chunk instead of an RPC error.
        // Discard the cold worker and re-open the session on a fresh ACP process so
        // the backend reloads its model catalog cleanly.
        if (isTransientAgyExecutorError(replyText)) {
          if (executorRetryCount < 2 && !request.signal?.aborted) {
            executorRetryCount++;
            const delayMs = executorRetryCount === 1 ? 1800 : 3000;
            request.onProgress?.({
              stage: "starting",
              message: `Antigravity 模型表冷启动中，${(delayMs / 1000).toFixed(1)}s 后重启常驻进程自动重试 (${executorRetryCount}/2)...`,
            });
            if (worker) {
              this.acpPool.discard(worker);
              worker = null;
            }
            await new Promise((r) => setTimeout(r, delayMs));
            if (request.signal?.aborted) {
              throw new Error("已手动取消执行");
            }
            const reopened = await openSessionOnWorker(activeSessionId);
            worker = reopened.worker;
            continue;
          }
          throw new Error(
            `Antigravity 后端模型初始化暂未就绪（${replyText}），请稍后重试或检查 agy 登录与网络状态。`
          );
        }

        if (!replyText) {
          const stopReason = String(promptResult?.stopReason ?? "unknown");
          throw new Error(
            `Antigravity ACP 未返回有效回复文本（${stderrBuf.trim() || `stopReason=${stopReason}`}）。`
          );
        }

        reusable = true;
        request.onProgress?.({
          stage: "done",
          message: "Antigravity 已完成回复",
        });

        return {
          threadId: activeSessionId,
          replyText,
          turnId: lastMessageId ? normalizeAgyTurnId(lastMessageId) : undefined,
          durationMs: Date.now() - startedAt,
          toolsUsed,
        };
      }
    } finally {
      finished = true;
      if (request.signal) {
        request.signal.removeEventListener("abort", onAbort);
      }
      if (worker) {
        if (reusable && worker.alive && !request.signal?.aborted) {
          this.acpPool.release(worker);
        } else {
          this.acpPool.discard(worker);
        }
        worker = null;
      }
    }
  }

  private buildAcpArgs(request: SendTurnRequest): string[] {
    const args = ["acp", "--stdio", "--dangerously-skip-permissions"];
    if (request.vaultPath) {
      args.push("--add-dir", request.vaultPath);
    }
    return args;
  }

  private findTranscriptPath(conversationId: string): string | null {
    for (const sub of ["antigravity-cli", "antigravity"]) {
      const p = path.join(
        this.geminiDir(),
        sub,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
}

function buildAgyPromptItems(
  text: string,
  images?: ImageAttachment[]
): Array<Record<string, unknown>> {
  const promptItems: Array<Record<string, unknown>> = [{ type: "text", text }];
  for (const img of images ?? []) {
    try {
      if (fs.existsSync(img.absPath)) {
        const st = fs.statSync(img.absPath);
        if (st.size <= 15 * 1024 * 1024) {
          const data = fs.readFileSync(img.absPath).toString("base64");
          promptItems.push({
            type: "image",
            mimeType: img.mimeType,
            data,
          });
        }
      }
    } catch {
      // Skip unreadable image gracefully
    }
  }
  return promptItems;
}

function extractCleanUserRequest(raw: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  if (m) return m[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .trim();
}

/**
 * Pure detector inspecting the tail lines of an Antigravity `transcript.jsonl` file
 * to determine whether an external Antigravity Desktop / CLI turn is currently running.
 */
export function detectAgyTranscriptRunningState(
  tailText: string,
  mtimeAgeMs: number
): { stage: "thinking" | "tool" | "streaming"; statusText: string } | null {
  if (mtimeAgeMs > 5 * 60 * 1000) return null;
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
    const status = String(obj.status ?? "");
    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];

    if (type === "PLANNER_RESPONSE") {
      if (status === "DONE" && toolCalls.length === 0) {
        return null;
      }
      return {
        stage: toolCalls.length > 0 ? "tool" : "thinking",
        statusText:
          toolCalls.length > 0
            ? "Antigravity 外部运行中 · 执行工具"
            : "Antigravity 外部运行中 · 思考中",
      };
    }

    if (type === "USER_INPUT") {
      return { stage: "thinking", statusText: "Antigravity 外部运行中 · 思考中" };
    }

    if (type === "GENERIC" || (status && status !== "DONE")) {
      return { stage: "tool", statusText: "Antigravity 外部运行中 · 执行中" };
    }
  }

  return null;
}

/**
 * Detects transient Antigravity cold-start executor construction errors
 * (e.g. `⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found`)
 * that ACP emits as plain assistant text instead of an RPC error.
 */
export function isTransientAgyExecutorError(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 400) return false;
  return (
    /failed to construct executor:\s*unknown model key\b/i.test(s) ||
    /unknown model key\s+MODEL_PLACEHOLDER_[A-Z0-9_]+/i.test(s)
  );
}

function normalizeAgyTurnId(raw: string): string {
  const m = /^step[-_](\d+)$/i.exec(raw.trim());
  if (m) return `agy_step_${m[1]}`;
  return raw.trim();
}

function stripEnvelopePrefix(text: string): string {
  let out = text.trim();
  if (/^\[Mid-turn Steering from [^\]]+\]/i.test(out)) {
    const nl = out.indexOf("\n");
    out = nl !== -1 ? out.slice(nl + 1).trim() : "";
  }
  const marker = "[Message from ";
  if (
    out.startsWith("[Obsidian Agent Post Envelope]") ||
    out.startsWith("[Obsidian Agent Post]")
  ) {
    const idx = out.lastIndexOf(marker);
    if (idx !== -1) {
      const nl = out.indexOf("\n", idx);
      if (nl !== -1) return out.slice(nl + 1).trim();
    }
  }
  return out;
}

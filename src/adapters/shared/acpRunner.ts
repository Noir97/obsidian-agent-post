import * as fs from "fs";
import { isAbsolute } from "path";
import {
  ExternalThreadSummary,
  ImageAttachment,
  ProviderId,
  SendTurnRequest,
  SendTurnResult,
} from "../../types";
import { buildAugmentedPath, needsWindowsShell } from "../base";
import { WarmJsonRpcPool, WarmRpcWorker } from "../rpcPool";
import { stripEnvelopePrefix } from "../../protocol/envelope";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

export interface AcpTurnOptions {
  pool: WarmJsonRpcPool;
  providerLabel: string;
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  request: SendTurnRequest;
  /**
   * How to restore an existing `threadId`:
   * - `"auto"` (default): tries `session/resume`, falling back to `session/load` on -32601 / unsupported.
   * - `"resume"`: calls `session/resume` only.
   * - `"load"`: calls `session/load` only.
   */
  resolveSessionCwd?: boolean;
  closeAfterTurn?: boolean;
  configModelValue?: (model: string) => string;
  useMessageCursor?: boolean;
  resumeStrategy?: "auto" | "resume" | "load";
  normalizeTurnId?: (rawId: string) => string;
  shouldRetryReply?: (replyText: string) => boolean;
  retryMessage?: (attempt: number, delayMs: number) => string;
  retryExhaustedError?: (replyText: string) => string;
}

/**
 * Shared Agent Client Protocol (ACP v1, JSON-RPC 2.0 over stdio) execution engine.
 * Used by Antigravity (`agy acp --stdio`), OpenCode (`opencode acp`),
 * DeepSeek Harness (`dsh --profile acp`), and user-configured Custom ACP harnesses.
 *
 * Handles:
 * - Warm idle worker pooling (`WarmJsonRpcPool`)
 * - `initialize` handshake, `session/new`, `session/resume` / `session/load` (suppressing replay chunks!)
 * - Optional `session/set_model`
 * - Session-scoped one-shot permission responses
 * - Streaming `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`)
 * - Mid-turn `cancel-and-resend` steering via `session/cancel`
 */
export async function runAcpTurn(opts: AcpTurnOptions): Promise<SendTurnResult> {
  const { pool, providerLabel, bin, args, request } = opts;
  const startedAt = Date.now();

  request.onProgress?.({
    stage: "starting",
    message: request.threadId
      ? `正在通过 ACP 续接 ${providerLabel} 会话...`
      : `正在通过 ACP 启动新 ${providerLabel} 会话...`,
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildAugmentedPath(),
    LANG: process.env.LANG || "en_US.UTF-8",
    ...(opts.env ?? {}),
  };

  const poolKey = `${bin}\0${request.cwd}\0${args.join("\0")}`;
  let nextRpcId = Math.floor(Math.random() * 100_000) + 10;
  let stderrBuf = "";
  let activeSessionId = request.threadId ?? "";
  let streamedReply = "";
  let lastMessageId: string | undefined;
  let prompting = false;
  let finished = false;
  let reusable = false;
  let worker: WarmRpcWorker | null = null;
  const toolsUsed: string[] = [];
  const queuedSteers: Array<{ text: string; images?: ImageAttachment[] }> = [];

  const pending = new Map<
    number,
    {
      resolve: (res: Record<string, unknown>) => void;
      reject: (err: Error & { rpcCode?: number }) => void;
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
    if (!worker?.alive || request.signal?.aborted) {
      return Promise.reject(new Error(request.signal?.aborted ? "已手动取消执行" : "ACP 进程已退出"));
    }
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const resetTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new Error(
              `${providerLabel} ACP 方法 ${method} 长时间无响应（超过 ${Math.round(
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

  let cancelling = false;
  const rejectedPermissions: string[] = [];
  const handlePermissionRequest = (msg: JsonRpcMessage): void => {
    const options = Array.isArray(msg.params?.options)
      ? (msg.params.options as Array<{ optionId?: string; kind?: string }>)
      : [];
    // Prefer a single grant. A stale session must never inherit another turn's permissions.
    const full = request.permissionMode === "full" && prompting && !cancelling &&
      !request.signal?.aborted && msg.params?.sessionId === activeSessionId;
    const option = (kind: string) => options.find((o) => o?.kind === kind && o.optionId);
    const chosen = full
      ? option("allow_once") ?? option("allow_always")
      : option("reject_once");

    if (!full) {
      const toolCall = msg.params?.toolCall as Record<string, unknown> | undefined;
      const title = String(
        toolCall?.title ?? toolCall?.kind ?? msg.params?.title ?? "tool"
      )
        .replace(/\s+/g, " ")
        .trim();
      if (title) rejectedPermissions.push(title);
    }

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
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as JsonRpcMessage;
    } catch {
      return;
    }

    // Response to one of our outgoing JSON-RPC requests
    if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          msg.error.message || `ACP error (${msg.error.code})`
        ) as Error & { rpcCode?: number };
        err.rpcCode = msg.error.code;
        entry.reject(err);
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
          error: {
            code: -32601,
            message: `Unsupported client method: ${msg.method}`,
          },
        });
      }
      return;
    }

    // Any incoming JSON-RPC frame means the agent is alive; reset idle timers
    for (const entry of pending.values()) {
      entry.resetTimeout();
    }

    // Ignore historical replay chunks emitted during `session/load` / `session/resume`
    if (!prompting || (msg.params?.sessionId !== undefined &&
        msg.params.sessionId !== activeSessionId)) return;

    // Streaming session/update notification
    if (msg.method === "session/update") {
      const update = msg.params?.update as Record<string, unknown> | undefined;
      if (!update) return;
      const kind = String(update.sessionUpdate ?? "");

      if (kind === "agent_message_chunk") {
        const content = update.content as Record<string, unknown> | undefined;
        if (
          content &&
          content.type === "text" &&
          typeof content.text === "string"
        ) {
          streamedReply += content.text;
          if (typeof update.messageId === "string") {
            lastMessageId = update.messageId;
          }
          request.onProgress?.({
            stage: "streaming",
            message: `${providerLabel} 正在回复（已生成 ${streamedReply.length} 字）...`,
            deltaText: content.text,
          });
        }
      } else if (kind === "agent_thought_chunk") {
        request.onProgress?.({
          stage: "thinking",
          message:
            toolsUsed.length > 0
              ? `${providerLabel} 思考中（已完成 ${toolsUsed.length} 次工具调用）...`
              : `${providerLabel} 思考中...`,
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
            new Error(stderrBuf.trim() || `${providerLabel} ACP 进程意外退出 (${code})`)
          );
        }
      },
    });
  };

  const onAbort = () => {
    cancelling = true;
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
      pool.discard(worker);
      worker = null;
    }
  };

  if (request.signal) {
    if (request.signal.aborted) {
      throw new Error("已手动取消执行");
    }
    request.signal.addEventListener("abort", onAbort, { once: true });
  }

  const restoreExistingSession = async (
    sessionToResume: string
  ): Promise<string> => {
    const strategy = opts.resumeStrategy ?? "auto";
    // Resolve the original project from this machine, never from synced Markdown.
    let cwd = request.cwd;
    if (opts.resolveSessionCwd) {
      try {
        for await (const rec of sessionRecords(callRpc)) {
          if (rec.sessionId !== sessionToResume) continue;
          if (typeof rec.cwd === "string" && isAbsolute(rec.cwd)) cwd = rec.cwd;
          break;
        }
      } catch (err) {
        if ((err as {rpcCode?: number}).rpcCode !== -32601) throw err;
      }
    }
    const params = {
      sessionId: sessionToResume,
      cwd,
      mcpServers: [],
    };
    if (strategy === "load") {
      const loaded = await callRpc("session/load", params, 30_000);
      return typeof loaded.sessionId === "string" && loaded.sessionId
        ? loaded.sessionId
        : sessionToResume;
    }
    try {
      const resumed = await callRpc("session/resume", params, 30_000);
      return typeof resumed.sessionId === "string" && resumed.sessionId
        ? resumed.sessionId
        : sessionToResume;
    } catch (err) {
      const rpcErr = err as Error & { rpcCode?: number };
      const msg = (rpcErr.message || "").toLowerCase();
      const isMethodMissing =
        rpcErr.rpcCode === -32601 ||
        msg.includes("method not found") ||
        msg.includes("unsupported") ||
        msg.includes("not implemented");
      if (strategy === "auto" && isMethodMissing) {
        const loaded = await callRpc("session/load", params, 30_000);
        return typeof loaded.sessionId === "string" && loaded.sessionId
          ? loaded.sessionId
          : sessionToResume;
      }
      throw err;
    }
  };

  const openSessionOnWorker = async (
    sessionToResume: string
  ): Promise<{ worker: WarmRpcWorker; reused: boolean }> => {
    const acquired = await pool.acquire({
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
          25_000
        );
      },
    });
    worker = acquired.worker;
    if (request.signal?.aborted) throw new Error("已手动取消执行");
    attachTurnHandlers(worker);

    if (sessionToResume) {
      activeSessionId = await restoreExistingSession(sessionToResume);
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
        throw new Error(`${providerLabel} ACP 未返回 sessionId`);
      }
      activeSessionId = created.sessionId;
    }

    if (request.model) {
      const model = request.model;
      const configure = (value: string) => callRpc("session/set_config_option", {
        sessionId: activeSessionId, configId: "model", value,
      }, 10000);
      if (opts.configModelValue) {
        await configure(opts.configModelValue(model));
      } else {
        try {
          await callRpc("session/set_model", { sessionId: activeSessionId, modelId: model }, 10000);
        } catch {
          await configure(model);
        }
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
        ? `${providerLabel} 思考中（复用常驻会话）...`
        : `${providerLabel} 思考中...`,
    });

    request.onSteerReady?.({
      mode: "cancel-and-resend",
      steer: async (steerText, steerImages) => {
        if (!activeSessionId || !prompting || finished || request.signal?.aborted) {
          return { mode: "cancel-and-resend", accepted: false };
        }
        cancelling = true;
        queuedSteers.push({ text: steerText, images: steerImages });
        request.onProgress?.({
          stage: "thinking",
          message: `${providerLabel} 正在中止当前步骤并转向新指令...`,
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
    let retryCount = 0;

    while (true) {
      streamedReply = "";
      lastMessageId = undefined;
      let promptResult: Record<string, unknown> | undefined;
      prompting = true;
      cancelling = false;
      try {
        promptResult = await callRpc(
          "session/prompt",
          {
            sessionId: activeSessionId,
            prompt: buildAcpPromptItems(currentPromptText, currentImages),
          },
          300_000
        );
      } catch (err) {
        if (queuedSteers.length > 0 && !request.signal?.aborted) {
          // Expected cancellation triggered by mid-turn steering; proceed to resend below
        } else {
          throw err;
        }
      } finally {
        prompting = false;
      }

      if (queuedSteers.length > 0 && !request.signal?.aborted) {
        const batch = queuedSteers.splice(0, queuedSteers.length);
        currentPromptText = batch
          .map((s) => `[Mid-turn Steering from @me]\n${s.text}`)
          .join("\n\n");
        currentImages = batch.flatMap((s) => s.images ?? []);
        request.onProgress?.({
          stage: "thinking",
          message: `${providerLabel} 已收到转向指令，正在继续...`,
        });
        continue;
      }

      if (promptResult?.stopReason === "cancelled") throw new Error("ACP 任务已取消");
      const fallbackResultText = extractAcpResultFallbackText(promptResult);
      const replyText = (streamedReply.trim() || fallbackResultText).trim();

      if (opts.shouldRetryReply?.(replyText)) {
        if (retryCount < 2 && !request.signal?.aborted) {
          retryCount++;
          const delayMs = retryCount === 1 ? 1800 : 3000;
          request.onProgress?.({
            stage: "starting",
            message:
              opts.retryMessage?.(retryCount, delayMs) ??
              `${providerLabel} 正在重试 (${retryCount}/2)...`,
          });
          if (worker) {
            pool.discard(worker);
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
          opts.retryExhaustedError?.(replyText) ??
            `${providerLabel} 后端暂未就绪（${replyText}），请稍后重试。`
        );
      }

      if (!replyText) {
        if (rejectedPermissions.length > 0) {
          throw new Error(
            `${providerLabel} 权限被当前模式（${request.permissionMode}）拒绝（${rejectedPermissions[0]}），请在设置中将权限模式设为「完全访问 (full)」后重试。`
          );
        }
        const stopReason = String(promptResult?.stopReason ?? "unknown");
        const detail =
          stderrBuf.trim() ||
          (toolsUsed.length > 0
            ? `stopReason=${stopReason}, 已执行 ${toolsUsed.length} 次工具调用`
            : `stopReason=${stopReason}`);
        throw new Error(`${providerLabel} ACP 未返回有效回复文本（${detail}）。`);
      }

      finished = true;
      if (opts.closeAfterTurn) {
        // DSH rejects resume of sessions still attached to the same warm process.
        try {
          await callRpc("session/close", { sessionId: activeSessionId }, 10000);
          reusable = true;
        } catch {
          // Keep the completed reply, but never reuse a worker with an active session.
          reusable = false;
        }
      } else {
        reusable = true;
      }
      if (request.signal?.aborted) throw new Error("已手动取消执行");
      request.onProgress?.({
        stage: "done",
        message: `${providerLabel} 已完成回复`,
      });

      const normalizedTurnId = lastMessageId
        ? opts.normalizeTurnId
          ? opts.normalizeTurnId(lastMessageId)
          : lastMessageId
        : undefined;
      return {
        threadId: activeSessionId,
        replyText,
        turnId: normalizedTurnId,
        syncCursor: opts.useMessageCursor ? normalizedTurnId : undefined,
        durationMs: Date.now() - startedAt,
        toolsUsed,
      };
    }
  } finally {
    prompting = false;
    finished = true;
    if (request.signal) {
      request.signal.removeEventListener("abort", onAbort);
    }
    if (worker) {
      if (reusable && worker.alive && !request.signal?.aborted) {
        pool.release(worker);
      } else {
        pool.discard(worker);
      }
      worker = null;
    }
  }
}

function extractAcpResultFallbackText(
  result: Record<string, unknown> | undefined
): string {
  if (!result) return "";
  if (typeof result.text === "string" && result.text.trim()) {
    return result.text.trim();
  }
  if (typeof result.output === "string" && result.output.trim()) {
    return result.output.trim();
  }
  if (Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const item of result.content) {
      if (
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "text" &&
        typeof (item as Record<string, unknown>).text === "string"
      ) {
        parts.push(String((item as Record<string, unknown>).text));
      }
    }
    return parts.join("").trim();
  }
  return "";
}

export function buildAcpPromptItems(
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

async function* sessionRecords(
  rpc: (method: string, params: Record<string, unknown>, ms: number) => Promise<Record<string, unknown>>,
  timeout = 8000
): AsyncGenerator<Record<string, unknown>> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc("session/list", cursor ? { cursor } : {}, timeout);
    if (!Array.isArray(page.sessions)) return;
    for (const item of page.sessions) {
      if (item && typeof item === "object" && !Array.isArray(item)) yield item;
    }
    if (typeof page.nextCursor !== "string" || !page.nextCursor || seen.has(page.nextCursor)) return;
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (seen.size < 100);
}

/**
 * Lists persisted sessions from an ACP v1 server that implements `session/list`
 * (e.g. `@deepseek-ai/dsh-acp`). Reuses the warm pool so repeated discovery is fast,
 * and returns `[]` gracefully if the server does not implement `session/list`.
 */
export async function listAcpSessions(opts: {
  pool: WarmJsonRpcPool;
  provider: ProviderId;
  bin: string;
  args: string[];
  cwd: string;
  limit?: number;
  timeoutMs?: number;
}): Promise<ExternalThreadSummary[]> {
  const { pool, provider, bin, args, cwd, limit = 80, timeoutMs = 8000 } = opts;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildAugmentedPath(),
    LANG: process.env.LANG || "en_US.UTF-8",
  };
  const poolKey = `${bin}\0${cwd}\0${args.join("\0")}`;
  let nextId = Math.floor(Math.random() * 100_000) + 10;
  let worker: WarmRpcWorker | null = null;
  let reusable = false;
  const pending = new Map<
    number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  const callRpc = (
    method: string,
    params: Record<string, unknown>,
    ms: number
  ): Promise<Record<string, unknown>> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP ${method} timed out`));
      }, ms);
      pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      worker?.send({ jsonrpc: "2.0", id, method, params });
    });
  };

  const attach = (w: WarmRpcWorker) => {
    w.setHandlers({
      onMessage: (line) => {
        let msg: JsonRpcMessage;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          msg = parsed as JsonRpcMessage;
        } catch {
          return;
        }
        if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || `ACP error (${msg.error.code})`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      },
      onError: (err) => {
        for (const p of pending.values()) p.reject(err);
        pending.clear();
      },
      onClose: () => {
        for (const p of pending.values()) p.reject(new Error("ACP closed"));
        pending.clear();
      },
    });
  };

  try {
    const acquired = await pool.acquire({
      poolKey,
      command: bin,
      args,
      cwd,
      env,
      shell: needsWindowsShell(bin),
      initialize: async (freshWorker) => {
        worker = freshWorker;
        attach(freshWorker);
        await callRpc(
          "initialize",
          { protocolVersion: 1, clientCapabilities: {} },
          timeoutMs
        );
      },
    });
    worker = acquired.worker;
    attach(worker);

    reusable = true;
    const out: ExternalThreadSummary[] = [];
    for await (const rec of sessionRecords(callRpc, timeoutMs)) {
      const meta = rec._meta as Record<string, unknown> | undefined;
      if (meta?.["opencode/child-session"] || rec.parentID || rec.parentId) continue;
      const id =
        typeof rec.sessionId === "string"
          ? rec.sessionId.trim()
          : typeof rec.id === "string"
            ? rec.id.trim()
            : "";
      if (!id) continue;
      const rawTitle =
        (typeof rec.title === "string" && rec.title.trim()) ||
        (typeof rec.cwd === "string" && rec.cwd.trim()) ||
        id;
      const cleanTitle = stripEnvelopePrefix(rawTitle).replace(/\s+/g, " ").slice(0, 80);
      const tsRaw = rec.updatedAt ?? rec.createdAt;
      const updatedAt =
        typeof tsRaw === "number"
          ? tsRaw < 1e12
            ? tsRaw * 1000
            : tsRaw
          : typeof tsRaw === "string"
            ? Date.parse(tsRaw) || Date.now()
            : Date.now();
      out.push({
        provider,
        externalId: id,
        title: provider === "dsh" && !rec.title ? `${cleanTitle} · ${id.slice(-8)}` : cleanTitle || id,
        preview:
          typeof rec.cwd === "string" && rec.cwd
            ? `${cleanTitle} · ${rec.cwd}`.slice(0, 140)
            : cleanTitle,
        updatedAt,
      });
      if (out.length >= limit) break;
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  } catch {
    reusable = false;
    return [];
  } finally {
    if (worker) {
      if (reusable && worker.alive) {
        pool.release(worker);
      } else {
        pool.discard(worker);
      }
      worker = null;
    }
  }
}

/**
 * Splits a user-configured command string (e.g. `goose acp`, `"/opt/my agent" --acp`)
 * into `[executable, ...args]` without invoking a shell.
 */
export function parseCommandLine(raw: string): { bin: string; args: string[] } | null {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  if (tokens.length === 0) return null;
  return { bin: tokens[0], args: tokens.slice(1) };
}

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentAdapter,
  AgyAppSource,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";
import {
  hydrateLoginShellPath,
  querySqliteJson,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import {
  readFileTailUtf8,
  readJsonlTailText,
  sliceExternalTurns,
} from "./shared/adapterUtils";
import { runAcpTurn } from "./shared/acpRunner";
import { WarmJsonRpcPool } from "./rpcPool";
import {
  extractEnvelopeMessageId,
  isRoomEnvelope,
  stripEnvelopePrefix,
} from "../protocol/envelope";
import { formatTimestamp } from "../protocol/formatter";

interface AgySummaryRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  last_modified_time?: string;
  parent_conversation_id?: string;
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
        const cliBrainDir = path.join(
          this.geminiDir(),
          "antigravity-cli",
          "brain",
          r.conversation_id
        );
        const appBrainDir = path.join(
          this.geminiDir(),
          "antigravity",
          "brain",
          r.conversation_id
        );
        // Antigravity CLI's conversation_summaries.db also indexes Desktop App conversations.
        // Detect actual ownership from the brain directory on disk so Desktop App threads
        // are never mislabeled `cli` (which causes `belongs to another app` on ACP resume).
        const resolvedAppSource: AgyAppSource = fs.existsSync(cliBrainDir)
          ? "cli"
          : fs.existsSync(appBrainDir)
            ? "desktop-app"
            : appSource;
        const transcriptPath = path.join(
          resolvedAppSource === "cli" ? cliBrainDir : appBrainDir,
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
          appSource: resolvedAppSource,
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

    const raw = readJsonlTailText(transcriptPath);
    const lines = raw.split(/\r?\n/);
    const allTurns: ExternalTurn[] = [];
    let pendingUserMessageId: string | undefined;
    let pendingUserFromRoom = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          continue;
        }
        obj = parsed as Record<string, unknown>;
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
        const fromRoom = isRoomEnvelope(content);
        const msgId = extractEnvelopeMessageId(content);
        pendingUserMessageId = msgId;
        pendingUserFromRoom = fromRoom;
        allTurns.push({
          id: `agy_step_${stepIdx}`,
          role: "user",
          text: stripEnvelopePrefix(content),
          timestamp: createdAt,
          ...(fromRoom ? { fromRoom: true } : {}),
          ...(msgId ? { messageId: msgId } : {}),
        });
      } else if (type === "PLANNER_RESPONSE") {
        const content =
          typeof obj.content === "string" ? obj.content.trim() : "";
        if (!content) continue;
        const hasToolCalls =
          Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        const status = typeof obj.status === "string" ? obj.status.toUpperCase() : "";
        const completionState = hasToolCalls
          ? ("intermediate" as const)
          : status === "DONE"
            ? ("final" as const)
            : undefined;
        allTurns.push({
          id: `agy_step_${stepIdx}`,
          role: "assistant",
          text: content,
          timestamp: createdAt,
          ...(pendingUserFromRoom ? { fromRoom: true } : {}),
          ...(pendingUserMessageId ? { replyToMessageId: pendingUserMessageId } : {}),
          ...(completionState ? { completionState } : {}),
        });
      }
    }

    return sliceExternalTurns(allTurns, afterTurnId, limit, normalizeAgyTurnId);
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

    const tailText = readFileTailUtf8(transcriptPath, st.size, 32 * 1024);
    if (!tailText) return null;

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

    return runAcpTurn({
      pool: this.acpPool,
      providerLabel: "Antigravity",
      bin,
      args: this.buildAcpArgs(request),
      request,
      resumeStrategy: "resume",
      useMessageCursor: true,
      normalizeTurnId: normalizeAgyTurnId,
      shouldRetryReply: isTransientAgyExecutorError,
      retryMessage: (attempt, delayMs) =>
        `Antigravity 模型表冷启动中，${(delayMs / 1000).toFixed(1)}s 后重启常驻进程自动重试 (${attempt}/2)...`,
      retryExhaustedError: (replyText) =>
        `Antigravity 后端模型初始化暂未就绪（${replyText}），请稍后重试或检查 agy 登录与网络状态。`,
    });
  }

  private buildAcpArgs(request: SendTurnRequest): string[] {
    const args = ["acp", "--stdio"];
    if (request.permissionMode === "full") args.push("--dangerously-skip-permissions");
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
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      obj = parsed as Record<string, unknown>;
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

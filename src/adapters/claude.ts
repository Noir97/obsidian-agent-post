import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentAdapter,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";
import {
  buildAugmentedPath,
  hydrateLoginShellPath,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import {
  encodeImageBlock,
  formatToolCallLabel,
  readFileTailUtf8,
  readJsonlTailText,
  sliceExternalTurns,
  sniffImageMime,
} from "./shared/adapterUtils";
import { runStreamJsonTurn } from "./shared/streamJsonRunner";
import {
  extractEnvelopeMessageId,
  isRoomEnvelope,
  stripEnvelopePrefix,
} from "../protocol/envelope";
import { formatTimestamp } from "../protocol/formatter";

export { encodeImageBlock, sniffImageMime };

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

    const raw = readJsonlTailText(meta.jsonlPath);
    const allTurns = parseClaudeJsonlTurns(raw);
    return sliceExternalTurns(allTurns, afterTurnId, limit);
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

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
      ...(this.getExtraEnv ? this.getExtraEnv() : {}),
    };

    return runStreamJsonTurn(request, {
      providerLabel: "Claude Code",
      cliLabel: "claude CLI",
      turnIdPrefix: "claude_",
      command: bin,
      env,
      resolveCwd: (sessionId, defaultCwd) => {
        const meta = sessionId ? this.findSessionMeta(sessionId) : null;
        return meta?.cwd && fs.existsSync(meta.cwd) ? meta.cwd : defaultCwd;
      },
      buildArgs: ({ sessionId, vaultPath, model }) => {
        const args = [
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--dangerously-skip-permissions",
        ];
        if (vaultPath && fs.existsSync(vaultPath)) {
          args.push("--add-dir", vaultPath);
        }
        if (sessionId) {
          args.push("--resume", sessionId);
        }
        if (model) {
          args.push("--model", model);
        }
        return args;
      },
      formatToolLabel: formatToolCallLabel,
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
  let pendingUserMessageId: string | undefined;
  let pendingUserFromRoom = false;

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

    if (type === "user") {
      const fromRoom = isRoomEnvelope(text);
      const msgId = extractEnvelopeMessageId(text);
      pendingUserMessageId = msgId;
      pendingUserFromRoom = fromRoom;
      turns.push({
        id,
        role: "user",
        text: cleaned,
        timestamp,
        ...(fromRoom ? { fromRoom: true } : {}),
        ...(msgId ? { messageId: msgId } : {}),
      });
    } else {
      turns.push({
        id,
        role: "assistant",
        text: cleaned,
        timestamp,
        ...(pendingUserFromRoom ? { fromRoom: true } : {}),
        ...(pendingUserMessageId ? { replyToMessageId: pendingUserMessageId } : {}),
      });
    }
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
      const content = msg && Array.isArray(msg.content) ? msg.content : [];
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

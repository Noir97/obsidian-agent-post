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
  hydrateLoginShellPath,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import { WarmJsonRpcPool } from "./rpcPool";
import { sliceExternalTurns } from "./shared/adapterUtils";
import { listAcpSessions, runAcpTurn } from "./shared/acpRunner";
import {
  extractEnvelopeMessageId,
  isRoomEnvelope,
  stripEnvelopePrefix,
} from "../protocol/envelope";
import { formatTimestamp } from "../protocol/formatter";

/**
 * OpenCode (`opencode`) adapter powered by native `opencode acp` (ACP v1 over stdio)
 * and CLI session discovery (`opencode session list --format json` / `opencode export`).
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly id = "opencode" as const;
  private acpPool = new WarmJsonRpcPool(5 * 60 * 1000, 2);

  constructor(private getExecutableOverride: () => string) {}

  dispose(): void {
    this.acpPool.disposeAll();
  }

  private resolveBin(): string | null {
    const direct = resolveExecutable("opencode", this.getExecutableOverride());
    if (direct) return direct;
    const extra = path.join(
      os.homedir(),
      ".opencode",
      "bin",
      process.platform === "win32" ? "opencode.exe" : "opencode"
    );
    try {
      if (fs.existsSync(extra) && fs.statSync(extra).isFile()) return extra;
    } catch {
      // ignore
    }
    return null;
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      return {
        provider: "opencode",
        available: false,
        error: "未找到 opencode CLI，请安装 OpenCode 或在设置中指定路径。",
      };
    }

    const ver = await runQuickCommand(bin, ["--version"], 6000);
    return {
      provider: "opencode",
      available: ver.exitCode === 0,
      executablePath: bin,
      version: ver.stdout.trim() || ver.stderr.trim() || "opencode",
      authHint: "ACP JSON-RPC 2.0 (opencode acp)",
      error:
        ver.exitCode === 0
          ? undefined
          : ver.stderr.trim() || "opencode --version 执行失败",
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) return [];

    // Prefer ACP `session/list` (covers all workspaces, reuses warm pool);
    // fall back to `opencode session list --format json` for older OpenCode CLIs.
    const acpListed = await listAcpSessions({
      pool: this.acpPool,
      provider: "opencode",
      bin,
      args: ["acp"],
      cwd: os.homedir(),
      limit,
    });
    if (acpListed.length > 0) return acpListed;

    const res = await runQuickCommand(
      bin,
      ["session", "list", "--format", "json", "-n", String(Math.max(1, limit))],
      8000
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];

    return parseOpenCodeSessionList(res.stdout, limit);
  }

  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit = 40
  ): Promise<ExternalTurn[]> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin || !summary.externalId) return [];

    // OpenCode v2+ uses `opencode session export <id>`; older v1.x used `opencode export <id>`
    let res = await runQuickCommand(
      bin,
      ["--standalone", "session", "export", summary.externalId],
      10_000
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      res = await runQuickCommand(bin, ["export", summary.externalId], 10_000);
    }
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];

    const allTurns = parseOpenCodeExportTurns(res.stdout);
    return sliceExternalTurns(allTurns, afterTurnId, limit);
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    const threads = await this.listExternalThreads(1000);
    return threads.some((t) => t.externalId === threadId);
  }

  async detectExternalRun(_threadId: string): Promise<ExternalRunInfo | null> {
    return null;
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      throw new Error("未找到 opencode CLI，请检查设置中的路径配置。");
    }

    return runAcpTurn({
      pool: this.acpPool,
      providerLabel: "OpenCode",
      bin,
      args: ["acp"],
      request,
      resolveSessionCwd: true,
      useMessageCursor: true,
      resumeStrategy: "auto",
      normalizeTurnId: (rawId) =>
        rawId.startsWith("opencode_") ? rawId : `opencode_${rawId}`,
    });
  }
}

export function parseOpenCodeSessionList(
  rawJson: string,
  limit = 80
): ExternalThreadSummary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return [];
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).sessions)
      ? ((parsed as Record<string, unknown>).sessions as unknown[])
      : [];

  const out: ExternalThreadSummary[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    // Skip child/sub-agent sessions when parentID is present
    if (typeof rec.parentID === "string" && rec.parentID.trim()) continue;
    if (typeof rec.parentId === "string" && rec.parentId.trim()) continue;

    const rawTitle =
      (typeof rec.title === "string" && rec.title.trim()) ||
      (typeof rec.slug === "string" && rec.slug.trim()) ||
      id;
    const cleanTitle = stripEnvelopePrefix(rawTitle).replace(/\s+/g, " ").slice(0, 80);
    const updatedRaw =
      typeof rec.updated === "number"
        ? rec.updated
        : typeof rec.updatedAt === "number"
          ? rec.updatedAt
          : rec.time &&
              typeof rec.time === "object" &&
              typeof (rec.time as Record<string, unknown>).updated === "number"
            ? ((rec.time as Record<string, unknown>).updated as number)
            : typeof rec.updated === "string"
              ? Date.parse(rec.updated) || Date.now()
              : Date.now();
    const updatedAt = updatedRaw < 1e12 ? updatedRaw * 1000 : updatedRaw;
    const dir = typeof rec.directory === "string" ? rec.directory : "";

    out.push({
      provider: "opencode",
      externalId: id,
      title: cleanTitle || id,
      preview: dir ? `${cleanTitle} · ${dir}`.slice(0, 140) : cleanTitle,
      updatedAt,
    });
  }

  return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function parseOpenCodeExportTurns(rawJson: string): ExternalTurn[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rec = parsed as Record<string, unknown>;
  const messages = Array.isArray(rec.messages) ? rec.messages : [];
  const turns: ExternalTurn[] = [];
  let pendingUserMessageId: string | undefined;
  let pendingUserFromRoom = false;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const entry = m as Record<string, unknown>;
    const info =
      entry.info && typeof entry.info === "object"
        ? (entry.info as Record<string, unknown>)
        : entry;
    const role = String(info.role ?? info.type ?? "").toLowerCase();
    if (role !== "user" && role !== "assistant") continue;

    const parts = Array.isArray(entry.parts) ? entry.parts
      : Array.isArray(entry.content) ? entry.content : [];
    const textChunks: string[] = [];
    for (const p of parts) {
      if (!p || typeof p !== "object") continue;
      const pr = p as Record<string, unknown>;
      if (pr.type === "text" && typeof pr.text === "string" && pr.text.trim()) {
        textChunks.push(pr.text.trim());
      }
    }
    if (!textChunks.length && typeof entry.text === "string" && entry.text.trim()) {
      textChunks.push(entry.text.trim());
    }
    if (textChunks.length === 0 && typeof entry.content === "string" && entry.content.trim()) {
      textChunks.push(entry.content.trim());
    }
    const combined = textChunks.join("\n\n").trim();
    if (!combined) continue;

    const msgId = typeof info.id === "string" && info.id ? info.id : `idx_${i}`;
    const createdRaw =
      info.time &&
      typeof info.time === "object" &&
      typeof (info.time as Record<string, unknown>).created === "number"
        ? ((info.time as Record<string, unknown>).created as number)
        : undefined;
    const ts =
      createdRaw !== undefined
        ? formatTimestamp(new Date(createdRaw < 1e12 ? createdRaw * 1000 : createdRaw))
        : undefined;

    if (role === "user") {
      const fromRoom = isRoomEnvelope(combined);
      const envelopeMsgId = extractEnvelopeMessageId(combined);
      pendingUserMessageId = envelopeMsgId;
      pendingUserFromRoom = fromRoom;
      turns.push({
        id: msgId.startsWith("opencode_") ? msgId : `opencode_${msgId}`,
        role: "user",
        text: stripEnvelopePrefix(combined),
        timestamp: ts,
        ...(fromRoom ? { fromRoom: true } : {}),
        ...(envelopeMsgId ? { messageId: envelopeMsgId } : {}),
      });
    } else {
      turns.push({
        id: msgId.startsWith("opencode_") ? msgId : `opencode_${msgId}`,
        role: "assistant",
        text: combined,
        timestamp: ts,
        ...(pendingUserFromRoom ? { fromRoom: true } : {}),
        ...(pendingUserMessageId ? { replyToMessageId: pendingUserMessageId } : {}),
      });
    }
  }

  return turns;
}

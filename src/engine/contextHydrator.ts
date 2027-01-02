import { HydratedNote, ImageAttachment, VaultBridge } from "../types";
import { splitFrontmatter } from "../protocol/frontmatter";
import {
  extractHeadingSection,
  extractWikilinks,
  findDraftZone,
  normalizeHandle,
} from "../protocol/markdown";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
};

/**
 * Pure VaultBridge-based context hydrator (zero Node imports — Mobile-safe).
 * Resolves `[[wikilinks]]`, `![[image.png]]`, standard Markdown images, and fork history excerpts.
 */
export function stripExecutionTrace(text: string): string {
  return text.replace(/^> *\[!note\]- *(?:执行轨迹|Execution trace)[^\n]*(?:\n>[^\n]*)*\n?/gim, "").trim();
}

export async function hydrateWikilinks(
  vault: VaultBridge,
  text: string,
  sourcePath: string,
  maxPerNote: number,
  maxTotal: number
): Promise<HydratedNote[]> {
  const refs = extractWikilinks(text);
  const hydrated: HydratedNote[] = [];
  let totalChars = 0;

  for (const ref of refs) {
    const turnHeading = /^T\d{3,}\b/i.test(ref.heading ?? "");
    if (!turnHeading && totalChars >= maxTotal) continue;
    const targetPath = await vault.resolveLinkPath(ref.path, sourcePath);
    if (!targetPath || targetPath === sourcePath) continue;
    if (!targetPath.endsWith(".md")) continue;
    if (!(await vault.exists(targetPath))) continue;

    let raw = await vault.read(targetPath);
    const type = turnHeading ? splitFrontmatter(raw).data.type : undefined;
    const turn = type === "agent-thread" || type === "agent-room";
    if (!turn && totalChars >= maxTotal) continue;
    if (ref.heading) {
      const sec = extractHeadingSection(raw, ref.heading);
      if (turnHeading && !sec) continue;
      if (sec) raw = sec;
      if (turn) {
        raw = stripExecutionTrace(raw)
          .replace(/^### [^\n]+\r?\n(?:%% *ap:turn=[^\n]+%%\r?\n)?/, "")
          .replace(/\n---\s*$/, "").trim();
      }
    }

    const budget = turn ? raw.length : Math.min(maxPerNote, maxTotal - totalChars);
    const truncated = raw.length > budget;
    const content = truncated ? raw.slice(0, budget) + "\n...(truncated)" : raw;
    if (!turn) totalChars += content.length;

    hydrated.push({
      link: ref.raw,
      filePath: targetPath,
      heading: ref.heading,
      content,
      truncated,
    });
  }
  return hydrated;
}

export async function extractImageAttachments(
  vault: VaultBridge,
  text: string,
  sourcePath: string
): Promise<ImageAttachment[]> {
  const candidatePaths: Array<{ link: string; rawPath: string }> = [];
  // 1. Obsidian wikilink embeds: ![[Pasted image ....png]] or [[img.jpg]]
  for (const ref of extractWikilinks(text)) {
    candidatePaths.push({ link: ref.raw, rawPath: ref.path });
  }
  // 2. Standard Markdown images: ![alt](path/to/image.png)
  const mdImgRe = /!\[[^\]]*\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdImgRe.exec(text)) !== null) {
    let decoded = m[1];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep original
    }
    candidatePaths.push({ link: m[0], rawPath: decoded });
  }

  const attachments: ImageAttachment[] = [];
  const seen = new Set<string>();
  const vaultRoot = vault.getVaultRootPath();

  for (const item of candidatePaths) {
    if (attachments.length >= 6) break;
    const ext = getLowerExtname(item.rawPath);
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) continue;

    const resolved =
      (await vault.resolveLinkPath(item.rawPath, sourcePath)) ??
      ((await vault.exists(item.rawPath)) ? item.rawPath : null);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);

    attachments.push({
      link: item.link,
      filePath: resolved,
      absPath: joinVaultFsPath(vaultRoot, resolved),
      mimeType,
    });
  }
  return attachments;
}

export function buildForkSeedExcerpt(
  threadMarkdown: string,
  maxChars: number
): string {
  const { body } = splitFrontmatter(threadMarkdown);
  const trimmed = body.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return "...(earlier turns omitted)...\n\n" + trimmed.slice(-maxChars);
}

const ROOM_TURN_HEADING_RE = /^###\s+T(\d{3,})\s+·\s+(@[^·\n]+?)(?:\s+·\s+.*)?$/;
const ROOM_SILENT_WATERMARK_RE =
  /^\s*%%\s*ap:silent=@([^|%\n]+?)\s*\|\s*turn=T(\d{3,})\s*%%\s*$/i;
const ROOM_META_LINE_RE = /^\s*%%\s*ap:[^%\n]+%%\s*$/;

interface RoomTurnEntry {
  seq: number;
  speaker: string;
  speakerLower: string;
  body: string;
}

/**
 * Computes incremental Room conversation context that `targetHandle` has not yet seen
 * (Lazy Catch-up + concurrent-turn sibling visibility).
 *
 * Rules:
 * - Finds the highest turn sequence `< currentTurnSeq` where `targetHandle` either spoke
 *   or recorded a silent read watermark (`%% ap:silent=@Handle | turn=Txxx %%`).
 * - Includes:
 *   1. Sibling Agent replies from `lastParticipatedSeq` (which ran concurrently with `targetHandle`).
 *   2. All user + peer messages in `lastParticipatedSeq < seq < currentTurnSeq` (Lazy Catch-up).
 *   3. Peer replies already committed in `currentTurnSeq` (for intra-turn relays), never
 *      duplicating `currentTurnSeq`'s `@me` prompt or an explicit `excludeBody`.
 */
export function extractMissedRoomContext(
  roomMarkdown: string,
  targetHandle: string,
  currentTurnSeq: number | undefined,
  opts?: { maxChars?: number; excludeBody?: string }
): string {
  const targetLower = normalizeHandle(targetHandle).toLowerCase();
  if (!targetLower) return "";

  const maxChars = opts?.maxChars ?? 12_000;
  const excludeNorm = opts?.excludeBody?.trim() ?? "";

  const allLines = roomMarkdown.split(/\r?\n/);
  const draft = findDraftZone(roomMarkdown);
  const bodyLines = draft ? allLines.slice(0, draft.separatorLine) : allLines;

  const entries: RoomTurnEntry[] = [];
  const silentTurns = new Set<number>();

  let activeSeq: number | null = null;
  let activeSpeaker = "";
  let activeBuf: string[] = [];
  let fence: string | null = null;

  const flushActive = () => {
    if (activeSeq === null) return;
    const cleaned = stripExecutionTrace(
      activeBuf
        .filter((l) => !ROOM_META_LINE_RE.test(l))
        .join("\n")
        .trim()
    ).trim();
    if (cleaned) {
      const normalizedSpeaker = activeSpeaker.startsWith("@")
        ? `@${normalizeHandle(activeSpeaker)}`
        : activeSpeaker;
      entries.push({
        seq: activeSeq,
        speaker: normalizedSpeaker,
        speakerLower: normalizedSpeaker.replace(/^@/, "").toLowerCase(),
        body: cleaned,
      });
    }
    activeSeq = null;
    activeSpeaker = "";
    activeBuf = [];
  };

  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && !trimmed.slice(fence.length).trim()) {
        fence = null;
      }
      if (activeSeq !== null) activeBuf.push(line);
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fm) {
      fence = fm[1];
      if (activeSeq !== null) activeBuf.push(line);
      continue;
    }

    const silentMatch = ROOM_SILENT_WATERMARK_RE.exec(line);
    if (silentMatch) {
      const who = normalizeHandle(silentMatch[1]).toLowerCase();
      const seq = Number(silentMatch[2]);
      if (who === targetLower && Number.isFinite(seq)) {
        silentTurns.add(seq);
      }
      continue;
    }

    const headingMatch = ROOM_TURN_HEADING_RE.exec(trimmed);
    if (headingMatch) {
      flushActive();
      activeSeq = Number(headingMatch[1]);
      activeSpeaker = headingMatch[2].trim();
      activeBuf = [];
      continue;
    }

    if (activeSeq !== null) {
      activeBuf.push(line);
    }
  }
  flushActive();

  if (entries.length === 0) return "";

  const effectiveCurrent =
    currentTurnSeq ?? Math.max(...entries.map((e) => e.seq)) + 1;

  let lastParticipatedSeq = 0;
  for (const e of entries) {
    if (e.seq < effectiveCurrent && e.speakerLower === targetLower) {
      if (e.seq > lastParticipatedSeq) lastParticipatedSeq = e.seq;
    }
  }
  for (const s of silentTurns) {
    if (s < effectiveCurrent && s > lastParticipatedSeq) {
      lastParticipatedSeq = s;
    }
  }

  const missed: RoomTurnEntry[] = [];
  for (const e of entries) {
    if (e.speakerLower === targetLower) continue;
    const isUser = e.speakerLower === "me";
    if (excludeNorm && e.body === excludeNorm) continue;

    if (e.seq === lastParticipatedSeq && lastParticipatedSeq > 0) {
      // Concurrent sibling Agent reply from the last turn targetHandle participated in
      if (!isUser) missed.push(e);
    } else if (e.seq > lastParticipatedSeq && e.seq < effectiveCurrent) {
      // Full missed turns while targetHandle was not invoked (Lazy Catch-up)
      missed.push(e);
    } else if (e.seq === effectiveCurrent && !isUser) {
      // Peer replies already written in the current turn (e.g. intra-turn auto-relay)
      missed.push(e);
    }
  }

  if (missed.length === 0) return "";

  const formatted = missed.map(
    (e) =>
      `### T${String(e.seq).padStart(3, "0")} · ${e.speaker}\n${e.body}`
  );

  // Keep the most recent missed blocks within `maxChars` budget
  const kept: string[] = [];
  let total = 0;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const chunk = formatted[i];
    if (kept.length > 0 && total + chunk.length + 2 > maxChars) {
      kept.unshift("...(earlier missed Room messages omitted)...");
      break;
    }
    if (kept.length === 0 && chunk.length > maxChars) {
      kept.unshift(chunk.slice(0, maxChars) + "\n...(truncated)");
      break;
    }
    kept.unshift(chunk);
    total += chunk.length + 2;
  }

  return kept.join("\n\n");
}

function getLowerExtname(rawPath: string): string {
  const clean = rawPath.split(/[?#]/)[0];
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function joinVaultFsPath(vaultRoot: string, relPath: string): string {
  if (!vaultRoot) return relPath;
  const sep = vaultRoot.includes("\\") && !vaultRoot.includes("/") ? "\\" : "/";
  const cleanRoot = vaultRoot.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "").replace(/\//g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

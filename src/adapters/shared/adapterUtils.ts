import * as fs from "fs";
import { ExternalTurn, ImageAttachment } from "../../types";
import { isSilentRoomReply } from "../../protocol/envelope";

/** Hard ceiling for any single JSONL tail read (4 MB) so multi-GB CLI rollouts NEVER freeze or OOM Obsidian's renderer. */
export const DEFAULT_MAX_JSONL_BYTES = 4 * 1024 * 1024;

export interface JsonlTailLine {
  text: string;
  byteOffset: number;
  lineIndex: number;
}

/**
 * Bounded, byte-offset-accurate JSONL tail reader (Desktop-only).
 * - Small files (`<= maxBytes`): reads from byte 0 with exact 0-based `lineIndex`.
 * - Huge files (`> maxBytes`, e.g. 1 GB Codex rollouts): seeks directly to the tail
 *   (or `fromByteOffset` if supplied and within `maxBytes` of EOF), skips any partial
 *   leading line, and records each line's exact file `byteOffset` for O(1) incremental sync.
 */
export function readJsonlTailLines(
  filePath: string,
  opts?: { maxBytes?: number; fromByteOffset?: number }
): { lines: JsonlTailLine[]; truncatedFromHead: boolean; fileSize: number } {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_JSONL_BYTES;
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { lines: [], truncatedFromHead: false, fileSize: 0 };
  }
  const fileSize = st.size;
  if (fileSize <= 0) {
    return { lines: [], truncatedFromHead: false, fileSize: 0 };
  }

  let startOffset = Math.max(0, fileSize - maxBytes);
  let alignedToExplicitOffset = false;
  if (
    typeof opts?.fromByteOffset === "number" &&
    Number.isFinite(opts.fromByteOffset) &&
    opts.fromByteOffset >= 0 &&
    opts.fromByteOffset <= fileSize &&
    fileSize - opts.fromByteOffset <= maxBytes
  ) {
    startOffset = opts.fromByteOffset;
    alignedToExplicitOffset = true;
  }

  const len = fileSize - startOffset;
  if (len <= 0) {
    return { lines: [], truncatedFromHead: startOffset > 0, fileSize };
  }

  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(len);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, len, startOffset);
  } finally {
    fs.closeSync(fd);
  }
  const view = bytesRead === len ? buf : buf.subarray(0, bytesRead);

  let pos = 0;
  // When seeking into the middle of a large file without an explicit line-start offset,
  // discard the first partial line up to the next '\n'.
  if (startOffset > 0 && !alignedToExplicitOffset) {
    const firstNl = view.indexOf(0x0a);
    if (firstNl === -1) {
      return { lines: [], truncatedFromHead: true, fileSize };
    }
    pos = firstNl + 1;
  }

  const lines: JsonlTailLine[] = [];
  let lineIndex = 0;
  while (pos < view.length) {
    const nl = view.indexOf(0x0a, pos);
    const end = nl === -1 ? view.length : nl;
    const rawEnd = end > pos && view[end - 1] === 0x0d ? end - 1 : end;
    lines.push({
      text: view.subarray(pos, rawEnd).toString("utf8"),
      byteOffset: startOffset + pos,
      lineIndex,
    });
    lineIndex++;
    if (nl === -1) break;
    pos = nl + 1;
  }

  return {
    lines,
    truncatedFromHead: startOffset > 0,
    fileSize,
  };
}

/**
 * Bounded UTF-8 tail reader for JSONL logs whose entries carry embedded IDs (AGY/Claude/WorkBuddy).
 * Guarantees we never allocate > `maxBytes` (default 4 MB) even on giant transcripts.
 */
export function readJsonlTailText(
  filePath: string,
  maxBytes = DEFAULT_MAX_JSONL_BYTES
): string {
  const { lines } = readJsonlTailLines(filePath, { maxBytes });
  return lines.map((l) => l.text).join("\n");
}

/**
 * Reads up to `maxBytes` from the tail of a file synchronously (Desktop-only).
 */
export function readFileTailUtf8(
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

function annotateSilentRoomPairs(turns: ExternalTurn[]): ExternalTurn[] {
  return turns.map((cur, i) => {
    const next = i + 1 < turns.length ? turns[i + 1] : undefined;
    if (
      cur.role === "user" &&
      cur.fromRoom &&
      next &&
      next.role === "assistant" &&
      isSilentRoomReply(next.text)
    ) {
      return { ...cur, silentRoomPair: true };
    }
    return cur;
  });
}

/**
 * Unified incremental turn slicing across all CLI adapters:
 * - Annotates complete Room `[AP_SILENT]` pairs BEFORE pagination so a `limit` boundary between
 *   a Room broadcast prompt and its `[AP_SILENT]` reply never strands the prompt in the Thread,
 *   while still advancing `last_synced_turn` cleanly across pages.
 * - Initial import (`!afterTurnId`): returns the latest `limit` turns.
 * - Incremental sync (`afterTurnId` set): returns strictly turns AFTER that cursor;
 *   if the cursor cannot be located in the log (e.g. rotated/invalidated), returns `[]`
 *   instead of silently replaying historical turns.
 */
export function sliceExternalTurns(
  allTurns: ExternalTurn[],
  afterTurnId: string | undefined,
  limit: number,
  normalizeCursor?: (id: string) => string
): ExternalTurn[] {
  const annotated = annotateSilentRoomPairs(allTurns);
  if (!afterTurnId) {
    return annotated.slice(-limit);
  }
  const normalized = normalizeCursor ? normalizeCursor(afterTurnId) : afterTurnId;
  const idx = annotated.findIndex(
    (t) => t.id === afterTurnId || t.id === normalized
  );
  if (idx === -1) {
    return [];
  }
  return annotated.slice(idx + 1, idx + 1 + limit);
}

/**
 * Encodes a local image attachment into an Anthropic/CodeBuddy stream-json base64 image block.
 */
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
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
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

export function formatToolCallLabel(name: string, input: unknown): string {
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

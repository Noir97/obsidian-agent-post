import { ParsedTrigger, WikilinkRef } from "../types";
import { splitFrontmatter } from "./frontmatter";
import { sha256Hex } from "./sha256";

// Unicode-friendly @handle token: Chinese/CJK, letters, digits, underscore, hyphen
export const HANDLE_TOKEN = "[\\p{L}\\p{N}_-]+";
// Handle allowing single internal spaces (e.g. "PA Coder", "PA Eval") for explicit draft gates & validation
export const HANDLE_WITH_SPACES = "[\\p{L}\\p{N}_-]+(?:[ \\t]+[\\p{L}\\p{N}_-]+)*";

const DRAFT_VERB = "(?:发送给|发给|转给|send\\s+to|send|ask|to)";
const DRAFT_TARGETS_WITH_VERB = `(?:${DRAFT_VERB}\\s+((?:@${HANDLE_WITH_SPACES})(?:\\s+@${HANDLE_WITH_SPACES})*))`;
const DRAFT_TARGETS_SHORT = `((?:@${HANDLE_TOKEN})(?:\\s+@${HANDLE_TOKEN})*)`;

// Bottom draft send gate: "- [x] 发送给 @handle1 @handle2 (-> [[dest]])"
// Supports handles with internal spaces after explicit verb (e.g. "- [x] 发送给 @PA Eval @PA Coder"),
// plus short form "- [x] @handle1" for single-token handles (case-insensitive for English verbs like "Send to").
const CHECKED_DRAFT_GATE_RE = new RegExp(
  `^\\s*[-*]\\s+\\[[xX]\\]\\s+(?:${DRAFT_TARGETS_WITH_VERB}|${DRAFT_TARGETS_SHORT})(?:\\s*(?:->|→)\\s*\\[\\[([^\\[\\]|]+)\\]\\])?\\s*$`,
  "iu"
);

// Unchecked bottom draft gate (used to detect draft zone / CM6 widget)
export const UNCHECKED_DRAFT_GATE_RE = new RegExp(
  `^\\s*[-*]\\s+\\[ \\]\\s+(?:${DRAFT_TARGETS_WITH_VERB}|${DRAFT_TARGETS_SHORT})(?:\\s*(?:->|→)\\s*\\[\\[([^\\[\\]|]+)\\]\\])?\\s*$`,
  "iu"
);

// Inline checked mention anywhere in a note/thread/room:
// "- [x] @handle question text (-> [[dest]])"
const CHECKED_INLINE_PREFIX_RE = /^\s*[-*]\s+\[[xX]\]\s+(@.+)$/;

// Unchecked relay line inside an Agent turn (for auto-bounded relay or waiting detection):
// "- [ ] @handle question text"
export const UNCHECKED_INLINE_MENTION_RE = /^\s*[-*]\s+\[ \]\s+(@.+)$/;

// Hidden Obsidian comment mention: "%% @handle question %%"
const HIDDEN_COMMENT_RE = /%%\s*(@[^%]+?)\s*%%/gu;

// Optional return-reply shortcut checkbox generated after cross-agent embed:
// "- [x] 回传给 @handle" / "- [x] Relay reply back to @handle"
const CHECKED_RELAY_BACK_RE = new RegExp(
  `^\\s*[-*]\\s+\\[[xX]\\]\\s+(?:将以上.*?回传给|回传给|relay\\s+back\\s+to)\\s+@(${HANDLE_WITH_SPACES})\\s*$`,
  "iu"
);

const DEST_SUFFIX_RE = /\s*(?:->|→)\s*\[\[([^[\]|]+)\]\]\s*$/;
const WIKILINK_RE = /(!?)\[\[([^[\]]+)\]\]/g;
const DRAFT_HEADING_RE = /^##\s+(?:@me|User|我)\s*$/i;
const PROCESSED_MARKER_RE = /%%\s*ap:(?:done|sent|running|error)=/;
const TURN_META_RE = /%%\s*ap:turn=([^\s|]+)(?:\s*\|\s*(.+?))?\s*%%/;
const HOP_META_RE = /\bhop=(\d+)/;
const FROM_META_RE = /\bfrom=@([^|%]+?)(?=\s*\||\s*%%|$)/u;

const VALID_HANDLE_RE = new RegExp(`^${HANDLE_WITH_SPACES}$`, "u");
const SINGLE_TOKEN_AT_RE = new RegExp(`^@(${HANDLE_TOKEN})`, "u");
const MENTION_BOUNDARY_RE = /^$|^[ \t：:\u3000@,.，。!?！？)\]}」】]/;

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, "").replace(/[ \t]+/g, " ");
}

/**
 * Validates an Agent @handle against characters that break Markdown/YAML/wikilinks/filenames.
 * Allows Chinese/CJK, letters, digits, underscore, hyphen, and internal single spaces.
 */
export function validateHandle(raw: string): { ok: boolean; normalized: string; error?: string } {
  const normalized = normalizeHandle(raw);
  if (!normalized) {
    return { ok: false, normalized: "", error: "请输入有效的 @handle 名称" };
  }
  if (normalized.length > 48) {
    return { ok: false, normalized, error: "名称过长，请控制在 48 个字符以内" };
  }
  if (!VALID_HANDLE_RE.test(normalized)) {
    return {
      ok: false,
      normalized,
      error: "名称仅支持中英文、数字、下划线、连字符和普通空格（不可含 @ # [ ] | / : * ? 等特殊符号）",
    };
  }
  return { ok: true, normalized };
}

const ROOM_BROADCAST_ALL_RE =
  /(?:^|[\s(\[「（])@(?:all|everyone|所有人|全员)(?=$|[\s，,。.!！?？：:)\]」】])/iu;

/**
 * Extracts Room participant handles explicitly `@`-mentioned in the user's draft text
 * (ignoring fenced code blocks and `>` blockquotes so pasted quotes never hijack routing).
 * Returns `{ targets: [], isBroadcastAll: false }` when no specific member was addressed.
 */
export function extractExplicitRoomMentions(
  draftText: string,
  candidateHandles: string[]
): { targets: string[]; isBroadcastAll: boolean } {
  if (!draftText.trim() || candidateHandles.length === 0) {
    return { targets: [], isBroadcastAll: false };
  }

  const lines = draftText.split(/\r?\n/);
  const activeLines: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const s = line.trim();
    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) fence = null;
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(s);
    if (fm) {
      fence = fm[1];
      continue;
    }
    if (s.startsWith(">")) continue;
    activeLines.push(line);
  }

  const cleanText = activeLines.join("\n");
  if (!cleanText.trim()) {
    return { targets: [], isBroadcastAll: false };
  }

  if (ROOM_BROADCAST_ALL_RE.test(cleanText)) {
    return { targets: [...candidateHandles], isBroadcastAll: true };
  }

  const sorted = [...candidateHandles]
    .map((h) => normalizeHandle(h))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const matched: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < cleanText.length; i++) {
    if (cleanText[i] !== "@") continue;
    // Skip email addresses like `user@example.com`, while allowing Chinese/punctuation before `@` (e.g. `请@Alpha 看一下`)
    if (i > 0 && /[A-Za-z0-9._%+-]/.test(cleanText[i - 1])) continue;

    const afterAt = cleanText.slice(i + 1);
    const afterAtLower = afterAt.toLowerCase();
    for (const handle of sorted) {
      if (afterAtLower.startsWith(handle.toLowerCase())) {
        const nextChar = afterAt.slice(handle.length, handle.length + 1);
        if (MENTION_BOUNDARY_RE.test(nextChar)) {
          const key = handle.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            matched.push(handle);
          }
          i += handle.length;
          break;
        }
      }
    }
  }

  return { targets: matched, isBroadcastAll: false };
}

export function extractHandles(rawHandles: string): string[] {
  const re = new RegExp(`@(${HANDLE_WITH_SPACES})(?=\\s+@|\\s*$)`, "gu");
  const seen = new Set<string>();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawHandles)) !== null) {
    const h = normalizeHandle(m[1]);
    const key = h.toLowerCase();
    if (h && !seen.has(key)) {
      seen.add(key);
      out.push(h);
    }
  }
  return out;
}

/**
 * Parses one or more leading `@handle` mentions from a line or comment body,
 * supporting handles that contain spaces when present in `knownHandles` (longest-first match).
 */
export function parseLeadingMentions(
  raw: string,
  knownHandles?: Set<string>
): { targets: string[]; remainder: string } | null {
  const sortedKnown = knownHandles
    ? Array.from(knownHandles)
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
    : [];

  let pos = 0;
  const targets: string[] = [];
  const seen = new Set<string>();

  while (pos < raw.length) {
    if (raw[pos] !== "@") break;
    const afterAt = raw.slice(pos + 1);
    const afterAtLower = afterAt.toLowerCase();

    let matchedHandle: string | null = null;
    for (const kh of sortedKnown) {
      if (afterAtLower.startsWith(kh)) {
        const boundaryChar = afterAt.slice(kh.length, kh.length + 1);
        if (MENTION_BOUNDARY_RE.test(boundaryChar)) {
          matchedHandle = normalizeHandle(afterAt.slice(0, kh.length));
          pos += 1 + kh.length;
          break;
        }
      }
    }

    if (!matchedHandle) {
      const m = SINGLE_TOKEN_AT_RE.exec(raw.slice(pos));
      if (!m) break;
      matchedHandle = normalizeHandle(m[1]);
      pos += m[0].length;
    }

    const key = matchedHandle.toLowerCase();
    if (matchedHandle && !seen.has(key)) {
      seen.add(key);
      targets.push(matchedHandle);
    }

    // Check if another `@handle` immediately follows whitespace
    const wsMatch = /^[ \t]+(?=@)/.exec(raw.slice(pos));
    if (wsMatch) {
      pos += wsMatch[0].length;
      continue;
    }
    break;
  }

  if (targets.length === 0) return null;
  return { targets, remainder: raw.slice(pos) };
}

function parseMentionAndPrompt(
  raw: string,
  knownHandles?: Set<string>
): { targets: string[]; prompt: string; destination?: string } | null {
  const parsed = parseLeadingMentions(raw, knownHandles);
  if (!parsed) return null;
  const sepMatch = /^[ \t：:\u3000]+(.+?)\s*$/.exec(parsed.remainder);
  if (!sepMatch) return null;
  const targets = filterKnownHandles(parsed.targets, knownHandles);
  if (targets.length === 0) return null;
  const { prompt, destination } = splitDestination(sepMatch[1]);
  if (!prompt) return null;
  return { targets, prompt, destination };
}

export function hashReceipt(...parts: unknown[]): string {
  return sha256Hex(JSON.stringify(parts)).slice(0, 20);
}

export function splitDestination(text: string): {
  prompt: string;
  destination?: string;
} {
  const m = DEST_SUFFIX_RE.exec(text);
  if (!m) {
    return { prompt: text.trim() };
  }
  return {
    prompt: text.slice(0, m.index).trim(),
    destination: m[1].trim(),
  };
}

export interface DraftZoneInfo {
  separatorLine: number; // line index of `---` right before `## @me`, or heading line if none
  headingLine: number; // line index of `## @me`
  gateLine: number; // line index of `- [ ] 发送给 @...` or `- [x] 发送给 @...`
  checked: boolean;
  targets: string[];
  destination?: string;
  draftText: string;
}

/**
 * Locates the bottom draft zone (`---` + `## @me` + `- [ ]/- [x] 发送给 @handle`) in a Thread or Room file.
 */
export function findDraftZone(markdown: string): DraftZoneInfo | null {
  const lines = markdown.split(/\r?\n/);
  const fmEnd = getFrontmatterEndLine(lines);

  let inFence: string | null = null;
  let lastDraftHeading = -1;

  for (let i = fmEnd; i < lines.length; i++) {
    const s = lines[i].trim();
    if (inFence) {
      if (s.startsWith(inFence) && !s.slice(inFence.length).trim()) {
        inFence = null;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(s);
    if (fenceMatch) {
      inFence = fenceMatch[1];
      continue;
    }
    if (DRAFT_HEADING_RE.test(s)) {
      lastDraftHeading = i;
    }
  }

  if (lastDraftHeading === -1) return null;

  // Locate optional `---` separator immediately preceding `## @me`
  let separatorLine = lastDraftHeading;
  for (let k = lastDraftHeading - 1; k >= fmEnd; k--) {
    if (lines[k].trim() === "") continue;
    if (/^-{3,}$/.test(lines[k].trim())) {
      separatorLine = k;
    }
    break;
  }

  // Scan after heading for the checkbox gate line (ignoring code fences)
  let fence: string | null = null;
  for (let i = lastDraftHeading + 1; i < lines.length; i++) {
    const line = lines[i];
    const s = line.trim();
    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) fence = null;
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(s);
    if (fm) {
      fence = fm[1];
      continue;
    }
    if (PROCESSED_MARKER_RE.test(line)) continue;

    const checkedMatch = CHECKED_DRAFT_GATE_RE.exec(line);
    if (checkedMatch) {
      const rawTargets = checkedMatch[1] ?? checkedMatch[2] ?? "";
      const draftText = lines
        .slice(lastDraftHeading + 1, i)
        .join("\n")
        .trim();
      return {
        separatorLine,
        headingLine: lastDraftHeading,
        gateLine: i,
        checked: true,
        targets: extractHandles(rawTargets),
        destination: checkedMatch[3]?.trim(),
        draftText,
      };
    }

    const uncheckedMatch = UNCHECKED_DRAFT_GATE_RE.exec(line);
    if (uncheckedMatch) {
      const rawTargets = uncheckedMatch[1] ?? uncheckedMatch[2] ?? "";
      const draftText = lines
        .slice(lastDraftHeading + 1, i)
        .join("\n")
        .trim();
      return {
        separatorLine,
        headingLine: lastDraftHeading,
        gateLine: i,
        checked: false,
        targets: extractHandles(rawTargets),
        destination: uncheckedMatch[3]?.trim(),
        draftText,
      };
    }
  }

  return null;
}

export interface ScanOptions {
  filePath: string;
  autoTriggerHiddenComments: boolean;
  knownHandles?: Set<string>; // lowercase handles to recognize; if omitted, accept any valid @handle
}

/**
 * Parses a Markdown file and returns all actionable triggers:
 * 1. Checked bottom draft gate in agent-thread / agent-room docs
 * 2. Checked inline mentions `- [x] @handle ...` (human in-note mentions OR human-approved cross-agent relays)
 * 3. Checked relay-back shortcut `- [x] 回传给 @handle`
 * 4. Optional Obsidian hidden comments `%% @handle ... %%`
 *
 * Strictly ignores YAML frontmatter, code blocks, blockquotes, and already-processed lines.
 */
export function scanTriggers(
  markdown: string,
  options: ScanOptions
): ParsedTrigger[] {
  const { data } = splitFrontmatter(markdown);
  const isAgentDoc =
    data.type === "agent-thread" || data.type === "agent-room";
  const lines = markdown.split(/\r?\n/);
  const fmEnd = getFrontmatterEndLine(lines);
  const triggers: ParsedTrigger[] = [];

  // 1. Check bottom draft gate first (for agent-thread & agent-room)
  const draftZone = isAgentDoc ? findDraftZone(markdown) : null;

  if (draftZone && draftZone.checked && draftZone.draftText.length > 0) {
    let targets = filterKnownHandles(draftZone.targets, options.knownHandles);
    // If the user renamed this agent-thread's `handle` in frontmatter, the bottom checkbox
    // may still carry the stale old @handle. Fall back cleanly to this document's own handle!
    if (
      targets.length === 0 &&
      data.type === "agent-thread" &&
      typeof data.handle === "string" &&
      data.handle.trim() &&
      draftZone.targets.length === 1
    ) {
      targets = [normalizeHandle(data.handle)];
    }
    // In Multi-Agent Rooms with multiple gate targets, narrow delivery to explicitly
    // `@`-mentioned participants in the draft body (unless `@all` / no explicit mention),
    // saving tokens while skipped peers catch up lazily on their next turn.
    if (data.type === "agent-room" && targets.length > 1) {
      const explicit = extractExplicitRoomMentions(draftZone.draftText, targets);
      if (!explicit.isBroadcastAll && explicit.targets.length > 0) {
        targets = explicit.targets;
      }
    }
    if (targets.length > 0) {
      // Scope draft-gate receiptKey to the current turn slot (next_turn_seq + last preceding
      // turn heading/meta line) so repeating short messages like "我试试" / "好的" / "OK" / "?"
      // in a later turn or consecutive mid-turn steer never collides with an old receipt,
      // while repeated scans of the exact same un-committed draft stay 100% idempotent.
      let lastPrecedingTurnMarker = "";
      for (let ln = draftZone.separatorLine - 1; ln > fmEnd; ln--) {
        const s = lines[ln].trim();
        if (TURN_META_RE.test(s) || /^###\s+T\d{3,}\b/.test(s)) {
          lastPrecedingTurnMarker = s;
          break;
        }
      }
      const turnEpoch = `${data.next_turn_seq ?? ""}|${lastPrecedingTurnMarker}`;
      const key = hashReceipt(
        "draft-gate",
        options.filePath,
        turnEpoch,
        targets,
        draftZone.destination ?? "",
        draftZone.draftText
      );
      triggers.push({
        kind: "draft-gate",
        lineIndex: draftZone.gateLine,
        rawLine: lines[draftZone.gateLine],
        targets,
        prompt: draftZone.draftText,
        destination: draftZone.destination,
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 0,
        draftSectionStartLine: draftZone.separatorLine,
        draftHeadingLine: draftZone.headingLine,
        receiptKey: key,
      });
    }
  }

  // 2. Scan the document body line-by-line for inline checkboxes & hidden comments
  let fence: string | null = null;
  let inMultilineComment = false;
  let currentHeading = "";
  let contextLines: string[] = [];
  let gap = true;
  let currentTurnSender = "@me";
  let currentTurnHop = 0;
  const occurrenceCounter = new Map<string, number>();

  for (let i = fmEnd; i < lines.length; i++) {
    // Do not scan inside the bottom draft area for inline mentions
    if (draftZone && i >= draftZone.headingLine) {
      break;
    }

    const line = lines[i];
    const s = line.trim();

    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) {
        fence = null;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(s);
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }

    // Track turn metadata comments so we know if an inline checkbox came from an Agent turn
    const turnMeta = TURN_META_RE.exec(s);
    if (turnMeta) {
      const metaBody = turnMeta[2] ?? "";
      const fromMatch = FROM_META_RE.exec(metaBody);
      currentTurnSender = fromMatch ? `@${normalizeHandle(fromMatch[1])}` : "@me";
      const hopMatch = HOP_META_RE.exec(metaBody);
      currentTurnHop = hopMatch ? Number(hopMatch[1]) : 0;
      continue;
    }

    // Skip indented code blocks and blockquotes
    if (line.startsWith("    ") || line.startsWith("\t") || s.startsWith(">")) {
      continue;
    }

    // Skip already processed lines, but STILL advance occurrenceCounter for their signature
    // so adding a brand-new identical `- [x] @A repeat` later in the same note gets occ = 1
    // instead of colliding with the historical occ = 0 receipt!
    if (PROCESSED_MARKER_RE.test(line)) {
      const strippedLine = line
        .replace(/[ \t]*%%\s*ap:(?:done|sent|running|error)=[^%\n]+%%/g, "")
        .trimEnd();
      const processedInline = CHECKED_INLINE_PREFIX_RE.exec(strippedLine);
      if (processedInline) {
        const parsedInline = parseMentionAndPrompt(
          processedInline[1],
          options.knownHandles
        );
        if (parsedInline) {
          const sig = `inline|${parsedInline.targets.join(",")}|${parsedInline.prompt}|${parsedInline.destination ?? ""}`;
          occurrenceCounter.set(sig, (occurrenceCounter.get(sig) ?? 0) + 1);
        }
      }
      if (options.autoTriggerHiddenComments && strippedLine.includes("%%")) {
        const cleanProcessed = strippedLine.replace(/`[^`]*`/g, "");
        HIDDEN_COMMENT_RE.lastIndex = 0;
        let pm: RegExpExecArray | null;
        while ((pm = HIDDEN_COMMENT_RE.exec(cleanProcessed)) !== null) {
          const parsedComment = parseMentionAndPrompt(pm[1], options.knownHandles);
          if (!parsedComment) continue;
          const sig = `hidden|${parsedComment.targets.join(",")}|${parsedComment.prompt}|${parsedComment.destination ?? ""}`;
          occurrenceCounter.set(sig, (occurrenceCounter.get(sig) ?? 0) + 1);
        }
      }
      gap = true;
      continue;
    }

    const cleanInlineCode = line.replace(/`[^`]*`/g, "");

    // Hidden Obsidian comment trigger: %% @handle question %%
    if (
      options.autoTriggerHiddenComments &&
      !inMultilineComment &&
      cleanInlineCode.includes("%%")
    ) {
      HIDDEN_COMMENT_RE.lastIndex = 0;
      let cm: RegExpExecArray | null;
      while ((cm = HIDDEN_COMMENT_RE.exec(cleanInlineCode)) !== null) {
        const parsedComment = parseMentionAndPrompt(cm[1], options.knownHandles);
        if (!parsedComment) continue;
        const { targets, prompt, destination } = parsedComment;

        const beforeText = cleanInlineCode.slice(0, cm.index).trim();
        const ctx = (beforeText || contextLines.join("\n")).slice(-900);
        const sig = `hidden|${targets.join(",")}|${prompt}|${destination ?? ""}`;
        const occ = occurrenceCounter.get(sig) ?? 0;
        occurrenceCounter.set(sig, occ + 1);

        // Skip if an embed directly follows this line already
        if (hasFollowingAgentEmbed(lines, i)) continue;

        triggers.push({
          kind: "hidden-comment",
          lineIndex: i,
          rawLine: line,
          targets,
          prompt,
          destination,
          contextSnippet: ctx,
          currentHeading,
          senderHandle: currentTurnSender,
          hop: currentTurnHop,
          receiptKey: hashReceipt("hidden", options.filePath, sig, occ),
        });
      }
    }

    const commentDelimiterCount = (cleanInlineCode.match(/%%/g) ?? []).length;
    if (commentDelimiterCount % 2 === 1) {
      inMultilineComment = !inMultilineComment;
      continue;
    }
    if (inMultilineComment || !s) {
      gap = true;
      continue;
    }

    if (s.startsWith("#")) {
      currentHeading = s.replace(/^#+\s*/, "").trim().slice(0, 140);
      contextLines = [];
      gap = true;
      continue;
    }

    // Check relay-back shortcut: "- [x] 回传给 @架构师"
    const relayBack = CHECKED_RELAY_BACK_RE.exec(line);
    if (relayBack) {
      const target = normalizeHandle(relayBack[1]);
      if (filterKnownHandles([target], options.knownHandles).length > 0) {
        const ctx = contextLines.join("\n").slice(-1500);
        const sig = `relay-back|${target}|${i}`;
        triggers.push({
          kind: "inline-checkbox",
          lineIndex: i,
          rawLine: line,
          targets: [target],
          prompt:
            "请结合上方嵌入的外部 Agent 回复，继续推进或修正你的结论。",
          contextSnippet: ctx,
          currentHeading,
          senderHandle: "@me",
          hop: currentTurnHop + 1,
          receiptKey: hashReceipt("relay-back", options.filePath, sig, ctx.slice(-200)),
          relayBackToHandle: target,
        });
        continue;
      }
    }

    // Check inline checked mention: "- [x] @handle question"
    const inlineMatch = CHECKED_INLINE_PREFIX_RE.exec(line);
    if (inlineMatch) {
      const parsedInline = parseMentionAndPrompt(
        inlineMatch[1],
        options.knownHandles
      );
      if (parsedInline) {
        const { targets, prompt, destination } = parsedInline;
        const sig = `inline|${targets.join(",")}|${prompt}|${destination ?? ""}`;
        const occ = occurrenceCounter.get(sig) ?? 0;
        occurrenceCounter.set(sig, occ + 1);
        const ctx = contextLines.join("\n").slice(-1200);
        triggers.push({
          kind: "inline-checkbox",
          lineIndex: i,
          rawLine: line,
          targets,
          prompt,
          destination,
          contextSnippet: ctx,
          currentHeading,
          senderHandle: currentTurnSender,
          hop: currentTurnSender !== "@me" ? currentTurnHop + 1 : 0,
          receiptKey: hashReceipt("inline", options.filePath, sig, occ),
        });
        continue;
      }
    }

    // Accumulate surrounding paragraph context for nearby mentions
    if (!s.startsWith("![[") && !s.startsWith("<!--")) {
      contextLines = gap
        ? [s.slice(-700)]
        : [...contextLines.slice(-12), s.slice(-700)];
      gap = false;
    } else if (s.startsWith("![[")) {
      // Keep embed reference as context for relay-back checkboxes
      contextLines = [...contextLines.slice(-12), s];
    }
  }

  return triggers;
}

/**
 * Finds unchecked `- [ ] @target ...` relay lines emitted inside an Agent's reply text.
 * Used for both human-gated "waiting" inbox alerts and auto-bounded relay.
 */
export function extractPendingRelayRequests(
  replyText: string,
  knownHandles?: Set<string>,
  roomMentions = false
): Array<{ targets: string[]; prompt: string; destination?: string; rawLine: string; offset: number }> {
  const lines = replyText.split(/\r?\n/);
  let fence: string | null = null;
  const results: Array<{
    targets: string[];
    prompt: string;
    destination?: string;
    rawLine: string;
    offset: number;
  }> = [];

  for (const [offset, line] of lines.entries()) {
    const s = line.trim();
    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) fence = null;
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(s);
    if (fm) {
      fence = fm[1];
      continue;
    }
    if (s.startsWith(">") || line.startsWith("    ") || line.startsWith("\t")) {
      continue;
    }
    if (PROCESSED_MARKER_RE.test(line)) continue;
    const mention = UNCHECKED_INLINE_MENTION_RE.exec(line)?.[1] ??
      (roomMentions && s.startsWith("@") ? s : undefined);
    if (!mention) continue;
    // A Room direct address can use a comma, e.g. "@Reviewer，请复核".
    const request = roomMentions && s.startsWith("@")
      ? mention.replace(/^(@[^,，]+)[,，]/, "$1:") : mention;
    const parsed = parseMentionAndPrompt(request, knownHandles);
    if (!parsed) continue;
    results.push({
      targets: parsed.targets,
      prompt: parsed.prompt,
      destination: parsed.destination,
      rawLine: line,
      offset,
    });
  }
  return results;
}

/**
 * Extracts all [[wikilinks]] and ![[embeds]] from a prompt text (ignoring fenced/inline code).
 */
export function extractWikilinks(text: string): WikilinkRef[] {
  const lines = text.split(/\r?\n/);
  let fence: string | null = null;
  const refs: WikilinkRef[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    const s = line.trim();
    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) fence = null;
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(s);
    if (fm) {
      fence = fm[1];
      continue;
    }
    const cleaned = line.replace(/`[^`]*`/g, "");
    WIKILINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKILINK_RE.exec(cleaned)) !== null) {
      const isEmbed = m[1] === "!";
      const body = m[2].trim();
      if (!body) continue;
      const [targetPart, alias] = body.split("|");
      const [rawPath, heading] = targetPart.split("#");
      const path = rawPath.trim();
      if (!path) continue;
      const key = `${path}#${heading ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({
        raw: m[0],
        path,
        heading: heading?.trim() || undefined,
        alias: alias?.trim() || undefined,
        isEmbed,
      });
    }
  }
  return refs;
}

/**
 * Extracts a single Markdown heading section (from that heading until the next heading of equal or higher level).
 */
export function extractHeadingSection(
  markdown: string,
  headingTitle: string
): string | null {
  const lines = markdown.split(/\r?\n/);
  const wanted = headingTitle.trim().toLowerCase();
  const agentTurn = /^t\d{3,}\b/.test(wanted) &&
    /^agent-(?:thread|room)$/.test(String(splitFrontmatter(markdown).data.type));
  let start = -1;
  let startLevel = 0;
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (fence) {
      if (s.startsWith(fence) && !s.slice(fence.length).trim()) fence = null;
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(s);
    if (fm) {
      fence = fm[1];
      continue;
    }
    const hm = /^(#{1,6})\s+(.+?)\s*$/.exec(s);
    if (!hm) continue;
    const level = hm[1].length;
    const title = hm[2].trim().toLowerCase();
    if (start === -1) {
      const shortTurn = agentTurn && /^t\d{3,}$/.test(wanted) &&
        title.startsWith(wanted + " · @") && !title.startsWith(wanted + " · @me ·");
      if (title === wanted || shortTurn) {
        start = i;
        startLevel = level;
      }
    } else if (agentTurn
      ? DRAFT_HEADING_RE.test(s) || /^###\s+T\d{3,}\b/.test(s)
      : level <= startLevel) {
      return lines.slice(start, i).join("\n").trim();
    }
  }

  if (start === -1) return null;
  return lines.slice(start).join("\n").trim();
}

function filterKnownHandles(
  handles: string[],
  knownHandles?: Set<string>
): string[] {
  if (!knownHandles) return handles;
  return handles.filter((h) => knownHandles.has(h.toLowerCase()));
}

function hasFollowingAgentEmbed(lines: string[], lineIndex: number): boolean {
  for (let j = lineIndex + 1; j < Math.min(lines.length, lineIndex + 4); j++) {
    const t = lines[j].trim();
    if (!t) continue;
    return /^!\[\[.*#T\d{3,}/.test(t);
  }
  return false;
}

export function getFrontmatterEndLine(lines: string[]): number {
  if (lines.length === 0 || lines[0].trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      return i + 1;
    }
  }
  return 0;
}

import {
  AgentDocFrontmatter,
  AgyAppSource,
  ExternalTurn,
  ProviderId,
  SteerRecord,
  SyncMode,
  ThreadStatus,
} from "../types";
import {
  serializeFrontmatter,
  splitFrontmatter,
  updateFrontmatter,
} from "./frontmatter";
import { findDraftZone } from "./markdown";
import {
  extractEnvelopeMessageId,
  isRoomEnvelope,
  isSilentRoomReply,
  stripEnvelopePrefix,
} from "./envelope";
import { t } from "../i18n";

export function formatTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTurnCode(seq: number): string {
  return `T${String(seq).padStart(3, "0")}`;
}

export function sanitizeHeadingSegment(text: string): string {
  return text.replace(/[#|[\]^]/g, "").trim();
}

export function buildTurnHeading(
  seq: number,
  speaker: string,
  timestamp: string
): string {
  const cleanSpeaker = sanitizeHeadingSegment(speaker);
  return `${formatTurnCode(seq)} · ${cleanSpeaker} · ${timestamp}`;
}

export function stripMdExtension(vaultPath: string): string {
  return vaultPath.endsWith(".md") ? vaultPath.slice(0, -3) : vaultPath;
}

export function buildSectionEmbed(
  targetFilePath: string,
  heading: string
): string {
  return `![[${stripMdExtension(targetFilePath)}#${heading}]]`;
}

export function buildWikilink(targetFilePath: string, label?: string): string {
  const clean = stripMdExtension(targetFilePath);
  return label ? `[[${clean}|${label}]]` : `[[${clean}]]`;
}

export interface NewThreadTemplateOptions {
  handle: string;
  provider: ProviderId;
  threadId?: string;
  host?: string;
  hostId?: string;
  origin?: "obsidian" | "external";
  appSource?: AgyAppSource;
  description?: string;
  artifactsDir?: string;
  aliases?: string[];
  syncMode?: SyncMode;
  initialHistory?: ExternalTurn[];
  lastSyncedTurn?: string;
  timestamp?: string;
}

/**
 * Creates a clean, human-readable Append-Only Thread Markdown file
 * with slim frontmatter (omitting default/empty internal fields to keep YAML tidy).
 */
export function renderNewThreadDocument(opts: NewThreadTemplateOptions): string {
  const ts = opts.timestamp ?? formatTimestamp();
  const turns = opts.initialHistory ?? [];
  let seq = 1;
  const historyBlocks: string[] = [];

  for (const turn of turns) {
    const speaker = turn.role === "user" ? "@me" : `@${opts.handle}`;
    const turnTs = turn.timestamp ?? ts;
    const heading = buildTurnHeading(seq, speaker, turnTs);
    const meta = `%% ap:turn=${turn.id} | from=${speaker}${
      turn.role === "assistant" ? ` | provider=${opts.provider}` : ""
    } %%`;
    historyBlocks.push(`### ${heading}\n${meta}\n\n${turn.text.trim()}`);
    if (turn.role === "assistant") seq += 1;
  }

  const fm: AgentDocFrontmatter = {
    type: "agent-thread",
    handle: opts.handle,
    provider: opts.provider,
    status: "idle",
    description: opts.description?.trim() ? opts.description.trim() : undefined,
    artifacts_dir: opts.artifactsDir?.trim()
      ? opts.artifactsDir.trim().replace(/^\/+|\/+$/g, "")
      : undefined,
    aliases: opts.aliases && opts.aliases.length > 0 ? opts.aliases : undefined,
    host: opts.host || undefined,
    host_id: opts.hostId || undefined,
    thread_id: opts.threadId || undefined,
    app_source:
      opts.provider === "agy" && opts.appSource === "desktop-app"
        ? "desktop-app"
        : undefined,
    sync_mode:
      opts.syncMode && opts.syncMode !== "append_from_now"
        ? opts.syncMode
        : undefined,
    last_synced_turn: opts.lastSyncedTurn || undefined,
    next_turn_seq: seq,
    updated: ts,
  };

  const parts = [serializeFrontmatter(fm)];
  if (historyBlocks.length > 0) {
    parts.push(historyBlocks.join("\n\n"));
  }
  parts.push(renderDraftZone(opts.handle));
  return parts.join("\n\n") + "\n";
}

export function renderNewRoomDocument(opts: {
  title: string;
  participants: string[];
  timestamp?: string;
}): string {
  const ts = opts.timestamp ?? formatTimestamp();
  const fm: AgentDocFrontmatter = {
    type: "agent-room",
    participants: opts.participants,
    status: "idle",
    next_turn_seq: 1,
    updated: ts,
  };
  const sendTargets = opts.participants.map((p) => `@${p}`).join(" ");
  return (
    serializeFrontmatter(fm) +
    `\n\n# ${opts.title}\n\n` +
    renderDraftZoneRaw(sendTargets || "@codex") +
    "\n"
  );
}

export function renderDraftZone(defaultHandle: string): string {
  return renderDraftZoneRaw(`@${defaultHandle}`);
}

export function renderDraftZoneRaw(targetExpression: string): string {
  return `---\n\n## @me\n\n\n\n- [ ] 发送给 ${targetExpression}`;
}

export interface CommitUserTurnOptions {
  markdown: string;
  userPrompt: string;
  senderHandle: string;
  nextDefaultTarget: string;
  receiptKey?: string;
  messageId?: string;
  hop?: number;
  timestamp?: string;
}

export interface CommitUserTurnResult {
  updatedMarkdown: string;
  turnSeq: number;
}

function resolveNextTurnSeq(
  markdown: string,
  data: AgentDocFrontmatter
): number {
  return typeof data.next_turn_seq === "number" && data.next_turn_seq >= 1
    ? data.next_turn_seq
    : inferNextTurnSeq(markdown);
}

function renderUserTurnBlock(opts: {
  seq: number;
  senderHandle: string;
  timestamp: string;
  prompt: string;
  sourceLink?: string;
  steers?: SteerRecord[];
  hop?: number;
  receiptKey?: string;
  messageId?: string;
  origin?: "room" | "external";
}): string {
  const userHeading = buildTurnHeading(opts.seq, opts.senderHandle, opts.timestamp);
  const userMetaParts = [`ap:turn=u_${String(opts.seq).padStart(3, "0")}`];
  userMetaParts.push(`from=${opts.senderHandle}`);
  if (opts.origin) userMetaParts.push(`origin=${opts.origin}`);
  if (opts.hop && opts.hop > 0) userMetaParts.push(`hop=${opts.hop}`);
  if (opts.receiptKey) userMetaParts.push(`done=${opts.receiptKey}`);
  if (opts.messageId) userMetaParts.push(`mid=${opts.messageId}`);
  const userMeta = `%% ${userMetaParts.join(" | ")} %%`;

  const sourceBanner = opts.sourceLink ? `> 来源：${opts.sourceLink}\n\n` : "";
  const steerBlock = buildSteersCallout(opts.steers ?? []);

  return [
    `### ${userHeading}`,
    userMeta,
    "",
    `${sourceBanner}${opts.prompt.trim()}`,
    ...(steerBlock ? ["", steerBlock] : []),
  ].join("\n");
}

function renderAssistantTurnBlock(opts: {
  seq: number;
  replyHandle: string;
  provider: ProviderId;
  replyText: string;
  durationMs: number;
  timestamp: string;
  hydratedLinks?: string[];
  toolsUsed?: string[];
  hop?: number;
  turnId?: string;
  syncCursor?: string;
  messageId?: string;
  replyToMessageId?: string;
  origin?: "room" | "external";
}): { block: string; assistantHeading: string } {
  const assistantHeading = buildTurnHeading(
    opts.seq,
    `@${opts.replyHandle}`,
    opts.timestamp
  );
  const metaTurnId =
    opts.syncCursor || opts.turnId || `a_${String(opts.seq).padStart(3, "0")}`;
  const assistantMetaParts = [
    `ap:turn=${metaTurnId}`,
    `provider=${opts.provider}`,
    `from=@${opts.replyHandle}`,
  ];
  if (opts.origin) assistantMetaParts.push(`origin=${opts.origin}`);
  if (opts.hop && opts.hop > 0) assistantMetaParts.push(`hop=${opts.hop}`);
  if (opts.messageId) assistantMetaParts.push(`mid=${opts.messageId}`);
  if (opts.replyToMessageId) assistantMetaParts.push(`reply_to=${opts.replyToMessageId}`);
  const assistantMeta = `%% ${assistantMetaParts.join(" | ")} %%`;

  const traceCallout = buildTraceCallout(
    opts.durationMs,
    opts.hydratedLinks ?? [],
    opts.toolsUsed ?? []
  );

  const block = [
    `### ${assistantHeading}`,
    assistantMeta,
    "",
    ...(traceCallout ? [traceCallout, ""] : []),
    opts.replyText.trim(),
  ].join("\n");

  return { block, assistantHeading };
}

function buildThreadFrontmatterPatch(opts: {
  existingData: AgentDocFrontmatter;
  timestamp: string;
  provider: ProviderId;
  nextTurnSeq?: number;
  newStatus?: ThreadStatus;
  newThreadId?: string;
  forkedFrom?: string;
  syncCursor?: string;
  envelopeHash?: string;
  host?: string;
  hostId?: string;
}): Partial<AgentDocFrontmatter> {
  const fmPatch: Partial<AgentDocFrontmatter> = {
    updated: opts.timestamp,
    status: opts.newStatus ?? "idle",
  };
  if (opts.nextTurnSeq !== undefined) {
    fmPatch.next_turn_seq = opts.nextTurnSeq;
  }
  if (opts.newThreadId && !opts.existingData.thread_id) {
    fmPatch.thread_id = opts.newThreadId;
  } else if (opts.newThreadId && opts.forkedFrom) {
    fmPatch.thread_id = opts.newThreadId;
    if (opts.provider === "agy") {
      fmPatch.app_source = "cli";
    }
    fmPatch.forked_from = opts.forkedFrom;
  }
  // Only advance `last_synced_turn` when given a verified incremental syncCursor
  if (opts.syncCursor) {
    fmPatch.last_synced_turn = opts.syncCursor;
  }
  if (opts.envelopeHash && opts.existingData.envelope_hash !== opts.envelopeHash) {
    fmPatch.envelope_hash = opts.envelopeHash;
  }
  if (opts.host && !opts.existingData.host) {
    fmPatch.host = opts.host;
  }
  if (opts.hostId && !opts.existingData.host_id) {
    fmPatch.host_id = opts.hostId;
  }
  return fmPatch;
}

/**
 * Immediately commits a sent user turn (`### Txxx · @me`) and replaces the bottom
 * draft zone with a fresh blank `---` + `## @me` + `- [ ] 发送给 @target` so the user
 * can immediately compose a mid-turn Steering message (with full Markdown / images / wikilinks).
 */
export function commitUserTurnAndResetDraft(
  opts: CommitUserTurnOptions
): CommitUserTurnResult {
  const ts = opts.timestamp ?? formatTimestamp();
  const split = splitFrontmatter(opts.markdown);
  const seq = resolveNextTurnSeq(opts.markdown, split.data);

  const userBlock = renderUserTurnBlock({
    seq,
    senderHandle: opts.senderHandle,
    timestamp: ts,
    prompt: opts.userPrompt,
    hop: opts.hop,
    receiptKey: opts.receiptKey,
    messageId: opts.messageId,
  });

  let nextDoc = insertBeforeDraftZone(opts.markdown, userBlock, {
    replaceDraftZone: true,
    nextDefaultTarget: opts.nextDefaultTarget,
  });

  nextDoc = updateFrontmatter(nextDoc, {
    next_turn_seq: seq + 1,
    status: "running",
    updated: ts,
  });

  return {
    updatedMarkdown: nextDoc,
    turnSeq: seq,
  };
}

export interface CommitSteerTurnOptions {
  markdown: string;
  /** A steer submitted in a different file gets a local turn number. */
  turnSeq?: number;
  steerIndex: number;
  steerText: string;
  senderHandle: string;
  mode: "native" | "cancel-and-resend";
  nextDefaultTarget: string;
  replaceDraftZone?: boolean;
  receiptKey?: string;
  timestamp?: string;
}

/**
 * Commits a mid-turn Steering message right before the bottom `---` + `## @me` draft zone.
 * Only resets the bottom draft zone when `replaceDraftZone` is true (default), preserving
 * any newer draft the user started typing while the steer call was in flight.
 */
export function commitSteerTurnAndResetDraft(
  opts: CommitSteerTurnOptions
): string {
  const ts = opts.timestamp ?? formatTimestamp();
  const modeLabel = opts.mode === "native" ? "原生纠偏" : "中途转向";
  const seq = opts.turnSeq ?? resolveNextTurnSeq(opts.markdown, splitFrontmatter(opts.markdown).data);
  const heading = `${buildTurnHeading(seq, opts.senderHandle, ts)} · ${modeLabel}`;
  const metaParts = [
    `ap:turn=steer_${String(seq).padStart(3, "0")}_${opts.steerIndex}`,
    `from=${opts.senderHandle}`,
    `mode=${opts.mode}`,
  ];
  if (opts.receiptKey) metaParts.push(`done=${opts.receiptKey}`);
  const meta = `%% ${metaParts.join(" | ")} %%`;

  const block = [`### ${heading}`, meta, "", opts.steerText.trim()].join("\n");

  const nextDoc = insertBeforeDraftZone(opts.markdown, block, {
    replaceDraftZone: opts.replaceDraftZone ?? true,
    nextDefaultTarget: opts.nextDefaultTarget,
  });

  return updateFrontmatter(nextDoc, {
    updated: ts,
    ...(opts.turnSeq === undefined ? { next_turn_seq: seq + 1 } : {}),
  });
}

export interface AppendAssistantTurnOptions {
  markdown: string;
  turnSeq: number;
  replyHandle: string;
  provider: ProviderId;
  replyText: string;
  durationMs: number;
  hydratedLinks?: string[];
  toolsUsed?: string[];
  hop?: number;
  turnId?: string;
  syncCursor?: string;
  messageId?: string;
  replyToMessageId?: string;
  envelopeHash?: string;
  newThreadId?: string;
  forkedFrom?: string;
  host?: string;
  hostId?: string;
  newStatus?: ThreadStatus;
  nextDefaultTarget?: string;
  timestamp?: string;
}

/**
 * Appends an Agent reply strictly BEFORE the bottom `---` + `## @me` draft zone
 * without overwriting anything the user is currently composing at the bottom.
 */
export function appendAssistantTurn(
  opts: AppendAssistantTurnOptions
): { updatedMarkdown: string; assistantHeading: string } {
  const ts = opts.timestamp ?? formatTimestamp();
  const split = splitFrontmatter(opts.markdown);
  const { block: replyBlock, assistantHeading } = renderAssistantTurnBlock({
    seq: opts.turnSeq,
    replyHandle: opts.replyHandle,
    provider: opts.provider,
    replyText: opts.replyText,
    durationMs: opts.durationMs,
    timestamp: ts,
    hydratedLinks: opts.hydratedLinks,
    toolsUsed: opts.toolsUsed,
    hop: opts.hop,
    turnId: opts.turnId,
    syncCursor: opts.syncCursor,
    messageId: opts.messageId,
    replyToMessageId: opts.replyToMessageId,
  });

  let nextDoc = insertBeforeDraftZone(opts.markdown, replyBlock, {
    replaceDraftZone: false,
    nextDefaultTarget:
      opts.nextDefaultTarget ??
      (split.data.handle ? `@${split.data.handle}` : `@${opts.replyHandle}`),
  });

  const fmPatch = buildThreadFrontmatterPatch({
    existingData: split.data,
    timestamp: ts,
    provider: opts.provider,
    newStatus: opts.newStatus,
    newThreadId: opts.newThreadId,
    forkedFrom: opts.forkedFrom,
    syncCursor: opts.syncCursor,
    envelopeHash: opts.envelopeHash,
    host: opts.host,
    hostId: opts.hostId,
  });

  nextDoc = updateFrontmatter(nextDoc, fmPatch);
  return {
    updatedMarkdown: nextDoc,
    assistantHeading,
  };
}

/**
 * Inserts a warning callout right before the bottom draft zone when a run whose
 * user turn was already committed fails or is cancelled.
 */
export function appendErrorBeforeDraftZone(
  markdown: string,
  errorMessage: string,
  nextDefaultTarget: string
): string {
  const callout = `> [!warning] Agent 执行失败\n> ${errorMessage.replace(/\n/g, "\n> ")}`;
  return insertBeforeDraftZone(markdown, callout, {
    replaceDraftZone: false,
    nextDefaultTarget,
  });
}

export interface AppendTurnPairOptions {
  markdown: string;
  userPrompt: string;
  senderHandle: string; // "@me" or "@AgentA"
  sourceLink?: string;
  replyHandle: string; // without '@'
  provider: ProviderId;
  replyText: string;
  durationMs: number;
  hydratedLinks?: string[];
  toolsUsed?: string[];
  steers?: SteerRecord[];
  hop?: number;
  receiptKey?: string;
  turnId?: string;
  syncCursor?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  replyToMessageId?: string;
  origin?: "room" | "external";
  envelopeHash?: string;
  newThreadId?: string;
  forkedFrom?: string;
  host?: string;
  hostId?: string;
  newStatus?: ThreadStatus;
  replaceDraftZone?: boolean;
  nextDefaultTarget?: string; // e.g. "@认知导师"
  timestamp?: string;
}

export interface AppendTurnPairResult {
  updatedMarkdown: string;
  assistantHeading: string;
  turnSeq: number;
}

/**
 * Strictly Append-Only commit for a completed user/sender -> agent turn pair.
 * Never rewrites earlier history (preserves user highlights, edits, and inline notes).
 */
export function appendTurnPair(
  opts: AppendTurnPairOptions
): AppendTurnPairResult {
  const ts = opts.timestamp ?? formatTimestamp();
  const split = splitFrontmatter(opts.markdown);
  const seq = resolveNextTurnSeq(opts.markdown, split.data);

  const userBlock = renderUserTurnBlock({
    seq,
    senderHandle: opts.senderHandle,
    timestamp: ts,
    prompt: opts.userPrompt,
    sourceLink: opts.sourceLink,
    steers: opts.steers,
    hop: opts.hop,
    receiptKey: opts.receiptKey,
    messageId: opts.userMessageId,
    origin: opts.origin,
  });

  const { block: assistantBlock, assistantHeading } = renderAssistantTurnBlock({
    seq,
    replyHandle: opts.replyHandle,
    provider: opts.provider,
    replyText: opts.replyText,
    durationMs: opts.durationMs,
    timestamp: ts,
    hydratedLinks: opts.hydratedLinks,
    toolsUsed: opts.toolsUsed,
    hop: opts.hop,
    turnId: opts.turnId,
    syncCursor: opts.syncCursor,
    messageId: opts.assistantMessageId,
    replyToMessageId: opts.replyToMessageId ?? opts.userMessageId,
    origin: opts.origin,
  });

  const turnBlock = `${userBlock}\n\n${assistantBlock}`;

  let nextDoc = insertBeforeDraftZone(opts.markdown, turnBlock, {
    replaceDraftZone: Boolean(opts.replaceDraftZone),
    nextDefaultTarget:
      opts.nextDefaultTarget ??
      (split.data.handle ? `@${split.data.handle}` : `@${opts.replyHandle}`),
  });

  const fmPatch = buildThreadFrontmatterPatch({
    existingData: split.data,
    timestamp: ts,
    provider: opts.provider,
    nextTurnSeq: seq + 1,
    newStatus: opts.newStatus,
    newThreadId: opts.newThreadId,
    forkedFrom: opts.forkedFrom,
    syncCursor: opts.syncCursor,
    envelopeHash: opts.envelopeHash,
    host: opts.host,
    hostId: opts.hostId,
  });

  nextDoc = updateFrontmatter(nextDoc, fmPatch);
  return {
    updatedMarkdown: nextDoc,
    assistantHeading,
    turnSeq: seq,
  };
}

const MONOTONIC_CURSOR_RE =
  /^(agy_step_|codex_line_|codex_off_|claude_line_|wb_line_)(\d+)$/i;

/**
 * Prevents out-of-order async completions from rolling back a newer `last_synced_turn`
 * cursor (e.g. `agy_step_100` -> `agy_step_90` or `codex_line_100` -> `codex_line_90`).
 * Returns `undefined` when `incoming` should NOT overwrite `existing`.
 */
export function pickNewerSyncCursor(
  existing: string | undefined,
  incoming: string | undefined
): string | undefined {
  const inc = incoming?.trim();
  if (!inc) return undefined;
  const cur = existing?.trim();
  if (!cur) return inc;
  if (cur === inc) return undefined;

  const curMatch = MONOTONIC_CURSOR_RE.exec(cur);
  const incMatch = MONOTONIC_CURSOR_RE.exec(inc);
  if (
    curMatch &&
    incMatch &&
    curMatch[1].toLowerCase() === incMatch[1].toLowerCase()
  ) {
    return Number(incMatch[2]) > Number(curMatch[2]) ? inc : undefined;
  }
  return inc;
}

const CANONICAL_EXTERNAL_TURN_ID_RE =
  /^(?:agy_step_|codex_line_|codex_off_|claude_|wb_|opencode_)/i;

/**
 * Extracts the bodies of the most recent Obsidian-originated local turns
 * that lack a canonical external sync ID (e.g. `u_005`, `steer_005_1`, `a_005`,
 * or provider turn UUIDs like Codex `turn_*`), so `appendExternalTurns()` can
 * suppress a genuine local echo without ever dropping an independent external turn
 * that happens to repeat short text like "OK".
 */
function extractRecentLocalEchoCandidates(
  markdown: string
): Array<{ role: "user" | "assistant"; text: string; fromRoom: boolean }> {
  const draft = findDraftZone(markdown);
  const historyPart = draft
    ? markdown.split(/\r?\n/).slice(0, draft.separatorLine).join("\n")
    : markdown;

  const headingRe = /^###\s+T\d{3,}\b[^\n]*$/gm;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(historyPart)) !== null) {
    starts.push(m.index);
  }
  if (starts.length === 0) return [];

  const recentStarts = starts.slice(-8);
  const candidates: Array<{
    role: "user" | "assistant";
    text: string;
    fromRoom: boolean;
  }> = [];

  for (let i = 0; i < recentStarts.length; i++) {
    const start = recentStarts[i];
    const end =
      i + 1 < recentStarts.length ? recentStarts[i + 1] : historyPart.length;
    const chunk = historyPart.slice(start, end).trim();
    const lines = chunk.split(/\r?\n/);
    const metaLine = lines[1] ?? "";
    const metaMatch = /^%%\s*ap:turn=([^\s|]+)/.exec(metaLine.trim());
    if (!metaMatch) continue;
    const id = metaMatch[1];
    const isExternalOrigin = /\borigin=external\b/.test(metaLine);
    const isRoomOrigin = /\borigin=room\b/.test(metaLine);
    const isLocalUser = /^(?:u_\d+|steer_\d+_\d+)$/.test(id);
    // Only include assistant turns whose `ap:turn=` is NOT already a canonical external sync ID
    // (turns with canonical IDs like `agy_step_2587` are already deduplicated by exact ID check!).
    const isLocalAssistant =
      !isLocalUser &&
      !isExternalOrigin &&
      !CANONICAL_EXTERNAL_TURN_ID_RE.test(id) &&
      (/\bprovider=/.test(metaLine) || /^a_\d+$/.test(id));
    if (!isLocalUser && !isLocalAssistant) continue;

    // Strip optional collapsible trace callout or Room source-link quote lines right below meta
    const bodyLines = lines.slice(2);
    let bodyStart = 0;
    while (bodyStart < bodyLines.length && bodyLines[bodyStart].trim() === "") {
      bodyStart++;
    }
    if (
      isLocalUser &&
      bodyStart < bodyLines.length &&
      /^>\s*来源：/.test(bodyLines[bodyStart])
    ) {
      while (bodyStart < bodyLines.length && bodyLines[bodyStart].startsWith(">")) {
        bodyStart++;
      }
      while (bodyStart < bodyLines.length && bodyLines[bodyStart].trim() === "") {
        bodyStart++;
      }
    }
    if (
      isLocalAssistant &&
      bodyStart < bodyLines.length &&
      bodyLines[bodyStart].startsWith("> [!note]-")
    ) {
      while (bodyStart < bodyLines.length && bodyLines[bodyStart].startsWith(">")) {
        bodyStart++;
      }
    }
    const bodyText = bodyLines.slice(bodyStart).join("\n").trim();
    if (bodyText) {
      candidates.push({
        role: isLocalUser ? "user" : "assistant",
        text: bodyText,
        fromRoom: isRoomOrigin,
      });
    }
  }
  return candidates;
}

interface TurnMetaIndex {
  turnIds: Set<string>;
  mids: Set<string>;
  /**
   * `reply_to=` IDs belonging to local/mirrored Obsidian replies (NOT `origin=external`).
   * Because one external user request can produce multiple external assistant messages
   * (e.g. Codex `commentary` + `final_answer`), `reply_to` is a relationship rather than
   * a unique external turn ID — only local/mirrored replies use `localReplyTos` to suppress
   * echo duplicates, while external assistant messages deduplicate by exact `ap:turn=<id>`.
   */
  localReplyTos: Set<string>;
}

/**
 * Single-pass exact parser for protocol turn metadata lines (`%% ap:turn=... %%`),
 * skipping fenced code blocks so prose/code mentions can never spoof IDs and
 * preventing substring collisions (e.g. `codex_line_1020` vs `codex_line_102`).
 */
function parseTurnMetaIndex(markdown: string): TurnMetaIndex {
  const turnIds = new Set<string>();
  const mids = new Set<string>();
  const localReplyTos = new Set<string>();

  const lines = markdown.split(/\r?\n/);
  let fence: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && !trimmed.slice(fence.length).trim()) {
        fence = null;
      }
      continue;
    }
    const fm = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fm) {
      fence = fm[1];
      continue;
    }
    const mm = /^%%\s*ap:turn=([^\s|%]+)(.*?)%%\s*$/.exec(trimmed);
    if (!mm) continue;
    const tid = mm[1].trim();
    if (tid) turnIds.add(tid);
    const rest = mm[2];
    if (rest) {
      let isExternal = false;
      let replyToVal: string | undefined;
      for (const seg of rest.split("|")) {
        const part = seg.trim();
        if (part === "origin=external") {
          isExternal = true;
        } else if (part.startsWith("mid=")) {
          const val = part.slice(4).trim();
          if (val) mids.add(val);
        } else if (part.startsWith("reply_to=")) {
          const val = part.slice(9).trim();
          if (val) replyToVal = val;
        }
      }
      if (replyToVal && !isExternal) {
        localReplyTos.add(replyToVal);
      }
    }
  }
  return { turnIds, mids, localReplyTos };
}

/**
 * Inserts external synced turns strictly BEFORE the bottom draft zone,
 * preserving any unfinished draft the user has typed at the bottom.
 *
 * Deduplication rule (v0.9.0 4-layer identity + legacy fallback):
 * 0. Canonical logical `Message-ID` (`mid=` / `localReplyTos`) deduplicates local/mirrored Obsidian
 *    turns deterministically (including across sync page boundaries and edited mirrored replies).
 *    External-origin multi-assistant sequences (`commentary` + `final_answer`) share `reply_to`
 *    as a relationship and deduplicate individually by exact `ap:turn=<id>` so final answers are
 *    never dropped. Incoming turns with an unseen canonical ID NEVER fall back to legacy text echo.
 * 1. Exact protocol metadata `ap:turn=<id>` set lookup (immune to substring collisions like
 *    `codex_line_1020` vs `codex_line_102`).
 * 2. Legacy origin-scoped local echo suppression ONLY runs when canonical Message-ID is absent
 *    (e.g. 1-on-1 zero-boilerplate `lean` turns or pre-v0.9.0 turns).
 */
export function appendExternalTurns(
  markdown: string,
  turns: ExternalTurn[],
  handle: string,
  provider: ProviderId,
  markUnread: boolean
): { updatedMarkdown: string; appendedCount: number; lastTurnId?: string } {
  if (turns.length === 0) {
    return { updatedMarkdown: markdown, appendedCount: 0 };
  }

  const split = splitFrontmatter(markdown);
  let seq = resolveNextTurnSeq(markdown, split.data);

  const blocks: string[] = [];
  let lastTurnId = split.data.last_synced_turn;
  const metaIndex = parseTurnMetaIndex(markdown);
  const localEchoPool = extractRecentLocalEchoCandidates(markdown);
  let lastUserWasExternalNew = false;
  let lastUserMessageId: string | undefined;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const trimmed = stripEnvelopePrefix(turn.text);
    if (!trimmed) {
      lastTurnId = turn.id;
      continue;
    }

    const isRoomTurn = Boolean(turn.fromRoom || isRoomEnvelope(turn.text));
    const turnMessageId =
      turn.messageId ??
      (turn.role === "user" ? extractEnvelopeMessageId(turn.text) : undefined);
    const turnReplyToId =
      turn.role === "assistant" ? turn.replyToMessageId : undefined;

    // Suppress Room `[AP_SILENT]` opt-out pairs (both in-page and cross-page split pairs)
    // ONLY when originated from a Room (never filter normal non-Room chats outputting `NO_REPLY`).
    if (
      turn.role === "user" &&
      isRoomTurn &&
      i + 1 < turns.length &&
      turns[i + 1].role === "assistant" &&
      isSilentRoomReply(stripEnvelopePrefix(turns[i + 1].text))
    ) {
      lastTurnId = turns[i + 1].id;
      lastUserWasExternalNew = false;
      lastUserMessageId = undefined;
      i++;
      continue;
    }
    if (turn.role === "user" && isRoomTurn && turn.silentRoomPair) {
      lastTurnId = turn.id;
      lastUserWasExternalNew = false;
      lastUserMessageId = undefined;
      continue;
    }
    if (turn.role === "assistant" && isRoomTurn && isSilentRoomReply(trimmed)) {
      lastTurnId = turn.id;
      lastUserWasExternalNew = false;
      lastUserMessageId = undefined;
      continue;
    }

    // 0. Canonical logical `Message-ID` / local-mirror `reply_to` deduplication
    if (turn.role === "user" && turnMessageId) {
      if (metaIndex.mids.has(turnMessageId)) {
        const next = i + 1 < turns.length ? turns[i + 1] : undefined;
        if (
          next &&
          next.role === "assistant" &&
          (metaIndex.localReplyTos.has(turnMessageId) ||
            metaIndex.turnIds.has(next.id))
        ) {
          lastTurnId = next.id;
          lastUserWasExternalNew = false;
          lastUserMessageId = undefined;
          i++;
          continue;
        }
        lastTurnId = turn.id;
        // User turn is already recorded, but its assistant reply is not yet present — allow next reply through
        lastUserWasExternalNew = true;
        lastUserMessageId = turnMessageId;
        continue;
      }
    }
    if (turn.role === "assistant" && turnReplyToId) {
      if (metaIndex.localReplyTos.has(turnReplyToId)) {
        lastTurnId = turn.id;
        lastUserWasExternalNew = false;
        lastUserMessageId = undefined;
        continue;
      }
    }

    // 1. Exact protocol metadata `ap:turn=<id>` lookup (idempotent across rescans, zero substring collision)
    if (metaIndex.turnIds.has(turn.id)) {
      lastTurnId = turn.id;
      if (turn.role === "user") {
        lastUserWasExternalNew = false;
        lastUserMessageId = turnMessageId;
      } else {
        lastUserMessageId = undefined;
      }
      continue;
    }

    // 2. Legacy origin-scoped, pair-aware local echo suppression:
    //    - STRICTLY skipped when the incoming turn carries a canonical `Message-ID` / `replyToMessageId`
    //      that was NOT matched above (different canonical identities are guaranteed distinct messages!).
    //    - Only allowed as fallback when canonical identity is absent on the incoming turn (e.g. 1-on-1 lean
    //      mode or legacy pre-v0.9.0 external transcripts).
    if (turn.role === "user" && !turnMessageId) {
      const userEchoIdx = localEchoPool.findIndex(
        (c) =>
          c.role === "user" &&
          c.fromRoom === isRoomTurn &&
          c.text === trimmed
      );
      if (userEchoIdx !== -1) {
        const next = i + 1 < turns.length ? turns[i + 1] : undefined;
        if (next && next.role === "assistant") {
          const nextTrimmed = stripEnvelopePrefix(next.text);
          const nextMatchedById = metaIndex.turnIds.has(next.id);
          const nextEchoIdx = nextMatchedById
            ? -1
            : localEchoPool.findIndex(
                (c, idx) =>
                  idx !== userEchoIdx &&
                  c.role === "assistant" &&
                  c.fromRoom === isRoomTurn &&
                  c.text === nextTrimmed
              );
          if (nextMatchedById || nextEchoIdx !== -1) {
            if (nextEchoIdx !== -1) {
              const hi = Math.max(userEchoIdx, nextEchoIdx);
              const lo = Math.min(userEchoIdx, nextEchoIdx);
              localEchoPool.splice(hi, 1);
              localEchoPool.splice(lo, 1);
            } else {
              localEchoPool.splice(userEchoIdx, 1);
            }
            lastTurnId = next.id;
            lastUserWasExternalNew = false;
            lastUserMessageId = undefined;
            i++;
            continue;
          }
        } else {
          localEchoPool.splice(userEchoIdx, 1);
          lastTurnId = turn.id;
          lastUserWasExternalNew = false;
          lastUserMessageId = undefined;
          continue;
        }
      }
    } else if (
      turn.role === "assistant" &&
      !turnReplyToId &&
      !lastUserWasExternalNew
    ) {
      const echoIdx = localEchoPool.findIndex(
        (c) =>
          c.role === "assistant" &&
          c.fromRoom === isRoomTurn &&
          c.text === trimmed
      );
      if (echoIdx !== -1) {
        localEchoPool.splice(echoIdx, 1);
        lastTurnId = turn.id;
        lastUserMessageId = undefined;
        continue;
      }
    }

    const effectiveReplyTo =
      turn.role === "assistant" ? turnReplyToId ?? lastUserMessageId : undefined;

    if (turn.role === "user") {
      lastUserWasExternalNew = true;
      lastUserMessageId = turnMessageId;
    } else {
      lastUserWasExternalNew = false;
      // Preserve `lastUserMessageId` across consecutive external assistant messages
      // (e.g. Codex commentary + final_answer) until the next user turn arrives.
    }

    const speaker = turn.role === "user" ? "@me" : `@${handle}`;
    const ts = turn.timestamp ?? formatTimestamp();
    const heading = buildTurnHeading(seq, speaker, ts);
    const meta = `%% ap:turn=${turn.id} | from=${speaker}${
      turn.role === "assistant" ? ` | provider=${provider}` : ""
    } | origin=external${turnMessageId ? ` | mid=${turnMessageId}` : ""}${
      effectiveReplyTo ? ` | reply_to=${effectiveReplyTo}` : ""
    } %%`;
    blocks.push(`### ${heading}\n${meta}\n\n${trimmed}`);
    metaIndex.turnIds.add(turn.id);
    if (turnMessageId) metaIndex.mids.add(turnMessageId);
    lastTurnId = turn.id;
    if (turn.role === "assistant") seq += 1;
  }

  if (blocks.length === 0) {
    // Still advance last_synced_turn cursor if it moved forward so we don't rescan old turns
    const updated =
      lastTurnId && lastTurnId !== split.data.last_synced_turn
        ? updateFrontmatter(markdown, { last_synced_turn: lastTurnId })
        : markdown;
    return {
      updatedMarkdown: updated,
      appendedCount: 0,
      lastTurnId,
    };
  }

  let updated = insertBeforeDraftZone(markdown, blocks.join("\n\n"), {
    replaceDraftZone: false,
    nextDefaultTarget: `@${handle}`,
  });

  updated = updateFrontmatter(updated, {
    next_turn_seq: seq,
    last_synced_turn: lastTurnId,
    updated: formatTimestamp(),
    status: markUnread ? "unread" : split.data.status ?? "idle",
  });

  return {
    updatedMarkdown: updated,
    appendedCount: blocks.length,
    lastTurnId,
  };
}

/**
 * Inserts a new block before the bottom draft zone (`---` + `## @me`)
 * or replaces the consumed draft zone with a fresh blank one.
 */
export function insertBeforeDraftZone(
  markdown: string,
  newBlock: string,
  opts: { replaceDraftZone: boolean; nextDefaultTarget: string }
): string {
  const lines = markdown.split(/\r?\n/);
  const draft = findDraftZone(markdown);

  if (!draft) {
    return (
      markdown.trimEnd() +
      "\n\n" +
      newBlock.trim() +
      "\n\n" +
      renderDraftZoneRaw(opts.nextDefaultTarget) +
      "\n"
    );
  }

  const beforeDraft = lines.slice(0, draft.separatorLine).join("\n").trimEnd();
  if (opts.replaceDraftZone) {
    return (
      beforeDraft +
      "\n\n" +
      newBlock.trim() +
      "\n\n" +
      renderDraftZoneRaw(opts.nextDefaultTarget) +
      "\n"
    );
  }

  const existingDraft = lines.slice(draft.separatorLine).join("\n").trim();
  return beforeDraft + "\n\n" + newBlock.trim() + "\n\n" + existingDraft + "\n";
}

/**
 * Finds the nearest preceding `### Txxx · ...` turn heading above `lineIndex`
 * (ignoring fenced code blocks) so quoted selections can cite the exact turn.
 */
export function findNearestTurnHeading(
  markdown: string,
  lineIndex: number
): { heading: string; turnCode: string } | null {
  const lines = markdown.split(/\r?\n/);
  const limit = Math.min(Math.max(0, lineIndex), lines.length - 1);
  let fence: string | null = null;
  let lastFound: { heading: string; turnCode: string } | null = null;

  for (let i = 0; i <= limit; i++) {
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
    const hm = /^###\s+(T\d{3,}\b.*)$/.exec(s);
    if (hm) {
      const heading = hm[1].trim();
      const codeMatch = /^(T\d{3,})/.exec(heading);
      lastFound = {
        heading,
        turnCode: codeMatch ? codeMatch[1] : "Turn",
      };
    }
  }
  return lastFound;
}

/**
 * Formats a selected text snippet as a clean Markdown blockquote for insertion
 * into either the same thread's `## @me` draft or another Agent's thread draft.
 */
export function formatQuotedSelectionSnippet(opts: {
  selection: string;
  sourcePath?: string;
  turnHeading?: { heading: string; turnCode: string } | null;
  sameDocument: boolean;
}): string {
  const quotedLines = opts.selection
    .trim()
    .split(/\r?\n/)
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");

  if (opts.sameDocument) {
    if (opts.turnHeading) {
      return `> **引用 ${opts.turnHeading.turnCode}**：\n${quotedLines}`;
    }
    return quotedLines;
  }

  if (opts.sourcePath) {
    const cleanPath = stripMdExtension(opts.sourcePath);
    const basename = cleanPath.split("/").pop() ?? cleanPath;
    const link = opts.turnHeading
      ? `[[${cleanPath}#${opts.turnHeading.heading}|${basename} · ${opts.turnHeading.turnCode}]]`
      : buildWikilink(opts.sourcePath);
    return `来自 ${link}：\n\n${quotedLines}`;
  }

  return quotedLines;
}

/**
 * Appends a quoted selection / snippet cleanly into the bottom `## @me` draft zone
 * without firing the checkbox, leaving a clean typing line right below the quote.
 */
export function appendToDraftZone(
  markdown: string,
  snippet: string,
  defaultTarget: string
): string {
  const lines = markdown.split(/\r?\n/);
  const draft = findDraftZone(markdown);
  if (!draft) {
    return (
      markdown.trimEnd() +
      `\n\n---\n\n## @me\n\n${snippet.trim()}\n\n\n\n- [ ] 发送给 ${defaultTarget}\n`
    );
  }

  const head = lines.slice(0, draft.gateLine).join("\n").trimEnd();
  const tail = lines.slice(draft.gateLine).join("\n");
  return `${head}\n\n${snippet.trim()}\n\n\n\n${tail}`;
}

/**
 * Synchronizes a stale bottom draft-gate target `@oldHandle` to the document's current
 * frontmatter `handle` (only when the draft gate is unchecked and targets a single unknown handle).
 */
export function syncStaleDraftGateHandle(
  markdown: string,
  knownHandles: Set<string>
): string {
  const { data } = splitFrontmatter(markdown);
  if (data.type !== "agent-thread") return markdown;
  const ownHandle =
    typeof data.handle === "string" ? data.handle.trim().replace(/^@+/, "") : "";
  if (!ownHandle) return markdown;

  const draft = findDraftZone(markdown);
  if (!draft || draft.checked || draft.targets.length !== 1) return markdown;

  const currentTarget = draft.targets[0];
  if (currentTarget.toLowerCase() === ownHandle.toLowerCase()) return markdown;
  // Do not overwrite if user intentionally switched target to another valid contact
  if (knownHandles.has(currentTarget.toLowerCase())) return markdown;

  const lines = markdown.split(/\r?\n/);
  const destSuffix = draft.destination ? ` -> [[${draft.destination}]]` : "";
  lines[draft.gateLine] = `- [ ] 发送给 @${ownHandle}${destSuffix}`;
  return lines.join("\n");
}

/**
 * Replaces an Agent's renamed handle inside a Room document (`participants`
 * and the unchecked bottom `- [ ] 发送给 @...` draft gate).
 */
export function syncRoomRenamedHandle(
  markdown: string,
  oldHandle: string,
  newHandle: string
): string {
  const { data } = splitFrontmatter(markdown);
  if (data.type !== "agent-room") return markdown;
  const oldNorm = oldHandle.trim().replace(/^@+/, "");
  const newNorm = newHandle.trim().replace(/^@+/, "");
  if (!oldNorm || !newNorm || oldNorm.toLowerCase() === newNorm.toLowerCase()) {
    return markdown;
  }

  const replaceList = (
    arr: unknown
  ): { next: string[]; changed: boolean } => {
    if (!Array.isArray(arr)) return { next: [], changed: false };
    let changed = false;
    const seen = new Set<string>();
    const next: string[] = [];
    for (const raw of arr) {
      const item = String(raw).trim().replace(/^@+/, "");
      if (!item) continue;
      const mapped =
        item.toLowerCase() === oldNorm.toLowerCase() ? newNorm : item;
      if (mapped !== item) changed = true;
      const key = mapped.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        next.push(mapped);
      }
    }
    return { next, changed };
  };

  const pRes = replaceList(data.participants);

  let nextDoc = markdown;
  const fmPatch: Partial<AgentDocFrontmatter> = {};
  if (pRes.changed) fmPatch.participants = pRes.next;

  const draft = findDraftZone(nextDoc);
  let draftChanged = false;
  if (draft && !draft.checked) {
    const seen = new Set<string>();
    const nextTargets: string[] = [];
    for (const t of draft.targets) {
      const mapped =
        t.toLowerCase() === oldNorm.toLowerCase() ? newNorm : t;
      if (mapped !== t) draftChanged = true;
      const key = mapped.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        nextTargets.push(mapped);
      }
    }
    if (draftChanged && nextTargets.length > 0) {
      const lines = nextDoc.split(/\r?\n/);
      const destSuffix = draft.destination ? ` -> [[${draft.destination}]]` : "";
      lines[draft.gateLine] = `- [ ] 发送给 ${nextTargets
        .map((h) => `@${h}`)
        .join(" ")}${destSuffix}`;
      nextDoc = lines.join("\n");
    }
  }

  if (Object.keys(fmPatch).length > 0) {
    nextDoc = updateFrontmatter(nextDoc, fmPatch);
  }

  return nextDoc;
}

/**
 * Updates a Room document's `participants` and syncs the bottom unchecked `- [ ] 发送给 @...` draft gate.
 */
export function updateRoomParticipants(
  markdown: string,
  participants: string[],
  timestamp?: string
): string {
  const { data } = splitFrontmatter(markdown);
  if (data.type !== "agent-room") return markdown;

  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of participants) {
    const h = raw.trim().replace(/^@+/, "");
    if (!h) continue;
    const key = h.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(h);
    }
  }
  if (cleaned.length === 0) return markdown;

  const patch: Partial<AgentDocFrontmatter> = {
    participants: cleaned,
    updated: timestamp ?? formatTimestamp(),
  };

  let nextDoc = updateFrontmatter(markdown, patch);
  const draft = findDraftZone(nextDoc);
  if (draft && !draft.checked) {
    const lines = nextDoc.split(/\r?\n/);
    const destSuffix = draft.destination ? ` -> [[${draft.destination}]]` : "";
    lines[draft.gateLine] = `- [ ] 发送给 ${cleaned
      .map((h) => `@${h}`)
      .join(" ")}${destSuffix}`;
    nextDoc = lines.join("\n");
  }
  return nextDoc;
}

/**
 * Marks a triggered inline line as processed and inserts the section embed
 * (and optional cross-agent relay-back checkbox) directly underneath.
 */
export function markInlineLineAndEmbed(
  markdown: string,
  lineIndex: number,
  receiptKey: string,
  embedLine: string,
  relayBackToHandle?: string
): string {
  const lines = markdown.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return markdown;
  }

  const original = lines[lineIndex].replace(/\s*%%\s*ap:running=[^%]+%%/g, "");
  const stamped = original.includes(`ap:done=${receiptKey}`)
    ? original
    : `${original} %% ap:done=${receiptKey} %%`;

  const insertions = [stamped, "", embedLine];
  if (relayBackToHandle) {
    insertions.push(`- [ ] 将以上回复回传给 @${relayBackToHandle}`);
  }

  lines.splice(lineIndex, 1, ...insertions);
  return lines.join("\n");
}

/**
 * Marks a failed trigger with a warning callout.
 * For draft-gate triggers, unchecks the box cleanly so the user can retry with 1 click;
 * for inline triggers, stamps `ap:error` to prevent auto-retry loops.
 */
export function appendErrorAfterLine(
  markdown: string,
  lineIndex: number,
  receiptKey: string,
  errorMessage: string,
  isDraftGate = false
): string {
  const lines = markdown.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return markdown;
  const original = lines[lineIndex].replace(/\s*%%\s*ap:running=[^%]+%%/g, "");
  const updatedLine = isDraftGate
    ? original.replace(/\[[xX]\]/, "[ ]")
    : original.includes(`ap:error=${receiptKey}`)
      ? original
      : `${original} %% ap:error=${receiptKey} %%`;
  const callout = `\n> [!warning] Agent 执行失败\n> ${errorMessage.replace(/\n/g, "\n> ")}\n`;
  lines.splice(lineIndex, 1, updatedLine, callout);
  return lines.join("\n");
}

/**
 * Inserts an embed at the end of a target note or a specific heading section (`[[Note#Heading]]`).
 */
export function embedIntoDestination(
  markdown: string,
  embedLine: string,
  heading?: string
): string {
  if (markdown.includes(embedLine)) return markdown;
  if (!heading) {
    return `${markdown.trimEnd()}\n\n${embedLine}\n`;
  }

  const lines = markdown.split(/\r?\n/);
  const wanted = heading.trim().toLowerCase();
  let start = -1;
  let startLevel = 0;
  let insertAt = lines.length;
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
    if (start === -1) {
      if (hm[2].trim().toLowerCase() === wanted) {
        start = i;
        startLevel = hm[1].length;
      }
    } else if (hm[1].length <= startLevel) {
      insertAt = i;
      break;
    }
  }

  if (start === -1) {
    // Heading not found: append cleanly at end of file under the requested heading
    return `${markdown.trimEnd()}\n\n## ${heading}\n\n${embedLine}\n`;
  }

  const before = lines.slice(0, insertAt).join("\n").trimEnd();
  const after = lines.slice(insertAt).join("\n").trimStart();
  return after
    ? `${before}\n\n${embedLine}\n\n${after}\n`
    : `${before}\n\n${embedLine}\n`;
}

/**
 * Renders the default Agent Inbox.md template.
 */
export function renderInitialInbox(basePath: string): string {
  return [
    "---",
    "tags: [agent-post, agent-inbox]",
    "---",
    "# Agent Inbox",
    "",
    `${buildWikilink(basePath, "通讯录与会话总览")} · 勾选复选框即标记已读，并同步清除对应会话的未读状态。`,
    "",
    "## 通知",
    "",
  ].join("\n");
}

/**
 * Prepends a notification line into `Agent Inbox.md` under `## 通知` (idempotent via ^msg-<uid>).
 */
export function prependInboxNotice(
  inboxMarkdown: string,
  opts: {
    uid: string;
    title: string;
    targetPath: string;
    targetHeading?: string;
    sourcePath?: string;
    timestamp?: string;
  }
): string {
  const markerId = `^msg-${opts.uid}`;
  if (inboxMarkdown.includes(markerId)) return inboxMarkdown;

  const ts = opts.timestamp ?? formatTimestamp();
  const targetClean = stripMdExtension(opts.targetPath);
  const targetLink = opts.targetHeading
    ? `[[${targetClean}#${opts.targetHeading}|${opts.title}]]`
    : `[[${targetClean}|${opts.title}]]`;
  const sourceSuffix = opts.sourcePath
    ? ` · ${buildWikilink(opts.sourcePath, "原文")}`
    : "";
  const entry = `- [ ] ${ts} · ${targetLink}${sourceSuffix} ${markerId}`;

  const headingMarker = "## 通知";
  const idx = inboxMarkdown.indexOf(headingMarker);
  if (idx === -1) {
    return `${inboxMarkdown.trimEnd()}\n\n${headingMarker}\n${entry}\n`;
  }

  const afterHeading = idx + headingMarker.length;
  const rest = inboxMarkdown.slice(afterHeading);
  const newlinePos = rest.indexOf("\n");
  if (newlinePos === -1) {
    return `${inboxMarkdown}\n${entry}\n`;
  }
  const insertPos = afterHeading + newlinePos + 1;
  return (
    inboxMarkdown.slice(0, insertPos) + entry + "\n" + inboxMarkdown.slice(insertPos)
  );
}

export interface ParsedInboxEntry {
  checked: boolean;
  rawTarget: string;
}

/**
 * Extracts all inbox notification entries in top-to-bottom (newest-first) order.
 */
export function extractInboxEntries(inboxMarkdown: string): ParsedInboxEntry[] {
  const entries: ParsedInboxEntry[] = [];
  for (const line of inboxMarkdown.split(/\r?\n/)) {
    const box = /^\s*[-*]\s+\[([ xX])\]\s+/.exec(line);
    if (!box) continue;
    const m = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/.exec(line);
    if (!m) continue;
    const p = m[1].trim();
    entries.push({
      checked: box[1].toLowerCase() === "x",
      rawTarget: p.endsWith(".md") ? p : `${p}.md`,
    });
  }
  return entries;
}

/**
 * Resolves the latest (top-most) checked state per canonical target path.
 * Shared SSOT used by both `extractCheckedInboxTargets()` and `InboxService`.
 */
export function resolveLatestInboxCheckedTargets(
  entries: Array<{ targetPath: string; checked: boolean }>
): string[] {
  const latestByKey = new Map<string, { targetPath: string; checked: boolean }>();
  for (const entry of entries) {
    const key = entry.targetPath.toLowerCase();
    if (!latestByKey.has(key)) {
      latestByKey.set(key, entry);
    }
  }
  const out: string[] = [];
  for (const entry of latestByKey.values()) {
    if (entry.checked) out.push(entry.targetPath);
  }
  return out;
}

/**
 * Extracts target note paths whose MOST RECENT inbox item is checked off (`- [x]`).
 * Older historical `- [x]` lines below a newer unchecked `- [ ]` for the same note
 * are ignored so new replies never get auto-cleared to read.
 */
export function extractCheckedInboxTargets(inboxMarkdown: string): string[] {
  return resolveLatestInboxCheckedTargets(
    extractInboxEntries(inboxMarkdown).map((e) => ({
      targetPath: e.rawTarget,
      checked: e.checked,
    }))
  );
}

function buildSteersCallout(steers: SteerRecord[]): string {
  if (steers.length === 0) return "";
  return steers
    .map((s) => {
      const modeLabel =
        s.mode === "native" ? t("steer.modeNative") : t("steer.modeRedirect");
      const timePart = s.timestamp.split(" ")[1] ?? s.timestamp;
      const body = s.text
        .trim()
        .split(/\r?\n/)
        .map((ln) => `> ${ln}`)
        .join("\n");
      return `> [!tip] ${t("steer.calloutTitle", { time: timePart, mode: modeLabel })}\n${body}`;
    })
    .join("\n\n");
}

function buildTraceCallout(
  durationMs: number,
  hydratedLinks: string[],
  toolsUsed: string[]
): string {
  const parts: string[] = [];
  if (durationMs > 0) {
    parts.push(t("trace.duration", { sec: (durationMs / 1000).toFixed(1) }));
  }
  if (hydratedLinks.length > 0) {
    parts.push(t("trace.links", { n: hydratedLinks.length }));
  }
  if (toolsUsed.length > 0) {
    parts.push(t("trace.tools", { n: toolsUsed.length }));
  }

  if (parts.length === 0) return "";

  const lines = [`> [!note]- ${t("trace.title")}（${parts.join(" · ")}）`];
  for (const link of hydratedLinks) {
    lines.push(`> - 注入上下文：\`${link}\``);
  }
  for (const tool of toolsUsed) {
    lines.push(`> - 工具：\`${tool}\``);
  }
  return lines.join("\n");
}

function inferNextTurnSeq(markdown: string): number {
  let max = 0;
  const re = /^###\s+T(\d{3,})\b/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const n = Number(m[1]);
    if (n > max) max = n;
  }
  return max + 1;
}

/**
 * Switches the `@target` on the bottom unchecked draft gate line while preserving
 * any trailing `-> [[Note#Heading]]` destination suffix.
 */
export function switchDraftGateTarget(
  markdown: string,
  targetHandle: string
): string {
  const draft = findDraftZone(markdown);
  if (!draft || draft.checked) return markdown;
  const lines = markdown.split(/\r?\n/);
  const rawLine = lines[draft.gateLine];
  if (rawLine === undefined) return markdown;
  const destMatch = /\s*(?:->|→)\s*\[\[[^[\]|]+\]\]\s*$/.exec(rawLine);
  const destSuffix = destMatch ? ` ${destMatch[0].trim()}` : "";
  lines[draft.gateLine] = `- [ ] 发送给 @${targetHandle}${destSuffix}`;
  return lines.join("\n");
}

/**
 * Ensures an Agent Thread / Room ends with a fresh unchecked `## @me` draft zone
 * (used after a cross-agent bottom draft gate is stamped in-place).
 */
export function ensureTrailingDraftZone(
  markdown: string,
  defaultTarget: string
): string {
  if (findDraftZone(markdown)) return markdown;
  const fresh = [
    "---",
    "",
    "## @me",
    "",
    "",
    `- [ ] 发送给 ${defaultTarget}`,
    "",
  ].join("\n");
  return `${markdown.trimEnd()}\n\n${fresh}`;
}

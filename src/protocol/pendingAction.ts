import { sha256Hex } from "./sha256";
import { updateFrontmatter } from "./frontmatter";
import { formatTimestamp, insertBeforeDraftZone } from "./formatter";
import { normalizeHandle } from "./markdown";

export type PendingActionReason =
  | "max_hops"
  | "manual_approval"
  | "needs_reconcile";

export type PendingActionState =
  | "pending"
  | "approved"
  | "dismissed"
  | "confirmed_done"
  | "retried"
  | "executed"
  | "failed";

export type PendingActionDecision =
  | "approve"
  | "dismiss"
  | "confirm_done"
  | "explicit_retry";

export interface PendingActionRecord {
  actionId: string;
  reason: PendingActionReason;
  state: PendingActionState;
  target: string; // normalized handle without '@'
  hop: number;
  maxHops?: number;
  chainId?: string;
  jobId?: string;
  senderHandle?: string;
  prompt: string;
  destination?: string;
  returning?: boolean;
  doneKey?: string;
  lineIndex: number;
  rawLine: string;
}

export interface CreatePendingActionBlockInput {
  actionId: string;
  reason: PendingActionReason;
  target: string;
  hop: number;
  maxHops?: number;
  chainId?: string;
  jobId?: string;
  senderHandle?: string;
  prompt: string;
  destination?: string;
  returning?: boolean;
  summaryText?: string;
}

export function createActionId(...parts: unknown[]): string {
  return `act_${sha256Hex(JSON.stringify(parts)).slice(0, 12)}`;
}

const B64_ALPHA =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Pure-JS UTF-8 base64url encoder (zero Node Buffer, zero `%`/`|`/`\n` characters
 * so `%% ap:action=... %%` is always hidden cleanly in Reading View & Live Preview).
 */
function safeEncode(val: string): string {
  const bytes = new TextEncoder().encode(val.slice(0, 800));
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHA[(triple >> 18) & 63];
    out += B64_ALPHA[(triple >> 12) & 63];
    if (i + 1 < bytes.length) out += B64_ALPHA[(triple >> 6) & 63];
    if (i + 2 < bytes.length) out += B64_ALPHA[triple & 63];
  }
  return out;
}

function safeDecode(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const clean = raw.replace(/[^A-Za-z0-9\-_]/g, "");
    const bytes: number[] = [];
    for (let i = 0; i < clean.length; i += 4) {
      const c0 = B64_ALPHA.indexOf(clean[i]);
      const c1 = i + 1 < clean.length ? B64_ALPHA.indexOf(clean[i + 1]) : -1;
      const c2 = i + 2 < clean.length ? B64_ALPHA.indexOf(clean[i + 2]) : -1;
      const c3 = i + 3 < clean.length ? B64_ALPHA.indexOf(clean[i + 3]) : -1;
      if (c0 < 0 || c1 < 0) break;
      bytes.push((c0 << 2) | (c1 >> 4));
      if (c2 >= 0) bytes.push(((c1 & 15) << 4) | (c2 >> 2));
      if (c3 >= 0) bytes.push(((c2 & 3) << 6) | c3);
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
  } catch {
    return raw;
  }
}

/**
 * Renders a human-readable warning callout paired with a standalone machine-only
 * `%% ap:action=... %%` line (automatically hidden in Live Preview & Reading View).
 */
export function renderPendingActionBlock(
  input: CreatePendingActionBlockInput
): string {
  const cleanTarget = normalizeHandle(input.target);
  const metaParts: string[] = [
    `ap:action=${input.actionId}`,
    `reason=${input.reason}`,
    `state=pending`,
    `target=@${cleanTarget}`,
    `hop=${input.hop}`,
  ];
  if (input.maxHops !== undefined && input.maxHops > 0) {
    metaParts.push(`max_hops=${input.maxHops}`);
  }
  if (input.chainId) metaParts.push(`chain=${input.chainId}`);
  if (input.jobId) metaParts.push(`job=${input.jobId}`);
  if (input.senderHandle) {
    metaParts.push(`from=@${normalizeHandle(input.senderHandle)}`);
  }
  if (input.destination) {
    metaParts.push(`dest=${safeEncode(input.destination)}`);
  }
  if (input.returning) {
    metaParts.push(`returning=1`);
  }
  if (input.prompt.trim()) {
    metaParts.push(`prompt=${safeEncode(input.prompt.trim())}`);
  }

  let headline: string;
  let bodyLine: string;
  const preview = input.prompt.trim().replace(/\s+/g, " ").slice(0, 140);

  if (input.reason === "max_hops") {
    const capText =
      input.maxHops && input.maxHops > 0
        ? `（第 ${Math.max(1, input.hop - 1)}/${input.maxHops} 跳）`
        : "";
    headline = `已达接力上限${capText} · 待确认是否继续交给 @${cleanTarget}`;
    bodyLine = preview
      ? `待执行请求：${preview}（点击下方操作栏「继续接力」或「结束」）`
      : `请点击下方操作栏「继续接力」或「结束」。`;
  } else if (input.reason === "manual_approval") {
    headline = `已关闭自动接力 · 等待确认是否委派给 @${cleanTarget}`;
    bodyLine = preview
      ? `待委派请求：${preview}（点击下方操作栏「允许」或「拒绝」）`
      : `请点击下方操作栏「允许」或「拒绝」。`;
  } else {
    headline = `上次执行中断，结果未能自动核实（@${cleanTarget}）`;
    bodyLine =
      input.summaryText?.trim() ||
      `为避免重复触发外部副作用，未自动重跑。请核实外部终端或日志后，在下方选择「查看详情」「确认已完成」或「明确重试」。`;
  }

  return [
    `> [!warning] ${headline}`,
    `> ${bodyLine}`,
    `%% ${metaParts.join(" | ")} %%`,
  ].join("\n");
}

/**
 * Inserts a pending action block before the bottom draft zone idempotently
 * (skipping if `ap:action=<actionId>` is already present in `markdown`).
 */
export function appendPendingActionBlock(
  markdown: string,
  input: CreatePendingActionBlockInput,
  nextDefaultTarget: string
): string {
  if (
    new RegExp(
      `^\\s*%%\\s*ap:action=${input.actionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|\\||%%)`,
      "m"
    ).test(markdown)
  ) {
    return markdown;
  }
  const block = renderPendingActionBlock(input);
  return insertBeforeDraftZone(markdown, block, {
    replaceDraftZone: false,
    nextDefaultTarget,
  });
}

const VALID_REASONS = new Set<PendingActionReason>([
  "max_hops",
  "manual_approval",
  "needs_reconcile",
]);

const VALID_STATES = new Set<PendingActionState>([
  "pending",
  "approved",
  "dismissed",
  "confirmed_done",
  "retried",
  "executed",
  "failed",
]);

/**
 * Parses all standalone `%% ap:action=... %%` protocol lines outside fenced code blocks.
 */
export function parsePendingActions(markdown: string): PendingActionRecord[] {
  const lines = markdown.split(/\r?\n/);
  const out: PendingActionRecord[] = [];
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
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
    const mm = /^%%\s*ap:action=([^\s|%]+)(.*?)%%\s*$/.exec(trimmed);
    if (!mm) continue;

    const actionId = mm[1].trim();
    const kv = new Map<string, string>();
    for (const seg of mm[2].split("|")) {
      const part = seg.trim();
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        kv.set(part.slice(0, eqIdx).trim(), part.slice(eqIdx + 1).trim());
      }
    }

    const rawReason = kv.get("reason") as PendingActionReason | undefined;
    const rawState = kv.get("state") as PendingActionState | undefined;
    if (!rawReason || !VALID_REASONS.has(rawReason)) continue;
    if (!rawState || !VALID_STATES.has(rawState)) continue;

    const target = normalizeHandle(kv.get("target") ?? "");
    if (!target) continue;

    const hop = Number(kv.get("hop") ?? "0");
    const maxHopsRaw = kv.get("max_hops");
    const maxHops = maxHopsRaw ? Number(maxHopsRaw) : undefined;

    out.push({
      actionId,
      reason: rawReason,
      state: rawState,
      target,
      hop: Number.isFinite(hop) ? hop : 0,
      maxHops: maxHops && Number.isFinite(maxHops) ? maxHops : undefined,
      chainId: kv.get("chain") || undefined,
      jobId: kv.get("job") || undefined,
      senderHandle: kv.get("from") || undefined,
      prompt: safeDecode(kv.get("prompt")),
      destination: safeDecode(kv.get("dest")) || undefined,
      returning: kv.get("returning") === "1" ? true : undefined,
      doneKey: kv.get("done") || undefined,
      lineIndex: i,
      rawLine: lines[i],
    });
  }

  return out;
}

export function findLatestPendingAction(
  markdown: string
): PendingActionRecord | null {
  const all = parsePendingActions(markdown);
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].state === "pending") return all[i];
  }
  return null;
}

export function findApprovedActionsToExecute(
  markdown: string
): PendingActionRecord[] {
  return parsePendingActions(markdown).filter(
    (a) =>
      (a.state === "approved" || a.state === "retried") &&
      !a.doneKey
  );
}

/**
 * Finds `confirmed_done` actions (e.g. confirmed on Mobile client) whose owning Desktop
 * runner still needs to settle the original `needs_reconcile` job in local `QueueStore`.
 */
export function findConfirmedDoneActionsToSettle(
  markdown: string
): PendingActionRecord[] {
  return parsePendingActions(markdown).filter(
    (a) => a.state === "confirmed_done" && !a.doneKey && Boolean(a.jobId)
  );
}

/**
 * Atomic, idempotent Compare-And-Swap transition from `state=pending` to a user decision.
 * Repeated taps (e.g. double-tapping on Mobile or racing across iCloud sync) return
 * `{ applied: false }` without modifying the document.
 */
export function applyPendingActionDecision(
  markdown: string,
  actionId: string,
  decision: PendingActionDecision,
  timestamp?: string
): {
  applied: boolean;
  updatedMarkdown: string;
  action?: PendingActionRecord;
  nextState?: PendingActionState;
} {
  const all = parsePendingActions(markdown);
  const targetAction = all.find((a) => a.actionId === actionId);
  if (!targetAction || targetAction.state !== "pending") {
    return { applied: false, updatedMarkdown: markdown, action: targetAction };
  }

  const nextState: PendingActionState =
    decision === "approve"
      ? "approved"
      : decision === "dismiss"
        ? "dismissed"
        : decision === "confirm_done"
          ? "confirmed_done"
          : "retried";

  const resolutionNote =
    decision === "approve"
      ? targetAction.reason === "max_hops"
        ? "> ✅ 已放行继续接力"
        : "> ✅ 已允许该委派"
      : decision === "dismiss"
        ? targetAction.reason === "max_hops"
          ? "> 🛑 已结束接力"
          : "> 🛑 已拒绝该委派"
        : decision === "confirm_done"
          ? "> ✅ 已人工确认执行完成"
          : "> 🔁 已确认明确重试";

  const lines = markdown.split(/\r?\n/);
  lines[targetAction.lineIndex] = lines[targetAction.lineIndex].replace(
    /\bstate=pending\b/,
    `state=${nextState}`
  );
  // Insert resolution note cleanly right above the hidden metadata line (inside the callout)
  lines.splice(targetAction.lineIndex, 0, resolutionNote);

  let updated = lines.join("\n");
  const hasOtherPending = findLatestPendingAction(updated) !== null;
  const nextDocStatus =
    nextState === "approved" || nextState === "retried"
      ? "queued"
      : hasOtherPending
        ? "waiting"
        : "idle";

  updated = updateFrontmatter(updated, {
    status: nextDocStatus,
    updated: timestamp ?? formatTimestamp(),
  });

  return {
    applied: true,
    updatedMarkdown: updated,
    action: { ...targetAction, state: nextState },
    nextState,
  };
}

/**
 * Stamps an approved/retried action line as `state=executed | done=<receiptKey>`
 * so subsequent scans or cross-device syncs never re-execute it.
 */
export function markPendingActionExecuted(
  markdown: string,
  actionId: string,
  receiptKey: string
): string {
  const all = parsePendingActions(markdown);
  const found = all.find((a) => a.actionId === actionId);
  if (!found) return markdown;
  const lines = markdown.split(/\r?\n/);
  let line = lines[found.lineIndex].replace(
    /\bstate=(?:approved|retried)\b/,
    "state=executed"
  );
  if (!line.includes(`done=${receiptKey}`)) {
    line = line.replace(/\s*%%\s*$/, ` | done=${receiptKey} %%`);
  }
  lines[found.lineIndex] = line;
  return lines.join("\n");
}

/**
 * Stamps a failed/cancelled approved/retried action as `state=failed | done=<receiptKey>`
 * so ONE human authorization can NEVER be auto-replayed on subsequent file scans.
 */
export function markPendingActionFailed(
  markdown: string,
  actionId: string,
  receiptKey: string
): string {
  const all = parsePendingActions(markdown);
  const found = all.find((a) => a.actionId === actionId);
  if (!found) return markdown;
  const lines = markdown.split(/\r?\n/);
  let line = lines[found.lineIndex].replace(
    /\bstate=(?:approved|retried)\b/,
    "state=failed"
  );
  if (!line.includes(`done=${receiptKey}`)) {
    line = line.replace(/\s*%%\s*$/, ` | done=${receiptKey} %%`);
  }
  lines[found.lineIndex] = line;
  return lines.join("\n");
}

/**
 * Marks a cross-device `confirmed_done` action as reconciled on its owning runner (`done=<jobId>`).
 */
export function markPendingActionSettled(
  markdown: string,
  actionId: string,
  settleKey: string
): string {
  const all = parsePendingActions(markdown);
  const found = all.find((a) => a.actionId === actionId);
  if (!found) return markdown;
  const lines = markdown.split(/\r?\n/);
  let line = lines[found.lineIndex];
  if (!line.includes(`done=${settleKey}`)) {
    line = line.replace(/\s*%%\s*$/, ` | done=${settleKey} %%`);
  }
  lines[found.lineIndex] = line;
  return lines.join("\n");
}

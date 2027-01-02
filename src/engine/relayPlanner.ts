import {
  AgentContact,
  ParsedTrigger,
  TriggerKind,
} from "../types";
import {
  extractExplicitRoomMentions,
  extractPendingRelayRequests,
  hashReceipt,
  normalizeHandle,
} from "../protocol/markdown";
import { sha256Hex } from "../protocol/sha256";
import { stripExecutionTrace } from "./contextHydrator";
import type { ActiveRunState } from "./runRegistry";

export type RoomTriggerReason =
  | "direct-mention"
  | "broadcast"
  | "peer-delegation"
  | "auto-return";

export type WaitingApprovalReason = "max_hops" | "manual_approval";

export interface PlannedRelayHop {
  target: string;
  origin: string;
  body: string;
  line?: string;
  anchor?: string;
  returning?: boolean;
  prompt: string;
  destination?: string;
  fromHandle: string;
  hop: number;
}

export interface PlannedTriggerDispatch {
  relay: PlannedRelayHop;
  nextTrigger: ParsedTrigger;
  lineKey: string;
  /** Loop-guard signature to be registered by the execution layer ONLY after dispatch/enqueue succeeds. */
  loopSig: string;
  requiresLineClaim: boolean;
}

/**
 * Generates a short, deterministic logical identity (`m_...`, `r_...`, `c_...`)
 * usable across Room, mirrored Thread, external sync, and future Goal chains.
 * Pure JS (zero Node builtins — Mobile-safe).
 */
export function createScopedId(
  prefix: "m" | "r" | "c",
  ...parts: unknown[]
): string {
  return `${prefix}_${sha256Hex(JSON.stringify(parts)).slice(0, 12)}`;
}

/**
 * Canonical Agent Session key used to serialize concurrent runs targeting the same
 * underlying CLI thread across multiple Rooms and 1-on-1 Threads while allowing
 * distinct Agent sessions to run concurrently.
 */
export function computeSessionKey(
  contact: Pick<AgentContact, "provider" | "threadId" | "filePath" | "handle">
): string {
  const tid = contact.threadId?.trim();
  if (tid) return `${contact.provider}:${tid}`;
  const fp = contact.filePath?.trim();
  if (fp) return `${contact.provider}:file:${fp}`;
  return `${contact.provider}:handle:${normalizeHandle(contact.handle).toLowerCase()}`;
}

/**
 * Pure router deciding whether an incoming `draft-gate` trigger should mid-turn
 * steer one of the currently active runs affecting `filePath` (supporting both
 * concurrent multi-Agent Room runs and cross-document DM-to-Room steering),
 * or start a fresh dispatch.
 */
export function planDraftDispatch(
  trigger: ParsedTrigger,
  activeRunsAffectingFile: readonly ActiveRunState[]
): { action: "steer"; run: ActiveRunState } | { action: "dispatch" } {
  if (trigger.kind !== "draft-gate" || activeRunsAffectingFile.length === 0) {
    return { action: "dispatch" };
  }
  const targetLowers = new Set(
    trigger.targets.map((tgt) => normalizeHandle(tgt).toLowerCase())
  );
  const matchingRun = activeRunsAffectingFile.find((run) =>
    targetLowers.has(normalizeHandle(run.targetHandle).toLowerCase())
  );
  if (matchingRun) {
    return { action: "steer", run: matchingRun };
  }
  return { action: "dispatch" };
}

/**
 * Pure planner computing Room-specific silence eligibility and explicit Trigger reason
 * for a single target contact in a Room dispatch.
 */
export function planRoomTargetContext(opts: {
  isSourceRoom: boolean;
  triggerKind: TriggerKind;
  triggerPrompt: string;
  ownedTargetHandles: readonly string[];
  contactHandle: string;
}): {
  allowSilent: boolean;
  roomTriggerReason?: RoomTriggerReason;
} {
  if (!opts.isSourceRoom) {
    return { allowSilent: false, roomTriggerReason: undefined };
  }

  const explicitMentions =
    opts.triggerKind === "draft-gate"
      ? extractExplicitRoomMentions(
          opts.triggerPrompt,
          [...opts.ownedTargetHandles]
        )
      : { targets: [], isBroadcastAll: false };

  const contactLower = normalizeHandle(opts.contactHandle).toLowerCase();
  const allowSilent =
    opts.triggerKind === "draft-gate" &&
    opts.ownedTargetHandles.length > 1 &&
    (explicitMentions.isBroadcastAll ||
      !explicitMentions.targets.some(
        (h) => normalizeHandle(h).toLowerCase() === contactLower
      ));

  const roomTriggerReason: RoomTriggerReason =
    opts.triggerKind === "auto-return"
      ? "auto-return"
      : opts.triggerKind === "auto-relay"
        ? "peer-delegation"
        : allowSilent
          ? "broadcast"
          : "direct-mention";

  return { allowSilent, roomTriggerReason };
}

/**
 * Pure planner computing downstream peer delegations and bounded automatic return
 * from an Agent's completed reply text.
 *
 * Key invariants:
 * - `maxHops <= 0` means unlimited (chain ends naturally when neither side @-mentions a peer).
 * - If ANY valid downstream peer delegation exists (whether to the sender or a 3rd peer),
 *   automatic return to the sender is suppressed so `Alpha -> Beta -> Gamma` never bounces
 *   prematurely back to `Alpha` before `Gamma` finishes.
 * - Reports explicit `waitingReason` (`max_hops` vs `manual_approval`) whenever a handoff
 *   is gated for human approval.
 */
export function planNextRelayHops(opts: {
  replyText: string;
  contactHandle: string;
  contactFilePath?: string;
  senderHandle: string;
  sourcePath: string;
  isSourceRoom: boolean;
  roomParticipants?: readonly string[];
  triggerKind: TriggerKind;
  triggerHop: number;
  autoRelayEnabled: boolean;
  maxHops: number;
  knownHandles: Set<string>;
  resolveCanonicalHandle: (rawHandle: string) => string | undefined;
}): {
  relays: PlannedRelayHop[];
  blockedRelays: PlannedRelayHop[];
  anyWaitingApproval: boolean;
  waitingReason?: WaitingApprovalReason;
} {
  const {
    replyText,
    contactHandle,
    contactFilePath,
    senderHandle,
    sourcePath,
    isSourceRoom,
    roomParticipants,
    triggerKind,
    triggerHop,
    autoRelayEnabled,
    maxHops,
    knownHandles,
    resolveCanonicalHandle,
  } = opts;

  const hasHopLimit = Number.isFinite(maxHops) && maxHops > 0;
  const allowList = new Set(
    (roomParticipants ?? []).map((h) => normalizeHandle(String(h)).toLowerCase())
  );

  const pendingRelays = extractPendingRelayRequests(
    replyText.trim(),
    knownHandles,
    isSourceRoom
  ).filter(
    (r) =>
      !r.targets.every(
        (tgt) => normalizeHandle(tgt).toLowerCase() === normalizeHandle(contactHandle).toLowerCase()
      )
  );

  const body = stripExecutionTrace(replyText);
  const origin = isSourceRoom ? sourcePath : contactFilePath || sourcePath;
  const replyLines = replyText.trim().split(/\r?\n/);

  const relays: PlannedRelayHop[] = [];
  const blockedRelays: PlannedRelayHop[] = [];
  let hasDownstreamDelegation = false;
  let anyWaitingApproval = false;
  let waitingReason: WaitingApprovalReason | undefined;

  for (const pr of pendingRelays) {
    for (const nextTarget of pr.targets) {
      const resolvedHandle = resolveCanonicalHandle(nextTarget);
      if (resolvedHandle === contactHandle) continue;
      if (isSourceRoom && !allowList.has(normalizeHandle(nextTarget).toLowerCase())) {
        continue;
      }
      hasDownstreamDelegation = true;
      const nextHop = triggerHop + 1;
      const withinRoom =
        allowList.size === 0 ||
        allowList.has(normalizeHandle(nextTarget).toLowerCase());
      const withinHopBudget = !hasHopLimit || nextHop <= maxHops;
      const plannedHop: PlannedRelayHop = {
        target: nextTarget,
        origin,
        body,
        line: pr.rawLine,
        anchor: replyLines.slice(0, pr.offset + 1).join("\n"),
        prompt: pr.prompt,
        destination: pr.destination,
        fromHandle: `@${contactHandle}`,
        hop: nextHop,
      };

      if (autoRelayEnabled && withinHopBudget && withinRoom) {
        relays.push(plannedHop);
      } else {
        blockedRelays.push(plannedHop);
        anyWaitingApproval = true;
        waitingReason = !autoRelayEnabled
          ? "manual_approval"
          : !withinHopBudget
            ? "max_hops"
            : "manual_approval";
      }
    }
  }

  // Only auto-return to the sender when this Agent did NOT hand off to any downstream peer.
  const sender = normalizeHandle(senderHandle);
  if (
    triggerKind === "auto-relay" &&
    !hasDownstreamDelegation &&
    autoRelayEnabled &&
    body
  ) {
    if (
      resolveCanonicalHandle(sender) &&
      (!isSourceRoom || allowList.has(sender.toLowerCase()))
    ) {
      const returnHop: PlannedRelayHop = {
        target: sender,
        fromHandle: `@${contactHandle}`,
        origin: sourcePath,
        returning: true,
        hop: triggerHop + 1,
        body,
        prompt: "请根据对方的完整回复继续处理原任务，并给出结论。",
      };
      if (!hasHopLimit || triggerHop < maxHops) {
        relays.push(returnHop);
      } else {
        blockedRelays.push(returnHop);
        anyWaitingApproval = true;
        waitingReason = "max_hops";
      }
    }
  }

  return { relays, blockedRelays, anyWaitingApproval, waitingReason };
}

/**
 * Pure, side-effect-free planner deduplicating planned next-hop relays (within-turn identical prompts +
 * cross-round zero-progress identical body ping-pong) and materializing `ParsedTrigger`
 * dispatches with propagated `chainId`, `messageId`, and optional `goalId`.
 *
 * `chainSeen` is strictly read-only; the caller registers each returned `loopSig` ONLY after
 * the dispatch is accepted/enqueued so failed retries are never prematurely suppressed.
 *
 * Iterates bottom-up (reversed) so line claiming cannot shift earlier line indices.
 */
export function planRelayDispatches(opts: {
  relays: readonly PlannedRelayHop[];
  parentReceiptKey: string;
  chainId: string;
  goalId?: string;
  chainSeen: ReadonlySet<string>;
}): PlannedTriggerDispatch[] {
  const { relays, parentReceiptKey, chainId, goalId, chainSeen } = opts;
  const seenInTurn = new Set<string>();
  const seenLoops = new Set<string>(chainSeen);
  const out: PlannedTriggerDispatch[] = [];

  for (const autoRelay of [...relays].reverse()) {
    const kind: TriggerKind = autoRelay.returning ? "auto-return" : "auto-relay";
    const turnDedupe = hashReceipt(
      kind,
      autoRelay.fromHandle,
      autoRelay.target,
      autoRelay.prompt,
      autoRelay.destination
    );
    if (seenInTurn.has(turnDedupe)) continue;
    seenInTurn.add(turnDedupe);

    // Cross-round loop guard includes the full reply body so a legitimate 2nd round
    // with the same short prompt (e.g. `@Reviewer 请复审` after fixing bugs) ALWAYS runs,
    // while a zero-progress identical ping-pong still halts cleanly.
    const loopSig = hashReceipt(
      kind,
      autoRelay.fromHandle,
      autoRelay.target,
      autoRelay.body,
      autoRelay.prompt,
      autoRelay.destination
    );
    if (seenLoops.has(loopSig)) continue;
    seenLoops.add(loopSig);

    const relayReceiptKey = hashReceipt(parentReceiptKey, autoRelay.hop, loopSig);
    const messageId = createScopedId("m", chainId, relayReceiptKey, autoRelay.target);
    const raw = autoRelay.line?.trim();
    const lineKey = hashReceipt(
      autoRelay.origin,
      autoRelay.fromHandle,
      autoRelay.anchor
    );

    const nextTrigger: ParsedTrigger = {
      kind,
      lineIndex: -1,
      rawLine: "",
      targets: [autoRelay.target],
      prompt: autoRelay.prompt,
      destination: autoRelay.destination,
      contextSnippet: autoRelay.body,
      currentHeading: `Relay Hop ${autoRelay.hop}`,
      senderHandle: autoRelay.fromHandle,
      hop: autoRelay.hop,
      receiptKey: relayReceiptKey,
      chainId,
      messageId,
      goalId,
    };

    out.push({
      relay: autoRelay,
      nextTrigger,
      lineKey,
      loopSig,
      requiresLineClaim: Boolean(raw && !raw.startsWith("@")),
    });
  }

  return out;
}

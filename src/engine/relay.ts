import {
  AgentAdapter,
  AgentPostSettings,
  LocalDeviceConfig,
  ParsedTrigger,
  ProviderId,
  SteerMode,
  SteerRecord,
  ThreadStatus,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  extractHandles,
  findDraftZone,
  hashReceipt,
  scanTriggers,
} from "../protocol/markdown";
import {
  appendErrorAfterLine,
  appendErrorBeforeDraftZone,
  commitSteerTurnAndResetDraft,
  commitUserTurnAndResetDraft,
  ensureTrailingDraftZone,
  formatTimestamp,
  markInlineLineAndEmbed,
} from "../protocol/formatter";
import {
  buildAgentEnvelope,
  computeEnvelopeBootstrapHash,
  EnvelopeMode,
  isSilentRoomReply,
} from "../protocol/envelope";
import {
  appendPendingActionBlock,
  applyPendingActionDecision,
  createActionId,
  findApprovedActionsToExecute,
  findConfirmedDoneActionsToSettle,
  markPendingActionExecuted,
  markPendingActionFailed,
  markPendingActionSettled,
  PendingActionDecision,
  PendingActionReason,
  PendingActionRecord,
} from "../protocol/pendingAction";
import { getProviderModel } from "../protocol/providers";
import { ContactsRegistry } from "../registry/contacts";
import { t } from "../i18n";
import { ReceiptStore } from "../registry/receipts";
import {
  createDefaultLocalDeviceConfig,
  evaluateHostOwnership,
} from "../registry/device";
import {
  buildForkSeedExcerpt,
  extractImageAttachments,
  extractMissedRoomContext,
  hydrateWikilinks,
} from "./contextHydrator";
import { InboxNoticeInput, InboxService } from "./inboxService";
import {
  computeSessionKey,
  createScopedId,
  PlannedRelayHop,
  planDraftDispatch,
  planNextRelayHops,
  planRelayDispatches,
  planRoomTargetContext,
} from "./relayPlanner";
import { parseDestinationSpec, ReplyWriter } from "./replyWriter";
import {
  PersistedCommittedReply,
  PersistedPendingCommit,
  PersistedQueueJob,
  QueueStore,
  RecoveryReport,
} from "./queueStore";
import { ActiveRunState, RunQuery, RunRegistry } from "./runRegistry";
import {
  SchedulerCancelledError,
  SchedulerSnapshot,
  SessionScheduler,
} from "./sessionScheduler";

export type { ActiveRunState } from "./runRegistry";
export type { RecoveryReport } from "./queueStore";
export type { SchedulerSnapshot } from "./sessionScheduler";

export interface RelayEventHooks {
  /** Fired on structural run lifecycle changes (start / end / steerReady). */
  onActiveRunsChange?: (runs: ActiveRunState[]) => void;
  /** Fired on high-frequency progress text/tool ticks (avoids full CM6/Explorer rebuilds). */
  onRunProgress?: (run: ActiveRunState) => void;
  /** Fired whenever the SessionScheduler queue/lane snapshot changes. */
  onSchedulerChange?: (snapshot: SchedulerSnapshot) => void;
  onNotice?: (message: string) => void;
  onRegistryUpdated?: () => void;
  onDocumentCommitted?: (
    filePath: string,
    reason: "user" | "steer" | "reply" | "error"
  ) => void;
}

interface ResolvedLocalTarget {
  rawTarget: string;
  backfillHost: boolean;
}

/**
 * Core isomorphic Relay engine:
 * Coordinates trigger scanning, host ownership, receipt lifecycle, mid-turn Steering,
 * CLI turn execution, and cross-agent relays through VaultBridge atomic operations.
 */
export class RelayEngine implements RunQuery {
  private fileLocks = new Map<string, Promise<void>>();
  private defaultDevice: LocalDeviceConfig = createDefaultLocalDeviceConfig();
  private activeChainCount = 0;
  private activeProcessCount = 0;
  private engineIdleWaiters: Array<() => void> = [];
  private activeRecoveryPromise: Promise<RecoveryReport> | null = null;
  readonly runs: RunRegistry;
  readonly scheduler: SessionScheduler;
  readonly queueStore: QueueStore;
  readonly inbox: InboxService;
  private replyWriter: ReplyWriter;

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private receipts: ReceiptStore,
    private adapters: Partial<Record<ProviderId, AgentAdapter>>,
    private getSettings: () => AgentPostSettings,
    private hooks: RelayEventHooks = {},
    private getDeviceConfig?: () => LocalDeviceConfig,
    inboxService?: InboxService,
    runRegistry?: RunRegistry,
    sessionScheduler?: SessionScheduler,
    queueStore?: QueueStore
  ) {
    this.runs =
      runRegistry ??
      new RunRegistry((runs) => {
        this.hooks.onActiveRunsChange?.(runs);
        this.checkEngineIdle();
      });
    this.scheduler =
      sessionScheduler ??
      new SessionScheduler((snap) => {
        this.hooks.onSchedulerChange?.(snap);
        this.checkEngineIdle();
      });
    this.queueStore = queueStore ?? new QueueStore();
    this.inbox =
      inboxService ?? new InboxService(vault, contacts, getSettings);
    this.replyWriter = new ReplyWriter(vault, contacts, this.inbox, getSettings);
  }

  private device(): LocalDeviceConfig {
    return this.getDeviceConfig ? this.getDeviceConfig() : this.defaultDevice;
  }

  getActiveRuns(): ActiveRunState[] {
    return this.runs.getActiveRuns();
  }

  getActiveRunForFile(filePath: string): ActiveRunState | undefined {
    return this.runs.getActiveRunForFile(filePath);
  }

  getActiveRunAffectingFile(filePath: string): ActiveRunState | undefined {
    return this.runs.getActiveRunAffectingFile(filePath);
  }

  getActiveRunsAffectingFile(filePath: string): ActiveRunState[] {
    return this.runs.getActiveRunsAffectingFile(filePath);
  }

  isTargetBusy(filePath: string, threadId?: string): boolean {
    return (
      this.runs.isTargetBusy(filePath, threadId) ||
      this.scheduler.hasWorkForTarget(filePath, threadId)
    );
  }

  getSchedulerSnapshot(): SchedulerSnapshot {
    return this.scheduler.getSnapshot();
  }

  /**
   * True only when ALL active relay chains, in-flight `processFile` scans, active runs,
   * and queued `SessionScheduler` jobs have completely settled.
   */
  isIdle(): boolean {
    const snap = this.scheduler.getSnapshot();
    return (
      this.activeChainCount === 0 &&
      this.activeProcessCount === 0 &&
      this.runs.getActiveRuns().length === 0 &&
      snap.activeLanes === 0 &&
      snap.runningCount === 0 &&
      snap.queuedCount === 0
    );
  }

  /**
   * Resolves only when the ENTIRE RelayEngine (all multi-hop collaboration chains,
   * pending next-hop handoffs, active runs, and queued session jobs) is truly idle.
   * Use `this.scheduler.whenIdle()` if you specifically want Session-queue-only idle.
   */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.engineIdleWaiters.push(resolve);
    });
  }

  private checkEngineIdle(): void {
    if (this.engineIdleWaiters.length === 0 || !this.isIdle()) return;
    const waiters = this.engineIdleWaiters.splice(0, this.engineIdleWaiters.length);
    for (const w of waiters) w();
  }

  /**
   * Cancels a single run (active or queued) by `receiptKey` without affecting other
   * unrelated queued jobs on the same session.
   */
  cancelRun(receiptKey: string): boolean {
    const cancelledActive = this.runs.cancelRun(receiptKey);
    const cancelledQueued = this.scheduler.cancelQueuedJob(receiptKey);
    return cancelledActive || cancelledQueued;
  }

  /**
   * Cancels all active runs and queued jobs belonging to `filePath` without touching
   * other Rooms/Threads sharing the same Agent session.
   */
  cancelAllRunsForFile(filePath: string): number {
    return (
      this.runs.cancelAllRunsForFile(filePath) +
      this.scheduler.cancelQueuedJobsForFile(filePath)
    );
  }

  /**
   * Cancels an entire collaboration chain (active run + all queued/future hops)
   * without disrupting unrelated chains queued on the same Agent sessions.
   */
  cancelChain(chainId: string): number {
    void this.queueStore.markChainCancelled(chainId, this.device().hostId);
    return (
      this.runs.cancelChain(chainId) +
      this.scheduler.cancelChain(chainId)
    );
  }

  /**
   * Resolves a pending `waiting` / `needs_reconcile` action atomically in Markdown.
   * Safe on BOTH Desktop runners and Mobile clients:
   * - Idempotent CAS (`state=pending -> approved|dismissed|confirmed_done|retried`) prevents
   *   double-taps or cross-device sync races from ever firing twice.
   * - On Mobile (`role === "client"`), ONLY writes the Markdown decision so iCloud/Sync carries
   *   it to the Desktop runner; on Desktop, immediately dispatches `approve`/`explicit_retry`.
   */
  async resolvePendingAction(
    filePath: string,
    actionId: string,
    decision: PendingActionDecision,
    opts?: { runImmediately?: boolean }
  ): Promise<{ applied: boolean; action?: PendingActionRecord }> {
    const { applied, action: resolvedAction } = await this.withFileLock(
      filePath,
      async () => {
        if (!(await this.vault.exists(filePath))) {
          return { applied: false as const, action: undefined };
        }
        let didApply = false;
        let resolved: PendingActionRecord | undefined;
        await this.vault.process(filePath, (doc) => {
          const res = applyPendingActionDecision(doc, actionId, decision);
          didApply = res.applied;
          resolved = res.action;
          return res.updatedMarkdown;
        });
        return { applied: didApply, action: resolved };
      }
    );

    if (!applied || !resolvedAction) {
      return { applied: false, action: resolvedAction };
    }

    if (decision === "confirm_done" && resolvedAction.jobId) {
      try {
        await this.queueStore.updateJob(resolvedAction.jobId, (j) => {
          j.stage = "done";
          j.error = undefined;
        });
      } catch {
        // Best-effort local queue cleanup (Mobile client has no local queue entry)
      }
      await this.receipts.markDone(resolvedAction.jobId);
    }

    const shouldRun =
      opts?.runImmediately !== false &&
      (decision === "approve" || decision === "explicit_retry") &&
      this.device().role === "runner" &&
      !this.getSettings().paused;

    if (shouldRun) {
      await this.processFile(filePath);
    }

    return { applied: true, action: resolvedAction };
  }

  /**
   * Recovers durable jobs persisted in `QueueStore` after an Obsidian restart or crash.
   *
   * Strict safety invariants:
   * - Mobile / `client` devices and paused runners NEVER recover or execute jobs.
   * - Only jobs stamped with THIS machine's `hostId` are recovered (foreign hosts untouched).
   * - `queued`: safe to auto-resume (adapter was never called).
   * - `executing` with `pendingCommits`: commits the already-verified adapter result to Markdown
   *   without re-calling the adapter, then plans/resumes next hops.
   * - `executing` without `pendingCommits`: attempts read-only external transcript reconciliation
   *   by canonical `Message-ID`; if unverified, marks `needs_reconcile` and NEVER blindly replays!
   * - `reply_committed`: skips execution and write-back; resumes only missing next-hop planning/enqueue.
   */
  async recoverPersistedQueue(): Promise<RecoveryReport> {
    if (this.activeRecoveryPromise) {
      return this.activeRecoveryPromise;
    }
    const run = this.runRecoverPersistedQueue();
    this.activeRecoveryPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeRecoveryPromise === run) {
        this.activeRecoveryPromise = null;
      }
    }
  }

  private async runRecoverPersistedQueue(): Promise<RecoveryReport> {
    const report: RecoveryReport = {
      resumedQueued: 0,
      committedPending: 0,
      reconciledExternal: 0,
      resumedNextHops: 0,
      needsReconcile: 0,
      skippedForeignHost: 0,
      skippedCancelled: 0,
    };
    const settings = this.getSettings();
    const device = this.device();
    if (device.role === "client" || settings.paused) {
      return report;
    }

    this.activeProcessCount++;
    try {
      const recoverable = this.queueStore.listRecoverableJobs();
      for (const job of recoverable) {
        if (job.hostId !== device.hostId) {
          report.skippedForeignHost++;
          continue;
        }
        if (
          this.queueStore.isChainCancelled(job.chainId) ||
          this.scheduler.isChainCancelled(job.chainId)
        ) {
          await this.queueStore.updateJob(job.jobId, (j) => {
            j.stage = "cancelled";
          });
          report.skippedCancelled++;
          continue;
        }
        if (!(await this.vault.exists(job.sourcePath))) {
          await this.queueStore.updateJob(job.jobId, (j) => {
            j.stage = "failed";
            j.error = "Source note no longer exists";
          });
          continue;
        }

        const liveJob = this.queueStore.getJob(job.jobId);
        if (!liveJob || liveJob.stage === "done" || liveJob.stage === "cancelled") {
          continue;
        }

        if (liveJob.stage === "queued") {
          const rec = this.receipts.get(liveJob.jobId);
          if (rec?.stage === "done") {
            await this.queueStore.updateJob(liveJob.jobId, (j) => {
              j.stage = "done";
            });
            continue;
          }
          if (rec?.stage === "running") {
            await this.receipts.clearKey(liveJob.jobId);
          }
          const ok = await this.dispatchTrigger(liveJob.sourcePath, liveJob.trigger, {
            resumeCommittedTurnSeq: liveJob.committedTurnSeq,
          });
          if (ok) report.resumedQueued++;
          continue;
        }

        if (liveJob.stage === "executing") {
          await this.recoverExecutingJob(liveJob, report);
          continue;
        }

        if (liveJob.stage === "reply_committed") {
          await this.recoverReplyCommittedJob(liveJob, report);
        }
      }
      return report;
    } finally {
      this.activeProcessCount = Math.max(0, this.activeProcessCount - 1);
      this.checkEngineIdle();
    }
  }

  private async recoverExecutingJob(
    job: PersistedQueueJob,
    report: RecoveryReport
  ): Promise<void> {
    const device = this.device();
    const sourceContent = await this.vault.read(job.sourcePath);
    const sourceMeta = splitFrontmatter(sourceContent).data;
    const isSourceThread = sourceMeta.type === "agent-thread";
    const isSourceRoom = sourceMeta.type === "agent-room";
    const sourceOwnerHandle =
      isSourceThread && typeof sourceMeta.handle === "string"
        ? sourceMeta.handle
        : undefined;
    const defaultNextTarget =
      isSourceRoom && Array.isArray(sourceMeta.participants) && sourceMeta.participants.length > 0
        ? sourceMeta.participants.map((p) => `@${p}`).join(" ")
        : sourceOwnerHandle
          ? `@${sourceOwnerHandle}`
          : job.trigger.targets.map((tgt) => `@${tgt}`).join(" ");
    const destSpec = job.trigger.destination
      ? parseDestinationSpec(job.trigger.destination)
      : undefined;

    // Crash Window 2A: Adapter already returned verified result(s) before crash,
    // so commit directly to Markdown without EVER re-invoking the adapter!
    if (job.pendingCommits && job.pendingCommits.length > 0) {
      const committedReplies: PersistedCommittedReply[] = [
        ...(job.committedReplies ?? []),
      ];
      for (let i = 0; i < job.pendingCommits.length; i++) {
        const pc = job.pendingCommits[i];
        const contact = this.contacts.resolve(pc.rawTarget);
        if (!contact) continue;
        const alreadyInDoc = hasExactTurnMetaField(
          await this.vault.read(job.sourcePath),
          "mid",
          pc.assistantMessageId
        );
        if (!pc.committed && !alreadyInDoc) {
          const isSameThreadDoc =
            isSourceThread &&
            !contact.isBuiltin &&
            contact.filePath === job.sourcePath &&
            job.trigger.kind === "draft-gate";
          const isActive = this.vault.getActiveFilePath() === job.sourcePath;
          const finalDocStatus: ThreadStatus = isActive ? "idle" : "unread";
          const commitCtx = {
            sourcePath: job.sourcePath,
            trigger: job.trigger,
            contact,
            result: pc.result,
            hydratedPaths: [],
            steers: [],
            committedTurnSeq: job.committedTurnSeq,
            userMessageId: job.messageId,
            assistantMessageId: pc.assistantMessageId,
            defaultNextTarget,
            finalDocStatus,
            backfillHost: pc.backfillHost,
            device,
            destSpec,
            isLastTarget: i === job.pendingCommits.length - 1,
          };
          if (isSameThreadDoc) {
            await this.replyWriter.commitThreadReply(commitCtx);
          } else if (
            isSourceRoom &&
            (job.trigger.kind === "draft-gate" ||
              job.trigger.kind === "auto-relay" ||
              job.trigger.kind === "auto-return")
          ) {
            await this.replyWriter.commitRoomReply(commitCtx);
          } else {
            await this.replyWriter.commitInlineReply(commitCtx);
          }
          const refreshedPath =
            !contact.isBuiltin && contact.filePath ? contact.filePath : job.sourcePath;
          if (await this.vault.exists(refreshedPath)) {
            this.contacts.upsertFromDocument(
              refreshedPath,
              await this.vault.read(refreshedPath)
            );
          }
          pc.committed = true;
          report.committedPending++;
        }
        if (
          !committedReplies.some(
            (r) => r.assistantMessageId === pc.assistantMessageId
          )
        ) {
          committedReplies.push({
            targetHandle: contact.handle,
            contactFilePath: contact.filePath,
            replyText: pc.result.replyText,
            assistantMessageId: pc.assistantMessageId,
          });
        }
      }

      const committedHandleSet = new Set(
        committedReplies.map((r) => r.targetHandle.toLowerCase())
      );
      const unresolvedTargets = (job.invokedTargets ?? []).filter(
        (h) => !committedHandleSet.has(h.toLowerCase())
      );

      await this.queueStore.updateJob(job.jobId, (j) => {
        j.stage = "reply_committed";
        j.committedReplies = committedReplies;
      });
      const updated = this.queueStore.getJob(job.jobId);
      if (updated) {
        await this.recoverReplyCommittedJob(updated, report);
      }

      if (unresolvedTargets.length > 0) {
        const partialReason = `部分成员（${unresolvedTargets.map((h) => `@${h}`).join(" ")}）上次执行在完成前意外中断；为避免重复触发外部副作用，未自动重跑，请核实后按需重发。`;
        await this.queueStore.updateJob(job.jobId, (j) => {
          j.stage = "needs_reconcile";
          j.error = partialReason;
        });
        await this.receipts.markError(job.jobId, "partial_interrupted_execution");
        await this.vault.process(job.sourcePath, (latest) => {
          let next = appendPendingActionBlock(
            latest,
            {
              actionId: createActionId(
                job.sourcePath,
                job.jobId,
                "reconcile",
                unresolvedTargets[0]
              ),
              reason: "needs_reconcile",
              target: unresolvedTargets[0],
              hop: job.trigger.hop,
              chainId: job.chainId,
              jobId: job.jobId,
              senderHandle: job.trigger.senderHandle,
              prompt: job.trigger.prompt,
              summaryText: partialReason,
            },
            defaultNextTarget
          );
          if (isSourceThread || isSourceRoom) {
            next = updateFrontmatter(next, {
              status: "error",
              updated: formatTimestamp(),
            });
          }
          return next;
        });
        report.needsReconcile++;
      }
      return;
    }

    // Crash Window 2B: Crashed mid-`adapter.sendTurn()`. Check ONLY for a locally committed
    // (non-`origin=external`) deterministic `assistantMessageId` in Markdown — NEVER treat an
    // external-synced `commentary` row carrying `reply_to=` as proof of task completion!
    if (job.trigger.targets.length === 1) {
      const targetContact = this.contacts.resolve(job.trigger.targets[0]);
      if (targetContact) {
        const expectedAssistantMid = createScopedId(
          "m",
          job.chainId,
          job.jobId,
          targetContact.handle,
          "a"
        );
        if (hasLocalCommittedAssistantMid(sourceContent, expectedAssistantMid)) {
          await this.queueStore.updateJob(job.jobId, (j) => {
            j.stage = "done";
          });
          await this.receipts.markDone(job.jobId);
          return;
        }
      }
    }

    if (job.trigger.targets.length === 1) {
      const contact = this.contacts.resolve(job.trigger.targets[0]);
      const adapter = contact ? this.adapters[contact.provider] : undefined;
      if (contact && contact.threadId && adapter) {
        try {
          const threads = await adapter.listExternalThreads(40);
          const summary = threads.find((t) => t.externalId === contact.threadId);
          if (summary) {
            const extTurns = await adapter.fetchExternalTurns(summary, undefined, 20);
            const userIdx = extTurns.findIndex(
              (t) => t.role === "user" && t.messageId === job.messageId
            );
            // Collect all assistant messages following this user turn until the next user turn,
            // and ONLY reconcile when the adapter natively proved a `completionState === "final"`
            // answer (never mistake Codex `commentary` or unverified assistant rows for completion!).
            let replyTurn: (typeof extTurns)[number] | undefined;
            if (userIdx !== -1) {
              for (let k = userIdx + 1; k < extTurns.length; k++) {
                if (extTurns[k].role === "user") break;
                if (
                  extTurns[k].role === "assistant" &&
                  extTurns[k].completionState === "final"
                ) {
                  replyTurn = extTurns[k];
                }
              }
            }
            if (replyTurn) {
              const assistantMessageId = createScopedId(
                "m",
                job.chainId,
                job.jobId,
                contact.handle,
                "a"
              );
              const recoveredResult = {
                threadId: contact.threadId,
                turnId: replyTurn.id,
                syncCursor: replyTurn.id,
                replyText: replyTurn.text,
                durationMs: 0,
                toolsUsed: [],
              };
              const isSameThreadDoc =
                isSourceThread &&
                !contact.isBuiltin &&
                contact.filePath === job.sourcePath &&
                job.trigger.kind === "draft-gate";
              const isActive = this.vault.getActiveFilePath() === job.sourcePath;
              const finalDocStatus: ThreadStatus = isActive ? "idle" : "unread";
              const commitCtx = {
                sourcePath: job.sourcePath,
                trigger: job.trigger,
                contact,
                result: recoveredResult,
                hydratedPaths: [],
                steers: [],
                committedTurnSeq: job.committedTurnSeq,
                userMessageId: job.messageId,
                assistantMessageId,
                defaultNextTarget,
                finalDocStatus,
                backfillHost: false,
                device,
                destSpec,
                isLastTarget: true,
              };
              if (isSameThreadDoc) {
                await this.replyWriter.commitThreadReply(commitCtx);
              } else if (isSourceRoom) {
                await this.replyWriter.commitRoomReply(commitCtx);
              } else {
                await this.replyWriter.commitInlineReply(commitCtx);
              }
              report.reconciledExternal++;
              await this.queueStore.updateJob(job.jobId, (j) => {
                j.stage = "reply_committed";
                j.committedReplies = [
                  {
                    targetHandle: contact.handle,
                    contactFilePath: contact.filePath,
                    replyText: replyTurn.text,
                    assistantMessageId,
                  },
                ];
              });
              const updated = this.queueStore.getJob(job.jobId);
              if (updated) {
                await this.recoverReplyCommittedJob(updated, report);
              }
              return;
            }
          }
        } catch {
          // Read-only reconciliation failed; fall through to safe `needs_reconcile`
        }
      }
    }

    // Cannot verify whether external side effects completed -> NEVER blindly re-execute!
    const reason = "上次执行在完成前意外中断；为避免重复触发外部副作用，未自动重跑，请核实后按需重发。";
    const interruptedTarget =
      job.invokedTargets?.[0] ?? job.trigger.targets[0] ?? "Agent";
    await this.queueStore.updateJob(job.jobId, (j) => {
      j.stage = "needs_reconcile";
      j.error = reason;
    });
    await this.receipts.markError(job.jobId, "interrupted_during_execution");
    await this.vault.process(job.sourcePath, (latest) => {
      let next = job.trigger.actionId
        ? markPendingActionFailed(latest, job.trigger.actionId, job.jobId)
        : latest;
      next = appendPendingActionBlock(
        next,
        {
          actionId: createActionId(
            job.sourcePath,
            job.jobId,
            "reconcile",
            interruptedTarget
          ),
          reason: "needs_reconcile",
          target: interruptedTarget,
          hop: job.trigger.hop,
          chainId: job.chainId,
          jobId: job.jobId,
          senderHandle: job.trigger.senderHandle,
          prompt: job.trigger.prompt,
          summaryText: reason,
        },
        defaultNextTarget
      );
      if (isSourceThread || isSourceRoom) {
        next = updateFrontmatter(next, {
          status: "error",
          updated: formatTimestamp(),
        });
      }
      return next;
    });
    report.needsReconcile++;
  }

  private async writeBlockedPendingActions(opts: {
    sourcePath: string;
    receiptKey: string;
    chainId: string;
    isSourceThread: boolean;
    isSourceRoom: boolean;
    defaultNextTarget: string;
    blockedActions: ReadonlyArray<{
      reason: PendingActionReason;
      hop: PlannedRelayHop;
    }>;
  }): Promise<void> {
    if (opts.blockedActions.length === 0) return;
    const settings = this.getSettings();
    await this.vault.process(opts.sourcePath, (latest) => {
      let next = latest;
      for (const item of opts.blockedActions) {
        next = appendPendingActionBlock(
          next,
          {
            actionId: createActionId(
              opts.sourcePath,
              opts.receiptKey,
              item.hop.target,
              item.hop.hop,
              item.reason
            ),
            reason: item.reason,
            target: item.hop.target,
            hop: item.hop.hop,
            maxHops: settings.defaultAutoRelayMaxHops,
            chainId: opts.chainId,
            jobId: opts.receiptKey,
            senderHandle: item.hop.fromHandle,
            prompt: item.hop.prompt,
            destination: item.hop.destination,
            returning: item.hop.returning,
          },
          opts.defaultNextTarget
        );
      }
      if (opts.isSourceThread || opts.isSourceRoom) {
        next = updateFrontmatter(next, {
          status: "waiting",
          updated: formatTimestamp(),
        });
      }
      return next;
    });
  }

  private async recoverReplyCommittedJob(
    job: PersistedQueueJob,
    report: RecoveryReport
  ): Promise<void> {
    const settings = this.getSettings();
    const sourceContent = await this.vault.read(job.sourcePath);
    const sourceMeta = splitFrontmatter(sourceContent).data;
    const isSourceThread = sourceMeta.type === "agent-thread";
    const isSourceRoom = sourceMeta.type === "agent-room";
    const sourceOwnerHandle =
      isSourceThread && typeof sourceMeta.handle === "string"
        ? sourceMeta.handle
        : undefined;
    const defaultNextTarget =
      isSourceRoom &&
      Array.isArray(sourceMeta.participants) &&
      sourceMeta.participants.length > 0
        ? sourceMeta.participants.map((p) => `@${p}`).join(" ")
        : sourceOwnerHandle
          ? `@${sourceOwnerHandle}`
          : job.trigger.targets.map((tgt) => `@${tgt}`).join(" ");
    const roomParticipants =
      isSourceRoom && Array.isArray(sourceMeta.participants)
        ? sourceMeta.participants.map((p) => String(p))
        : undefined;

    const autoRelaysToFollow: PlannedRelayHop[] = [];
    const blockedActionsToWrite: Array<{
      reason: PendingActionReason;
      hop: PlannedRelayHop;
    }> = [];
    for (const committed of job.committedReplies ?? []) {
      const relayPlan = planNextRelayHops({
        replyText: committed.replyText,
        contactHandle: committed.targetHandle,
        contactFilePath: committed.contactFilePath,
        senderHandle: job.trigger.senderHandle,
        sourcePath: job.sourcePath,
        isSourceRoom,
        roomParticipants,
        triggerKind: job.trigger.kind,
        triggerHop: job.trigger.hop,
        autoRelayEnabled: settings.autoRelayEnabled !== false,
        maxHops: settings.defaultAutoRelayMaxHops,
        knownHandles: this.contacts.getKnownHandlesSet(),
        resolveCanonicalHandle: (rawHandle) =>
          this.contacts.resolve(rawHandle)?.handle,
      });
      autoRelaysToFollow.push(...relayPlan.relays);
      if (relayPlan.anyWaitingApproval) {
        for (const blocked of relayPlan.blockedRelays) {
          blockedActionsToWrite.push({
            reason: relayPlan.waitingReason ?? "manual_approval",
            hop: blocked,
          });
        }
      }
    }

    // Share the exact same actionable waiting block writer as normal execution so recovery
    // NEVER produces a `status: waiting` without an actionable `ap:action` entry!
    if (blockedActionsToWrite.length > 0) {
      await this.writeBlockedPendingActions({
        sourcePath: job.sourcePath,
        receiptKey: job.jobId,
        chainId: job.chainId,
        isSourceThread,
        isSourceRoom,
        defaultNextTarget,
        blockedActions: blockedActionsToWrite,
      });
    }

    const chainSeen = this.queueStore.getChainSeenSet(job.chainId);
    const nextHops = await this.planAndPersistNextHops({
      relays: autoRelaysToFollow,
      parentReceiptKey: job.jobId,
      chainId: job.chainId,
      goalId: job.goalId,
      chainSeen,
    });
    await this.receipts.markDone(job.jobId);

    for (const hop of nextHops) {
      report.resumedNextHops++;
      await this.dispatchTrigger(hop.sourcePath, hop.trigger);
    }
  }

  async pushInboxNotice(opts: InboxNoticeInput): Promise<void> {
    await this.inbox.pushNotice(opts);
  }

  /**
   * Injects a mid-turn steering instruction into the currently active run for `filePath`
   * without blocking on the file's scan lock.
   */
  async steerFile(
    filePath: string,
    rawText: string,
    commitDraft?: {
      nextDefaultTarget: string;
      expectedGateTarget?: string;
      receiptKey?: string;
      senderHandle?: string;
      expectedRun?: ActiveRunState;
    }
  ): Promise<{ ok: boolean; mode?: SteerMode; error?: string }> {
    const text = rawText.trim();
    if (!text) {
      return { ok: false, error: "纠偏内容不能为空" };
    }

    const run = commitDraft?.expectedRun
      ? this.runs.get(commitDraft.expectedRun.receiptKey)
      : this.runs.getActiveRunAffectingFile(filePath);
    if (!run || (commitDraft?.expectedRun && commitDraft.expectedRun !== run)) {
      return { ok: false, error: "当前文档没有正在运行的 Agent 任务" };
    }

    // Wait briefly if the adapter is still completing its initial 1–2s handshake
    if (!run.steerController) {
      const deadline = Date.now() + 5000;
      while (!run.steerController && Date.now() < deadline) {
        if (!this.runs.has(run.receiptKey)) {
          return { ok: false, error: "Agent 任务已结束，可直接发送新一轮消息" };
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    const controller = run.steerController;
    if (!controller) {
      return {
        ok: false,
        error: "当前 Agent 尚未就绪或暂不支持中途纠偏",
      };
    }

    const settings = this.getSettings();
    const hydratedNotes = settings.autoHydrateWikilinks
      ? await hydrateWikilinks(
          this.vault,
          text,
          filePath,
          settings.maxHydratedCharsPerNote,
          settings.maxHydratedTotalChars
        )
      : [];
    const steerImages = await extractImageAttachments(
      this.vault,
      text,
      filePath
    );

    let enrichedPrompt = text;
    if (hydratedNotes.length > 0) {
      const refs = hydratedNotes
        .map(
          (n) =>
            `--- ${n.filePath}${n.heading ? `#${n.heading}` : ""} ---\n${n.content}`
        )
        .join("\n\n");
      enrichedPrompt = `${text}\n\n[Referenced Notes]\n${refs}`;
    }

    if (run.abortController.signal.aborted || this.runs.get(run.receiptKey) !== run) {
      return { ok: false, error: "Agent 任务已结束" };
    }
    let resolvePendingSteer!: () => void;
    const prevPending = run.pendingSteerPromise;
    const currentSteerPromise = new Promise<void>((r) => {
      resolvePendingSteer = r;
    });
    run.pendingSteerPromise = prevPending
      ? prevPending.then(() => currentSteerPromise)
      : currentSteerPromise;

    try {
      const res = await controller.steer(enrichedPrompt, steerImages);
      if (!res.accepted) {
        return { ok: false, error: "Agent 当前已接近完成，未能注入纠偏" };
      }

      const ts = formatTimestamp();
      const record: SteerRecord = {
        text,
        timestamp: ts,
        mode: res.mode,
      };
      run.steers.push(record);
      run.statusText =
        res.mode === "native"
          ? t("notice.steerStatusNative", { n: run.steers.length })
          : t("notice.steerStatusRedirect", { n: run.steers.length });

      if (commitDraft) {
        await this.vault.process(filePath, (latest) => {
          const liveDraft = findDraftZone(latest);
          const expectedGate =
            commitDraft.expectedGateTarget ?? commitDraft.nextDefaultTarget;
          const liveGate = liveDraft
            ? liveDraft.targets.map((h) => "@" + h).join(" ")
            : "";
          const shouldResetDraft = Boolean(
            liveDraft &&
              liveDraft.checked &&
              liveGate === expectedGate &&
              liveDraft.draftText.trim() === text.trim()
          );
          return commitSteerTurnAndResetDraft({
            markdown: latest,
            turnSeq: run.filePath === filePath ? run.turnSeq ?? 1 : undefined,
            steerIndex: run.steers.length,
            steerText: text,
            senderHandle: commitDraft.senderHandle ?? "@me",
            mode: res.mode,
            nextDefaultTarget: commitDraft.nextDefaultTarget,
            replaceDraftZone: shouldResetDraft,
            receiptKey: commitDraft.receiptKey,
            timestamp: ts,
          });
        });
        this.hooks.onDocumentCommitted?.(filePath, "steer");
      }

      this.emitProgress(run);
      return { ok: true, mode: res.mode };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    } finally {
      resolvePendingSteer();
    }
  }

  /**
   * Scans a single Markdown file and dispatches all newly confirmed triggers.
   * Holds the per-file scan lock ONLY during the fast scan phase so mid-turn Steering
   * from the new bottom `## @me` draft zone never deadlocks against an in-flight turn.
   */
  async processFile(filePath: string): Promise<number> {
    const settings = this.getSettings();
    if (settings.paused) return 0;
    if (this.device().role === "client") return 0;
    if (filePath === settings.inboxPath) return 0;

    this.activeProcessCount++;
    try {
      const triggers = await this.withFileLock(filePath, async () => {
        if (!(await this.vault.exists(filePath))) return [] as ParsedTrigger[];
        const content = await this.vault.read(filePath);
        this.contacts.upsertFromDocument(filePath, content);

        const scanned = scanTriggers(content, {
          filePath,
          autoTriggerHiddenComments: settings.autoTriggerHiddenComments,
          knownHandles: this.contacts.getKnownHandlesSet(),
        }).filter((tr) => !this.receipts.hasProcessedOrRunning(tr.receiptKey));

        // Settle cross-device `confirmed_done` decisions (e.g. confirmed on Mobile) into THIS host's local QueueStore
        const confirmedDoneActions = findConfirmedDoneActionsToSettle(content);
        const settledConfirmActionIds: Array<{ actionId: string; jobId: string }> = [];
        for (const act of confirmedDoneActions) {
          if (!act.jobId) continue;
          const ownedJob = this.queueStore.getJob(act.jobId);
          if (ownedJob && ownedJob.hostId === this.device().hostId) {
            await this.queueStore.updateJob(act.jobId, (j) => {
              j.stage = "done";
              j.error = undefined;
            });
            await this.receipts.markDone(act.jobId);
            settledConfirmActionIds.push({ actionId: act.actionId, jobId: act.jobId });
          }
        }
        if (settledConfirmActionIds.length > 0) {
          await this.vault.process(filePath, (doc) => {
            let next = doc;
            for (const s of settledConfirmActionIds) {
              next = markPendingActionSettled(next, s.actionId, s.jobId);
            }
            return next;
          });
        }

        // Also collect user-approved / explicitly retried pending actions (supports cross-device
        // Mobile-to-Desktop approvals synced via Markdown with deterministic at-most-once receipts!).
        // Strictly enforce one-attempt-per-actionId against durable QueueStore + ReceiptStore so
        // stale iCloud-replayed `state=approved` documents NEVER re-execute a failed/completed action!
        const approvedActions = findApprovedActionsToExecute(content);
        const staleActionsToHeal: Array<{
          actionId: string;
          execKey: string;
          succeeded: boolean;
        }> = [];
        for (const act of approvedActions) {
          const execKey = hashReceipt("action-exec", filePath, act.actionId);
          const existingReceipt = this.receipts.get(execKey);
          const existingJob = this.queueStore.getJob(execKey);
          const consumed = this.queueStore.getConsumedAction(act.actionId);
          if (existingReceipt || existingJob || consumed) {
            const succeeded =
              consumed?.outcome === "done" ||
              existingJob?.stage === "done" ||
              existingReceipt?.stage === "done";
            const settled =
              consumed?.outcome === "done" ||
              consumed?.outcome === "failed" ||
              consumed?.outcome === "cancelled" ||
              existingReceipt?.stage === "done" ||
              existingReceipt?.stage === "error";
            if (settled) {
              staleActionsToHeal.push({
                actionId: act.actionId,
                execKey,
                succeeded,
              });
            }
            continue;
          }
          scanned.push({
            kind:
              act.reason === "needs_reconcile"
                ? "inline-checkbox"
                : act.returning
                  ? "auto-return"
                  : "auto-relay",
            lineIndex: act.lineIndex,
            rawLine: "",
            targets: [act.target],
            prompt: act.prompt || "请继续处理任务并给出结论。",
            destination: act.destination,
            contextSnippet: "",
            currentHeading: `Approved Action ${act.actionId}`,
            senderHandle: act.senderHandle ?? "@me",
            // On explicit `max_hops` continuation, reset hop to 0 so the user gets a fresh hop window
            hop: act.reason === "max_hops" ? 0 : act.hop,
            receiptKey: execKey,
            chainId: act.chainId,
            actionId: act.actionId,
            reconciledJobId:
              act.reason === "needs_reconcile" ? act.jobId : undefined,
            bypassRelayGates: true,
          });
        }
        if (staleActionsToHeal.length > 0) {
          await this.vault.process(filePath, (doc) => {
            let next = doc;
            for (const s of staleActionsToHeal) {
              next = s.succeeded
                ? markPendingActionExecuted(next, s.actionId, s.execKey)
                : markPendingActionFailed(next, s.actionId, s.execKey);
            }
            return next;
          });
        }

        return scanned;
      });

      let dispatched = 0;
      for (const trigger of triggers) {
        if (this.receipts.hasProcessedOrRunning(trigger.receiptKey)) continue;

        // Route confirmed bottom `## @me` drafts on an active file straight to mid-turn Steering
        // Match across ALL active runs for `filePath` so steering the 2nd concurrent Room member works cleanly!
        const draftDecision = planDraftDispatch(
          trigger,
          this.runs.getActiveRunsAffectingFile(filePath)
        );
        if (draftDecision.action === "steer") {
          const steered = await this.dispatchDraftSteer(
            filePath,
            trigger,
            draftDecision.run
          );
          if (steered) dispatched++;
          continue;
        }

        const ok = await this.dispatchTrigger(filePath, trigger);
        if (ok) dispatched++;
      }
      return dispatched;
    } finally {
      this.activeProcessCount = Math.max(0, this.activeProcessCount - 1);
      this.checkEngineIdle();
    }
  }

  /**
   * Scans the entire Vault (e.g., on desktop startup after mobile iCloud sync).
   */
  async processAllPendingFiles(opts?: { skipRebuild?: boolean }): Promise<number> {
    const settings = this.getSettings();
    if (settings.paused) return 0;
    if (this.device().role === "client") return 0;
    if (!opts?.skipRebuild) {
      await this.contacts.rebuildFromVault(this.vault);
    }
    const files = await this.vault.listMarkdownFiles();
    let total = 0;
    for (const f of files) {
      if (f.path === settings.inboxPath || f.size > 2_000_000) continue;
      total += await this.processFile(f.path);
    }
    return total;
  }

  private async dispatchDraftSteer(
    filePath: string,
    trigger: ParsedTrigger,
    expectedRun: ActiveRunState
  ): Promise<boolean> {
    const claimed = await this.receipts.claim(
      trigger.receiptKey,
      filePath,
      trigger.targets
    );
    if (!claimed) return false;

    try {
      // Preserve the actual bottom gate targets on disk (e.g. `@Alpha @Beta @Gamma` in a Room)
      // even when `trigger.targets` was narrowed by an explicit `@Alpha` mention in the draft body.
      const gateHandles = trigger.rawLine ? extractHandles(trigger.rawLine) : [];
      const gateTarget =
        gateHandles.length > 0
          ? gateHandles.map((h) => `@${h}`).join(" ")
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ");
      const res = await this.steerFile(filePath, trigger.prompt, {
        expectedRun,
        nextDefaultTarget: gateTarget,
        expectedGateTarget: gateTarget,
        receiptKey: trigger.receiptKey,
        senderHandle: trigger.senderHandle,
      });
      if (res.ok) {
        await this.receipts.markDone(trigger.receiptKey);
        const modeLabel =
          res.mode === "native"
            ? t("notice.steerNativeSent")
            : t("notice.steerRedirectSent");
        this.hooks.onNotice?.(`🧭 ${modeLabel}`);
        return true;
      }

      await this.receipts.markError(
        trigger.receiptKey,
        res.error ?? "steer failed"
      );
      await this.vault.process(filePath, (latest) => {
        const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
        if (idx === -1) return latest;
        const lines = latest.split(/\r?\n/);
        lines[idx] = lines[idx].replace(/\[[xX]\]/, "[ ]");
        return lines.join("\n");
      });
      this.hooks.onNotice?.(
        t("notice.steerFailed", { error: res.error ?? "retry" })
      );
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.receipts.markError(trigger.receiptKey, msg);
      throw err;
    }
  }

  private async resolveOwnedTargets(
    trigger: ParsedTrigger
  ): Promise<{ ownedTargets: ResolvedLocalTarget[]; skippedByHost: boolean }> {
    const settings = this.getSettings();
    const device = this.device();
    const ownedTargets: ResolvedLocalTarget[] = [];
    let skippedByHost = false;

    for (const rawTarget of trigger.targets) {
      if (this.contacts.isConflicted(rawTarget)) {
        ownedTargets.push({ rawTarget, backfillHost: false });
        continue;
      }
      const contact = this.contacts.resolve(rawTarget);
      if (!contact) {
        if (!settings.defaultHostId || settings.defaultHostId === device.hostId) {
          ownedTargets.push({ rawTarget, backfillHost: false });
        } else {
          skippedByHost = true;
        }
        continue;
      }

      const adapter = this.adapters[contact.provider];
      let hasLocalThread: boolean | undefined;
      if (
        !contact.hostId &&
        !contact.host &&
        contact.threadId &&
        adapter?.hasLocalThread
      ) {
        hasLocalThread = await adapter
          .hasLocalThread(contact.threadId)
          .catch(() => false);
      }

      const decision = evaluateHostOwnership({
        device,
        defaultHostId: settings.defaultHostId,
        knownHosts: settings.knownHosts,
        targetHostId: contact.hostId,
        targetHostName: contact.host,
        targetThreadId: contact.threadId || undefined,
        hasLocalThread,
      });

      if (decision.action === "run") {
        ownedTargets.push({
          rawTarget,
          backfillHost: Boolean(decision.backfillHost),
        });
      } else {
        skippedByHost = true;
      }
    }

    return { ownedTargets, skippedByHost };
  }

  /**
   * Flat, non-recursive chain pump: runs an initial trigger and any resulting next-hop
   * relays sequentially via an iterative queue (O(1) stack depth even across 500+ hops),
   * guaranteeing each Agent session lock is released BEFORE the next hop is dispatched.
   */
  private async dispatchTrigger(
    initialSourcePath: string,
    initialTrigger: ParsedTrigger,
    opts?: { resumeCommittedTurnSeq?: number }
  ): Promise<boolean> {
    this.activeChainCount++;
    try {
      const rootChainId =
        initialTrigger.chainId ??
        createScopedId("c", initialSourcePath, initialTrigger.receiptKey);
      const chainSeen = this.queueStore.getChainSeenSet(rootChainId);
      const pending: Array<{
        sourcePath: string;
        trigger: ParsedTrigger;
        resumeCommittedTurnSeq?: number;
      }> = [
        {
          sourcePath: initialSourcePath,
          trigger: initialTrigger,
          resumeCommittedTurnSeq: opts?.resumeCommittedTurnSeq,
        },
      ];
      let rootOk = false;
      let isRoot = true;

      while (pending.length > 0) {
        const next = pending.shift()!;
        const activeChainId = next.trigger.chainId ?? rootChainId;
        if (
          this.scheduler.isChainCancelled(activeChainId) ||
          this.queueStore.isChainCancelled(activeChainId)
        ) {
          if (isRoot) rootOk = false;
          break;
        }
        const step = await this.dispatchSingleTrigger(
          next.sourcePath,
          next.trigger,
          chainSeen,
          next.resumeCommittedTurnSeq !== undefined
            ? { committedTurnSeq: next.resumeCommittedTurnSeq }
            : undefined
        );
        if (isRoot) {
          rootOk = step.ok;
          isRoot = false;
        }
        for (const hop of step.nextHops) {
          pending.push(hop);
        }
      }

      return rootOk;
    } finally {
      this.activeChainCount = Math.max(0, this.activeChainCount - 1);
      this.checkEngineIdle();
    }
  }

  /**
   * Dispatches a single confirmed trigger to one or more target @handles owned by THIS host,
   * executing each target inside its canonical `SessionScheduler` lane and returning any
   * planned next-hop triggers AFTER all session locks for this hop have been released.
   */
  private async dispatchSingleTrigger(
    sourcePath: string,
    trigger: ParsedTrigger,
    chain: Set<string>,
    resumeOpts?: { committedTurnSeq?: number }
  ): Promise<{
    ok: boolean;
    nextHops: Array<{ sourcePath: string; trigger: ParsedTrigger }>;
  }> {
    const settings = this.getSettings();
    const device = this.device();
    if (device.role === "client" || settings.paused) {
      return { ok: false, nextHops: [] };
    }
    const configuredMaxHops = settings.defaultAutoRelayMaxHops;
    const hasConfiguredHopLimit =
      Number.isFinite(configuredMaxHops) && configuredMaxHops > 0;
    if (
      !trigger.bypassRelayGates &&
      (trigger.kind === "auto-return" || trigger.kind === "auto-relay") &&
      (!settings.autoRelayEnabled ||
        (hasConfiguredHopLimit && trigger.hop > configuredMaxHops))
    ) {
      return { ok: false, nextHops: [] };
    }

    const { ownedTargets, skippedByHost } = await this.resolveOwnedTargets(trigger);
    if (ownedTargets.length === 0 && skippedByHost) {
      return { ok: false, nextHops: [] };
    }

    const claimed = await this.receipts.claim(
      trigger.receiptKey,
      sourcePath,
      trigger.targets
    );
    if (!claimed) return { ok: false, nextHops: [] };

    let receiptSettled = false;
    try {
      const sourceContent = await this.vault.read(sourcePath);
      const sourceMeta = splitFrontmatter(sourceContent).data;
      const isSourceThread = sourceMeta.type === "agent-thread";
      const isSourceRoom = sourceMeta.type === "agent-room";
      const sourceOwnerHandle =
        isSourceThread && typeof sourceMeta.handle === "string"
          ? sourceMeta.handle
          : undefined;

      const destSpec = trigger.destination
        ? parseDestinationSpec(trigger.destination)
        : undefined;

      const hydratedNotes = settings.autoHydrateWikilinks
        ? await hydrateWikilinks(
            this.vault,
            trigger.prompt,
            sourcePath,
            settings.maxHydratedCharsPerNote,
            settings.maxHydratedTotalChars
          )
        : [];
      const imageAttachments = await extractImageAttachments(
        this.vault,
        trigger.prompt,
        sourcePath
      );

      if (trigger.relayBackToHandle && trigger.contextSnippet) {
        const embedNotes = await hydrateWikilinks(
          this.vault,
          trigger.contextSnippet,
          sourcePath,
          settings.maxHydratedCharsPerNote,
          settings.maxHydratedTotalChars
        );
        for (const n of embedNotes) {
          if (!hydratedNotes.some((x) => x.link === n.link)) {
            hydratedNotes.push(n);
          }
        }
      }

      const isDirectThreadDraft =
        isSourceThread &&
        trigger.kind === "draft-gate" &&
        Boolean(sourceOwnerHandle) &&
        trigger.targets.some(
          (tgt) => tgt.toLowerCase() === sourceOwnerHandle!.toLowerCase()
        );
      const isDirectRoomDraft = isSourceRoom && trigger.kind === "draft-gate";
      const defaultNextTarget = isDirectRoomDraft
        ? Array.isArray(sourceMeta.participants) &&
          sourceMeta.participants.length > 0
          ? sourceMeta.participants.map((p) => `@${p}`).join(" ")
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ")
        : sourceOwnerHandle
          ? `@${sourceOwnerHandle}`
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ");

      const chainId =
        trigger.chainId ?? createScopedId("c", sourcePath, trigger.receiptKey);
      const userMessageId =
        trigger.messageId ??
        createScopedId("m", sourcePath, trigger.receiptKey, "u");

      // Write-ahead persist the job as `queued` BEFORE committing drafts or invoking any adapter!
      // Fail closed if durable persistence throws (e.g. localStorage QuotaExceededError).
      try {
        await this.queueStore.ensureChain({
          chainId,
          hostId: device.hostId,
          goalId: trigger.goalId,
        });
        const existingPersistedJob = this.queueStore.getJob(trigger.receiptKey);
        const persistedTrigger: ParsedTrigger = {
          ...trigger,
          chainId,
          messageId: userMessageId,
        };
        if (!existingPersistedJob || existingPersistedJob.stage !== "queued") {
          await this.queueStore.upsertJob({
            jobId: trigger.receiptKey,
            hostId: device.hostId,
            sourcePath,
            trigger: persistedTrigger,
            chainId,
            messageId: userMessageId,
            goalId: trigger.goalId,
            stage: "queued",
            committedTurnSeq: resumeOpts?.committedTurnSeq,
            createdAt: existingPersistedJob?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
          });
        }
      } catch (persistErr) {
        const pMsg =
          persistErr instanceof Error ? persistErr.message : String(persistErr);
        const userErr = `持久化队列状态失败（存储空间不足或不可写），已中止执行：${pMsg}`;
        await this.receipts.markError(trigger.receiptKey, userErr);
        receiptSettled = true;
        this.hooks.onNotice?.(t("notice.runFailed", { error: userErr }));
        return { ok: false, nextHops: [] };
      }

      // Atomically re-validate and commit confirmed draft (P0-4):
      // if user unchecked or edited the draft between scan and commit, abort cleanly without clobbering it!
      let committedTurnSeq: number | undefined = resumeOpts?.committedTurnSeq;
      if ((isDirectThreadDraft || isDirectRoomDraft) && committedTurnSeq === undefined) {
        let draftStillValid = false;
        await this.vault.process(sourcePath, (doc) => {
          const liveDraft = findDraftZone(doc);
          if (
            !liveDraft ||
            !liveDraft.checked ||
            liveDraft.draftText !== trigger.prompt
          ) {
            return doc;
          }
          draftStillValid = true;
          const res = commitUserTurnAndResetDraft({
            markdown: doc,
            userPrompt: trigger.prompt,
            senderHandle: trigger.senderHandle,
            nextDefaultTarget: defaultNextTarget,
            receiptKey: trigger.receiptKey,
            messageId: userMessageId,
            hop: trigger.hop,
          });
          committedTurnSeq = res.turnSeq;
          return res.updatedMarkdown;
        });

        if (!draftStillValid) {
          await this.queueStore.deleteJob(trigger.receiptKey);
          await this.receipts.clearKey(trigger.receiptKey);
          receiptSettled = true;
          return { ok: false, nextHops: [] };
        }
        await this.queueStore.updateJob(trigger.receiptKey, (j) => {
          j.committedTurnSeq = committedTurnSeq;
        });
        this.hooks.onDocumentCommitted?.(sourcePath, "user");
      } else if (isSourceThread || isSourceRoom) {
        await this.vault.process(sourcePath, (doc) =>
          updateFrontmatter(doc, { status: "running", updated: formatTimestamp() })
        );
      }

      const embedsToInsert: string[] = [];
      const autoRelaysToFollow: PlannedRelayHop[] = [];
      const blockedActionsToWrite: Array<{
        reason: PendingActionReason;
        hop: PlannedRelayHop;
      }> = [];
      const committedReplies: PersistedCommittedReply[] = [];
      let anyWaitingApproval = false;
      let spokenRoomReplies = 0;
      let silentRoomReplies = 0;
      let cancelledTargets = 0;
      const errors: string[] = [];
      const ownedTargetHandles = ownedTargets.map((o) => o.rawTarget);

      // Run independent Agent sessions concurrently via SessionScheduler, strictly serializing
      // turns targeting the same underlying Agent session across Rooms and 1-on-1 Threads.
      let writes = Promise.resolve();
      const execute = async (tIdx: number): Promise<void> => {
        const { rawTarget, backfillHost } = ownedTargets[tIdx];
        if (this.contacts.isConflicted(rawTarget)) {
          errors.push(`通讯录存在重名冲突 @${rawTarget}，请先修正重复的 handle 字段。`);
          return;
        }

        const initialContact = this.contacts.resolve(rawTarget);
        if (!initialContact) {
          errors.push(`通讯录中未找到 @${rawTarget}。`);
          return;
        }

        const adapter = this.adapters[initialContact.provider];
        if (!adapter) {
          errors.push(`未注册平台适配器：${initialContact.provider}`);
          return;
        }

        const runKey =
          ownedTargets.length === 1
            ? trigger.receiptKey
            : `${trigger.receiptKey}:${rawTarget}`;
        const initialSessionKey = computeSessionKey(initialContact);
        const runId = createScopedId("r", chainId, runKey, Date.now(), tIdx);
        const assistantMessageId = createScopedId(
          "m",
          chainId,
          runKey,
          initialContact.handle,
          "a"
        );

        try {
          await this.scheduler.enqueue(
            {
              jobId: runId,
              sessionKey: initialSessionKey,
              chainId,
              goalId: trigger.goalId,
              receiptKey: runKey,
              filePath: sourcePath,
              targetHandle: initialContact.handle,
              targetFilePath: !initialContact.isBuiltin
                ? initialContact.filePath
                : undefined,
              targetThreadId: initialContact.threadId || undefined,
              enqueuedAt: Date.now(),
            },
            async () => {
              // Re-resolve contact AFTER acquiring the canonical session lock (SessionScheduler's
              // `resolveLiveKey` hook already re-routed us if the contact was rebound while queued).
              const contact = this.contacts.resolve(rawTarget) ?? initialContact;
              const liveSessionKey = this.scheduler.resolveSessionKey(
                computeSessionKey(contact)
              );
              const abortController = new AbortController();

              const runState: ActiveRunState = {
                runId,
                chainId,
                goalId: trigger.goalId,
                sessionKey: liveSessionKey,
                filePath: sourcePath,
                receiptKey: runKey,
                targetHandle: contact.handle,
                targetFilePath: !contact.isBuiltin ? contact.filePath : undefined,
                targetThreadId: contact.threadId || undefined,
                provider: contact.provider,
                startedAt: Date.now(),
                stage: "starting",
                statusText: t("notice.connecting", {
                  handle: contact.handle,
                  provider: contact.provider,
                }),
                abortController,
                turnSeq: committedTurnSeq,
                steers: [],
              };
              this.runs.register(runState);

              try {
                let forkSeedContext: string | undefined;
                const needsMarkdownSeed =
                  (contact.provider === "agy" && contact.appSource === "desktop-app") ||
                  (!contact.threadId && Boolean(contact.forkedFrom));
                if (
                  needsMarkdownSeed &&
                  contact.filePath &&
                  (await this.vault.exists(contact.filePath))
                ) {
                  const hist = await this.vault.read(contact.filePath);
                  forkSeedContext = buildForkSeedExcerpt(hist, 8000);
                }

                const isSameThreadDoc =
                  isSourceThread &&
                  !contact.isBuiltin &&
                  contact.filePath === sourcePath &&
                  (trigger.kind === "draft-gate" || Boolean(trigger.actionId));

                const isInlineOrDelegation = !isSameThreadDoc && !isSourceRoom;
                const customArtifactsDir =
                  contact.artifactsDir ||
                  (isSameThreadDoc &&
                  typeof sourceMeta.artifacts_dir === "string" &&
                  sourceMeta.artifacts_dir.trim()
                    ? sourceMeta.artifacts_dir.trim().replace(/^\/+|\/+$/g, "")
                    : undefined);
                const effectiveArtifactsDir =
                  customArtifactsDir ||
                  (settings.artifactsFolder
                    ? `${settings.artifactsFolder.replace(/\/+$/, "")}/${contact.handle}`
                    : undefined);

                const expectedEnvelopeHash =
                  computeEnvelopeBootstrapHash(effectiveArtifactsDir);
                const envelopeMode: EnvelopeMode = isSameThreadDoc
                  ? !forkSeedContext &&
                    trigger.senderHandle === "@me" &&
                    (trigger.hop ?? 0) === 0 &&
                    sourceMeta.envelope_hash === expectedEnvelopeHash
                    ? "lean"
                    : "bootstrap"
                  : isSourceRoom
                    ? "room"
                    : "inline";

                const roomParticipants =
                  isSourceRoom && Array.isArray(sourceMeta.participants)
                    ? sourceMeta.participants.map((p) => String(p))
                    : undefined;

                const { allowSilent, roomTriggerReason } = planRoomTargetContext({
                  isSourceRoom,
                  triggerKind: trigger.kind,
                  triggerPrompt: trigger.prompt,
                  ownedTargetHandles,
                  contactHandle: contact.handle,
                });

                const roomMissedContext = isSourceRoom
                  ? extractMissedRoomContext(
                      await this.vault.read(sourcePath),
                      contact.handle,
                      committedTurnSeq,
                      { excludeBody: trigger.contextSnippet }
                    ) || undefined
                  : undefined;

                const envelope = buildAgentEnvelope({
                  userPrompt: trigger.prompt,
                  senderHandle: trigger.senderHandle,
                  targetHandle: contact.handle,
                  targetRole: contact.description || undefined,
                  sourcePath,
                  currentHeading: trigger.currentHeading,
                  contextSnippet: trigger.contextSnippet,
                  hydratedNotes,
                  contactsRoster: this.contacts.listAll(false),
                  isInlineMention: isInlineOrDelegation,
                  mode: envelopeMode,
                  messageId: userMessageId,
                  roomParticipants,
                  roomTriggerReason,
                  roomMissedContext,
                  allowSilent,
                  hop: trigger.hop,
                  maxHops: settings.defaultAutoRelayMaxHops,
                  forkSeedContext,
                  artifactsDir: effectiveArtifactsDir,
                });

                const permissionMode =
                  trigger.kind === "draft-gate"
                    ? settings.defaultThreadPermission ?? settings.permissionMode
                    : settings.inlineMentionPermission ?? settings.permissionMode;

                if (
                  abortController.signal.aborted ||
                  this.scheduler.isChainCancelled(chainId)
                ) {
                  throw new SchedulerCancelledError(
                    this.scheduler.isChainCancelled(chainId) ? "chain" : "job",
                    "Run cancelled before adapter invocation"
                  );
                }

                // Write-ahead mark `executing` BEFORE invoking the external adapter.
                // Fail closed if persistence fails (e.g. QuotaExceededError): NEVER invoke
                // the adapter when `executing` cannot be durably persisted!
                try {
                  await this.queueStore.updateJob(trigger.receiptKey, (j) => {
                    j.stage = "executing";
                    j.invokedTargets = Array.from(
                      new Set([...(j.invokedTargets ?? []), contact.handle])
                    );
                  });
                } catch (persistErr) {
                  const pMsg =
                    persistErr instanceof Error
                      ? persistErr.message
                      : String(persistErr);
                  throw new Error(
                    `持久化执行前状态失败（存储异常），已禁止调用外部 Agent 以防重复执行：${pMsg}`
                  );
                }

                let result;
                try {
                  result = await adapter.sendTurn({
                    threadId:
                      contact.provider === "agy" && contact.appSource === "desktop-app"
                        ? undefined
                        : contact.threadId || undefined,
                    prompt: envelope,
                    cwd: this.vault.getVaultRootPath(),
                    vaultPath: this.vault.getVaultRootPath(),
                    permissionMode,
                    model: getProviderModel(settings, contact.provider),
                    images: imageAttachments,
                    appSource: contact.appSource,
                    forkSeedContext,
                    signal: abortController.signal,
                    onSteerReady: (controller) => {
                      runState.steerController = controller;
                      this.emitProgress(runState);
                    },
                    onProgress: (ev) => {
                      runState.stage = ev.stage;
                      runState.statusText = ev.message;
                      this.emitProgress(runState);
                    },
                  });
                } catch (sendErr) {
                  const errText =
                    sendErr instanceof Error ? sendErr.message : String(sendErr);
                  const isCrossAppAgy =
                    contact.provider === "agy" &&
                    Boolean(contact.threadId) &&
                    /belongs to another app|cannot be loaded or resumed here/i.test(
                      errText
                    );
                  if (!isCrossAppAgy || abortController.signal.aborted) {
                    throw sendErr;
                  }

                  // Self-heal Desktop-App-owned Antigravity sessions (even if mislabeled `app_source: cli`):
                  // seed recent Markdown context and fork cleanly onto a new CLI ACP session.
                  let retrySeed = forkSeedContext;
                  if (
                    !retrySeed &&
                    contact.filePath &&
                    (await this.vault.exists(contact.filePath))
                  ) {
                    const hist = await this.vault.read(contact.filePath);
                    retrySeed = buildForkSeedExcerpt(hist, 8000);
                  }
                  const forkEnvelope = buildAgentEnvelope({
                    userPrompt: trigger.prompt,
                    senderHandle: trigger.senderHandle,
                    targetHandle: contact.handle,
                    targetRole: contact.description || undefined,
                    sourcePath,
                    currentHeading: trigger.currentHeading,
                    contextSnippet: trigger.contextSnippet,
                    hydratedNotes,
                    contactsRoster: this.contacts.listAll(false),
                    isInlineMention: isInlineOrDelegation,
                    mode: isSameThreadDoc ? "bootstrap" : envelopeMode,
                    messageId: userMessageId,
                    roomParticipants,
                    roomTriggerReason,
                    roomMissedContext,
                    allowSilent,
                    hop: trigger.hop,
                    maxHops: settings.defaultAutoRelayMaxHops,
                    forkSeedContext: retrySeed,
                    artifactsDir: effectiveArtifactsDir,
                  });
                  runState.statusText = `检测到 @${contact.handle} 为桌面端会话，正自动续建 CLI 会话...`;
                  this.emitProgress(runState);

                  result = await adapter.sendTurn({
                    threadId: undefined,
                    prompt: forkEnvelope,
                    cwd: this.vault.getVaultRootPath(),
                    vaultPath: this.vault.getVaultRootPath(),
                    permissionMode,
                    model: getProviderModel(settings, contact.provider),
                    images: imageAttachments,
                    appSource: "desktop-app",
                    forkSeedContext: retrySeed,
                    signal: abortController.signal,
                    onSteerReady: (controller) => {
                      runState.steerController = controller;
                      this.emitProgress(runState);
                    },
                    onProgress: (ev) => {
                      runState.stage = ev.stage;
                      runState.statusText = ev.message;
                      this.emitProgress(runState);
                    },
                  });
                  result = {
                    ...result,
                    forkedFrom: contact.threadId,
                  };
                }

                // Guard against late adapter results when the run or chain was cancelled
                // (including adapters that ignore AbortSignal and still resolve normally).
                if (
                  abortController.signal.aborted ||
                  this.scheduler.isChainCancelled(chainId)
                ) {
                  throw new SchedulerCancelledError(
                    this.scheduler.isChainCancelled(chainId) ? "chain" : "job",
                    "Run cancelled before reply commit"
                  );
                }

                // Migrate session lock atomically when a brand-new or forked `threadId` is bound
                // so any concurrently arriving requests on the new key share the EXACT same lane!
                if (result.threadId) {
                  const boundSessionKey = computeSessionKey({
                    ...contact,
                    threadId: result.threadId,
                  });
                  if (boundSessionKey !== liveSessionKey) {
                    this.scheduler.aliasSessionKey(liveSessionKey, boundSessionKey);
                    runState.sessionKey = boundSessionKey;
                    runState.targetThreadId = result.threadId;
                  }
                }

                // Persist verified adapter result BEFORE Markdown write-back (Crash Window #2A):
                // if we crash before writing to Markdown, restart commits this result directly
                // without ever re-invoking the adapter!
                if (!(isSourceRoom && allowSilent && isSilentRoomReply(result.replyText))) {
                  const pendingRecord: PersistedPendingCommit = {
                    rawTarget,
                    backfillHost,
                    assistantMessageId,
                    result,
                    committed: false,
                  };
                  await this.queueStore.updateJob(trigger.receiptKey, (j) => {
                    const list = j.pendingCommits ?? [];
                    if (!list.some((p) => p.assistantMessageId === assistantMessageId)) {
                      list.push(pendingRecord);
                    }
                    j.pendingCommits = list;
                  });
                }

                // Honor explicit `[AP_SILENT]` opt-out on Room broadcasts:
                // skip visible reply / Inbox notice / auto-relay, record a hidden read watermark instead.
                if (isSourceRoom && allowSilent && isSilentRoomReply(result.replyText)) {
                  silentRoomReplies++;
                  const silentWrite = writes.then(() =>
                    this.replyWriter.commitRoomSilentRead({
                      sourcePath,
                      contact,
                      result,
                      turnSeq: committedTurnSeq,
                      defaultNextTarget,
                    })
                  );
                  writes = silentWrite.then(
                    () => undefined,
                    () => undefined
                  );
                  await silentWrite;

                  const refreshedPath =
                    !contact.isBuiltin && contact.filePath ? contact.filePath : sourcePath;
                  if (await this.vault.exists(refreshedPath)) {
                    this.contacts.upsertFromDocument(
                      refreshedPath,
                      await this.vault.read(refreshedPath)
                    );
                    this.hooks.onRegistryUpdated?.();
                  }
                  return;
                }

                const hydratedPaths = [
                  ...hydratedNotes.map(
                    (n) => `${n.filePath}${n.heading ? `#${n.heading}` : ""}`
                  ),
                  ...imageAttachments.map((img) => `🖼 ${img.filePath}`),
                ];

                // Plan downstream cross-agent delegations and bounded automatic return (pure RelayPlanner)
                const relayPlan = planNextRelayHops({
                  replyText: result.replyText,
                  contactHandle: contact.handle,
                  contactFilePath: contact.filePath,
                  senderHandle: trigger.senderHandle,
                  sourcePath,
                  isSourceRoom,
                  roomParticipants,
                  triggerKind: trigger.kind,
                  triggerHop: trigger.hop,
                  autoRelayEnabled: settings.autoRelayEnabled !== false,
                  maxHops: settings.defaultAutoRelayMaxHops,
                  knownHandles: this.contacts.getKnownHandlesSet(),
                  resolveCanonicalHandle: (rawHandle) =>
                    this.contacts.resolve(rawHandle)?.handle,
                });
                autoRelaysToFollow.push(...relayPlan.relays);
                if (relayPlan.anyWaitingApproval) {
                  anyWaitingApproval = true;
                  for (const blocked of relayPlan.blockedRelays) {
                    blockedActionsToWrite.push({
                      reason: relayPlan.waitingReason ?? "manual_approval",
                      hop: blocked,
                    });
                  }
                }

                const isActive = this.vault.getActiveFilePath() === sourcePath;
                const finalDocStatus: ThreadStatus = anyWaitingApproval
                  ? "waiting"
                  : isActive
                    ? "idle"
                    : "unread";

                // Ensure any in-flight mid-turn Steering commit finishes writing BEFORE appending the reply
                if (runState.pendingSteerPromise) {
                  await runState.pendingSteerPromise;
                }

                const commitCtx = {
                  sourcePath,
                  trigger,
                  contact,
                  result,
                  hydratedPaths,
                  steers: runState.steers,
                  committedTurnSeq,
                  userMessageId,
                  assistantMessageId,
                  defaultNextTarget,
                  finalDocStatus,
                  backfillHost,
                  envelopeHash: isSameThreadDoc ? expectedEnvelopeHash : undefined,
                  device,
                  destSpec,
                  isLastTarget: tIdx === ownedTargets.length - 1,
                };

                if (isSameThreadDoc) {
                  await this.replyWriter.commitThreadReply(commitCtx);
                  this.hooks.onDocumentCommitted?.(sourcePath, "reply");
                } else if (
                  isSourceRoom &&
                  (trigger.kind === "draft-gate" ||
                    trigger.kind === "auto-relay" ||
                    trigger.kind === "auto-return" ||
                    Boolean(trigger.actionId))
                ) {
                  spokenRoomReplies++;
                  const write = writes.then(() =>
                    this.replyWriter.commitRoomReply({
                      ...commitCtx,
                      finalDocStatus: anyWaitingApproval
                        ? "waiting"
                        : finalDocStatus,
                    })
                  );
                  writes = write.then(
                    () => undefined,
                    () => undefined
                  );
                  await write;
                  this.hooks.onDocumentCommitted?.(sourcePath, "reply");
                } else {
                  const { embedLine, wroteToDestination } =
                    await this.replyWriter.commitInlineReply(commitCtx);
                  if (!wroteToDestination && trigger.kind !== "auto-return") {
                    embedsToInsert.push(embedLine);
                  }
                }

                committedReplies.push({
                  targetHandle: contact.handle,
                  contactFilePath: contact.filePath,
                  replyText: result.replyText,
                  assistantMessageId,
                });
                await this.queueStore.updateJob(trigger.receiptKey, (j) => {
                  const pc = j.pendingCommits?.find(
                    (p) => p.assistantMessageId === assistantMessageId
                  );
                  if (pc) pc.committed = true;
                  j.committedReplies = [...committedReplies];
                });

                // Refresh contact cache from disk BEFORE releasing the session lock so the next
                // queued job in this lane immediately sees the updated `thread_id`.
                const refreshedPath =
                  !contact.isBuiltin && contact.filePath ? contact.filePath : sourcePath;
                if (await this.vault.exists(refreshedPath)) {
                  this.contacts.upsertFromDocument(
                    refreshedPath,
                    await this.vault.read(refreshedPath)
                  );
                  this.hooks.onRegistryUpdated?.();
                }
              } finally {
                this.runs.delete(runKey);
              }
            },
            () => {
              const live = this.contacts.resolve(rawTarget) ?? initialContact;
              return computeSessionKey(live);
            }
          );
        } catch (err) {
          if (err instanceof SchedulerCancelledError) {
            cancelledTargets++;
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`@${initialContact.handle} (${initialContact.provider}): ${msg}`);
        }
      };
      if (isSourceRoom && ownedTargets.length > 1) {
        const lanes = new Map<string, Promise<void>>();
        ownedTargets.forEach(({ rawTarget }, i) => {
          const c = this.contacts.resolve(rawTarget);
          const key = c ? computeSessionKey(c) : rawTarget;
          if (!lanes.has(key)) lanes.set(key, execute(i));
        });
        await Promise.all(lanes.values());
      } else {
        for (let i = 0; i < ownedTargets.length; i++) await execute(i);
      }

      // Write structured actionable pending blocks whenever a handoff was gated by
      // `max_hops` or `manual_approval` so Desktop & Mobile both render explicit controls.
      if (blockedActionsToWrite.length > 0 && errors.length === 0) {
        await this.writeBlockedPendingActions({
          sourcePath,
          receiptKey: trigger.receiptKey,
          chainId,
          isSourceThread,
          isSourceRoom,
          defaultNextTarget,
          blockedActions: blockedActionsToWrite,
        });
      }

      // If every Room participant chose `[AP_SILENT]` with zero errors, settle status back to `idle`
      // so the Room never remains stuck in `status: running`.
      if (
        isSourceRoom &&
        silentRoomReplies > 0 &&
        spokenRoomReplies === 0 &&
        errors.length === 0
      ) {
        await this.vault.process(sourcePath, (latest) =>
          updateFrontmatter(latest, {
            status: "idle",
            updated: formatTimestamp(),
          })
        );
      }

      const lastError = errors.join("\n");
      const settledStatus = anyWaitingApproval ? "waiting"
        : isSourceRoom && this.vault.getActiveFilePath() !== sourcePath ? "unread" : "idle";
      // Stamp inline/delegation source line & embed replies
      const isCrossAgentInThread =
        isSourceThread &&
        Boolean(sourceOwnerHandle) &&
        !trigger.targets.some(
          (tgt) => tgt.toLowerCase() === sourceOwnerHandle!.toLowerCase()
        );
      const isCrossAgentThreadDraft =
        trigger.kind === "draft-gate" && isCrossAgentInThread;
      if (
        trigger.kind !== "draft-gate" ||
        (!isSourceThread && !isSourceRoom) ||
        isCrossAgentInThread
      ) {
        if (embedsToInsert.length > 0 && trigger.rawLine) {
          const relayBackHandle = isCrossAgentInThread && trigger.kind !== "auto-relay"
            ? sourceOwnerHandle
            : undefined;

          await this.vault.process(sourcePath, (latest) => {
            const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
            if (idx === -1) return latest;
            let next = markInlineLineAndEmbed(
              latest,
              idx,
              trigger.receiptKey,
              embedsToInsert.join("\n\n"),
              relayBackHandle
            );
            if (isCrossAgentThreadDraft && sourceOwnerHandle) {
              next = ensureTrailingDraftZone(next, `@${sourceOwnerHandle}`);
            }
            if (isSourceThread || isSourceRoom) {
              next = updateFrontmatter(next, {
                status: settledStatus,
                updated: formatTimestamp(),
              });
            }
            return next;
          });
        } else if (trigger.rawLine && (destSpec || isSourceRoom) && !lastError) {
          await this.vault.process(sourcePath, (latest) => {
            const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
            if (idx === -1) return latest;
            const lines = latest.split(/\r?\n/);
            const clean = lines[idx].replace(/\s*%%\s*ap:running=[^%]+%%/g, "");
            lines[idx] = clean.includes(`ap:done=${trigger.receiptKey}`)
              ? clean
              : `${clean} %% ap:done=${trigger.receiptKey} %%`;
            let next = lines.join("\n");
            if (isCrossAgentThreadDraft && sourceOwnerHandle) {
              next = ensureTrailingDraftZone(next, `@${sourceOwnerHandle}`);
            }
            if (isSourceThread || isSourceRoom) {
              next = updateFrontmatter(next, {
                status: settledStatus,
                updated: formatTimestamp(),
              });
            }
            return next;
          });
        }
      }

      if (
        cancelledTargets > 0 &&
        spokenRoomReplies === 0 &&
        silentRoomReplies === 0 &&
        errors.length === 0
      ) {
        await this.queueStore.updateJob(trigger.receiptKey, (j) => {
          j.stage = "cancelled";
        });
        await this.receipts.markError(trigger.receiptKey, "cancelled");
        receiptSettled = true;
        await this.vault.process(sourcePath, (latest) => {
          let next = trigger.actionId
            ? markPendingActionFailed(latest, trigger.actionId, trigger.receiptKey)
            : latest;
          if (isSourceThread || isSourceRoom) {
            next = updateFrontmatter(next, {
              status: "idle",
              updated: formatTimestamp(),
            });
          }
          return next;
        });
        return { ok: false, nextHops: [] };
      }

      if (lastError) {
        const errMsg = lastError;
        try {
          await this.queueStore.updateJob(trigger.receiptKey, (j) => {
            j.stage = "failed";
            j.error = errMsg;
          });
        } catch {
          // Storage may still be full (e.g. QuotaExceededError); keep receipt settled and surface error.
        }
        await this.receipts.markError(trigger.receiptKey, errMsg);
        receiptSettled = true;
        await this.vault.process(sourcePath, (latest) => {
          // Strictly bind ONE human authorization to AT MOST ONE execution attempt:
          // retire `state=approved|retried` -> `state=failed | done=<key>` so future file scans
          // NEVER auto-retry a failed authorization without a new explicit user decision!
          let next = trigger.actionId
            ? markPendingActionFailed(latest, trigger.actionId, trigger.receiptKey)
            : latest;
          if (committedTurnSeq !== undefined || !trigger.rawLine) {
            next = appendErrorBeforeDraftZone(
              next,
              errMsg,
              defaultNextTarget
            );
          } else {
            const idx = trigger.rawLine ? locateLineIndex(next, trigger.lineIndex, trigger.rawLine) : -1;
            next =
              idx !== -1
                ? appendErrorAfterLine(
                    next,
                    idx,
                    trigger.receiptKey,
                    errMsg,
                    trigger.kind === "draft-gate"
                  )
                : next;
          }
          if (isSourceThread || isSourceRoom) {
            next = updateFrontmatter(next, {
              status: "error",
              updated: formatTimestamp(),
            });
          }
          return next;
        });
        this.hooks.onDocumentCommitted?.(sourcePath, "error");
        await this.inbox.pushNotice({
          uid: hashReceipt("error", sourcePath, trigger.receiptKey),
          title: `执行失败 · ${lastError.slice(0, 32)}`,
          targetPath: sourcePath,
        });
        this.hooks.onNotice?.(t("notice.runFailed", { error: lastError }));
        return { ok: false, nextHops: [] };
      }

      // Persist `reply_committed` BEFORE planning/persisting next hops (Crash Window #3):
      // if we crash before next hops are persisted, restart resumes ONLY next-hop planning!
      await this.queueStore.updateJob(trigger.receiptKey, (j) => {
        j.stage = "reply_committed";
        j.committedReplies = [...committedReplies];
      });

      // Atomically persist ALL next-hop `loopSig`s + next-hop `queued` jobs + parent `done`
      // in ONE single durable save (zero gap between loopSig, next-hop enqueue, and parent completion).
      const nextHops = await this.planAndPersistNextHops({
        relays: autoRelaysToFollow,
        parentReceiptKey: trigger.receiptKey,
        chainId,
        goalId: trigger.goalId,
        chainSeen: chain,
      });
      if (trigger.actionId) {
        await this.vault.process(sourcePath, (doc) =>
          markPendingActionExecuted(doc, trigger.actionId!, trigger.receiptKey)
        );
      }
      // If this was an explicit retry of a `needs_reconcile` job owned by this host,
      // settle the original job to `done` and link it to this retry job for auditability!
      if (trigger.reconciledJobId) {
        const orig = this.queueStore.getJob(trigger.reconciledJobId);
        if (orig && orig.hostId === device.hostId) {
          await this.queueStore.updateJob(trigger.reconciledJobId, (j) => {
            j.stage = "done";
            j.error = undefined;
            j.supersededByJobId = trigger.receiptKey;
          });
          await this.receipts.markDone(trigger.reconciledJobId);
        }
      }
      await this.receipts.markDone(trigger.receiptKey);
      receiptSettled = true;

      return { ok: true, nextHops };
    } catch (fatalErr) {
      if (!receiptSettled) {
        const msg =
          fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
        const currentJob = this.queueStore.getJob(trigger.receiptKey);
        const preserveRecoverableStage =
          currentJob?.stage === "reply_committed" ||
          Boolean(
            currentJob?.stage === "executing" &&
              currentJob.pendingCommits &&
              currentJob.pendingCommits.length > 0
          );
        try {
          if (preserveRecoverableStage) {
            // Preserve `reply_committed` / `pendingCommits` so restart can still resume
            // next-hop planning cleanly instead of overwriting recoverable state with `failed`.
            await this.queueStore.updateJob(trigger.receiptKey, (j) => {
              j.error = msg;
            });
          } else {
            await this.queueStore.updateJob(trigger.receiptKey, (j) => {
              j.stage = "failed";
              j.error = msg;
            });
          }
        } catch {
          // Best-effort error annotation if storage itself threw
        }
        if (!preserveRecoverableStage) {
          await this.receipts.markError(trigger.receiptKey, msg);
        }
      }
      throw fatalErr;
    }
  }

  private async planAndPersistNextHops(opts: {
    relays: readonly PlannedRelayHop[];
    parentReceiptKey: string;
    chainId: string;
    goalId?: string;
    chainSeen: Set<string>;
  }): Promise<Array<{ sourcePath: string; trigger: ParsedTrigger }>> {
    const { relays, parentReceiptKey, chainId, goalId, chainSeen } = opts;
    const device = this.device();
    const plannedDispatches = planRelayDispatches({
      relays,
      parentReceiptKey,
      chainId,
      goalId,
      chainSeen,
    });

    const accepted: Array<{
      autoRelay: PlannedRelayHop;
      nextTrigger: ParsedTrigger;
      lineKey: string;
      loopSig: string;
      requiresLineClaim: boolean;
      job: PersistedQueueJob;
    }> = [];

    for (const planned of plannedDispatches) {
      if (
        !this.getSettings().autoRelayEnabled ||
        this.getSettings().paused ||
        this.scheduler.isChainCancelled(chainId) ||
        this.queueStore.isChainCancelled(chainId)
      ) {
        break;
      }
      const {
        relay: autoRelay,
        nextTrigger,
        lineKey,
        loopSig,
        requiresLineClaim,
      } = planned;
      if (chainSeen.has(loopSig)) continue;
      if (this.receipts.hasProcessedOrRunning(nextTrigger.receiptKey)) continue;
      if (this.queueStore.getJob(nextTrigger.receiptKey)) continue;
      if (!(await this.resolveOwnedTargets(nextTrigger)).ownedTargets.length) continue;

      const raw = autoRelay.line?.trim();
      // Pre-validate that a checkbox delegation line still exists before committing it to the queue
      if (requiresLineClaim && raw) {
        const doc = await this.vault.read(autoRelay.origin);
        const lines = doc.split(/\r?\n/);
        const end = findDraftZone(doc)?.separatorLine ?? lines.length;
        const prefix = lines.slice(0, end).join("\n");
        const anchor = autoRelay.anchor;
        if (!anchor) continue;
        const start = prefix.lastIndexOf(anchor);
        if (start < 0 || (start && prefix[start - 1] !== "\n")) continue;
        const idx = prefix.slice(0, start + anchor.length).split("\n").length - 1;
        if (lines[idx]?.trim() !== raw) continue;
      }

      accepted.push({
        autoRelay,
        nextTrigger,
        lineKey,
        loopSig,
        requiresLineClaim,
        job: {
          jobId: nextTrigger.receiptKey,
          hostId: device.hostId,
          sourcePath: autoRelay.origin,
          trigger: nextTrigger,
          chainId,
          messageId:
            nextTrigger.messageId ??
            createScopedId("m", chainId, nextTrigger.receiptKey, "u"),
          goalId,
          stage: "queued",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
    }

    // 1. Single atomic durable commit: loopSigs + next-hop queued jobs + parent=done!
    //    NEVER marks Markdown `ap:running=` BEFORE the next-hop job is durably saved.
    await this.queueStore.commitParentAndEnqueueNextHops({
      parentJobId: parentReceiptKey,
      chainId,
      hostId: device.hostId,
      goalId,
      nextHops: accepted.map((a) => ({ loopSig: a.loopSig, job: a.job })),
    });

    for (const item of accepted) {
      chainSeen.add(item.loopSig);
    }

    // 2. Now that next-hop jobs are durably persisted, stamp any `- [ ]` checkbox lines
    //    as `[x] %% ap:running=... %%` and update their line metadata in the queue.
    const claimedLines = new Set<string>();
    const nextHops: Array<{ sourcePath: string; trigger: ParsedTrigger }> = [];
    for (const item of accepted) {
      const { autoRelay, nextTrigger, lineKey, requiresLineClaim } = item;
      const raw = autoRelay.line?.trim();
      if (requiresLineClaim && raw && !claimedLines.has(lineKey)) {
        await this.vault.process(autoRelay.origin, (doc) => {
          const lines = doc.split(/\r?\n/);
          const end = findDraftZone(doc)?.separatorLine ?? lines.length;
          const prefix = lines.slice(0, end).join("\n");
          const anchor = autoRelay.anchor;
          if (!anchor) return doc;
          const start = prefix.lastIndexOf(anchor);
          if (start < 0 || (start && prefix[start - 1] !== "\n")) return doc;
          const idx = prefix.slice(0, start + anchor.length).split("\n").length - 1;
          if (lines[idx]?.trim() !== raw) return doc;
          nextTrigger.lineIndex = idx;
          nextTrigger.rawLine =
            lines[idx].replace(/\[ \]/, "[x]") +
            ` %% ap:running=${nextTrigger.receiptKey} %%`;
          lines[idx] = nextTrigger.rawLine;
          return lines.join("\n");
        });
        if (nextTrigger.rawLine) {
          claimedLines.add(lineKey);
          await this.queueStore.updateJob(nextTrigger.receiptKey, (j) => {
            j.trigger = { ...nextTrigger };
          });
        }
      }
      nextHops.push({ sourcePath: autoRelay.origin, trigger: nextTrigger });
    }

    return nextHops;
  }

  private emitProgress(run: ActiveRunState): void {
    if (this.hooks.onRunProgress) {
      this.hooks.onRunProgress(run);
    } else {
      this.runs.notify();
    }
  }

  private async withFileLock<T>(
    filePath: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = this.fileLocks.get(filePath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.fileLocks.set(filePath, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.fileLocks.get(filePath) === chained) {
        this.fileLocks.delete(filePath);
      }
    }
  }
}

function locateLineIndex(
  markdown: string,
  expectedIndex: number,
  expectedLine: string
): number {
  const lines = markdown.split(/\r?\n/);
  if (
    expectedIndex >= 0 &&
    expectedIndex < lines.length &&
    lines[expectedIndex] === expectedLine
  ) {
    return expectedIndex;
  }
  return lines.indexOf(expectedLine);
}

function hasExactTurnMetaField(
  markdown: string,
  key: "mid" | "reply_to",
  value: string
): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^%%\\s*ap:turn=[^\\n]*(?:\\||\\s)${key}=${escaped}(?:\\s|\\||%%)[^\\n]*%%\\s*$`,
    "m"
  ).test(markdown);
}

/**
 * Matches ONLY a locally committed / Room-mirrored assistant turn (`mid=<assistantMessageId>`)
 * that is NOT `origin=external`, preventing synced intermediate `commentary` rows carrying
 * `reply_to=` from being mistaken for a completed final answer during crash recovery.
 */
function hasLocalCommittedAssistantMid(
  markdown: string,
  assistantMessageId: string
): boolean {
  const escaped = assistantMessageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `^%%\\s*ap:turn=[^\\n]*(?:\\||\\s)mid=${escaped}(?:\\s|\\||%%)[^\\n]*%%\\s*$`,
    "gm"
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    if (!/\borigin=external\b/.test(m[0])) {
      return true;
    }
  }
  return false;
}

import { ParsedTrigger, SendTurnResult } from "../types";

export type PersistedJobStage =
  | "queued"
  | "executing"
  | "reply_committed"
  | "done"
  | "cancelled"
  | "failed"
  | "needs_reconcile";

export interface PersistedPendingCommit {
  rawTarget: string;
  backfillHost: boolean;
  assistantMessageId: string;
  result: SendTurnResult;
  committed?: boolean;
}

export interface PersistedCommittedReply {
  targetHandle: string;
  contactFilePath?: string;
  replyText: string;
  assistantMessageId: string;
}

export interface PersistedQueueJob {
  jobId: string;
  hostId: string;
  sourcePath: string;
  trigger: ParsedTrigger;
  chainId: string;
  messageId: string;
  goalId?: string;
  stage: PersistedJobStage;
  committedTurnSeq?: number;
  pendingCommits?: PersistedPendingCommit[];
  committedReplies?: PersistedCommittedReply[];
  invokedTargets?: string[];
  createdAt: number;
  updatedAt: number;
  error?: string;
  /** Links a `needs_reconcile` job to the explicit retry job that superseded and settled it. */
  supersededByJobId?: string;
}

export interface PersistedChainState {
  chainId: string;
  hostId: string;
  goalId?: string;
  seenLoopSigs: string[];
  cancelled?: boolean;
  updatedAt: number;
}

export interface PersistedQueueState {
  version: 1;
  jobs: Record<string, PersistedQueueJob>;
  chains: Record<string, PersistedChainState>;
  /** Durable ledger of human-authorized actionIds that have already triggered an execution attempt. */
  consumedActions?: Record<
    string,
    { receiptKey: string; outcome: "running" | "done" | "failed" | "cancelled"; updatedAt: number }
  >;
}

export interface QueuePersistence {
  load(): Promise<PersistedQueueState | null>;
  save(state: PersistedQueueState): Promise<void>;
}

export interface RecoveryReport {
  resumedQueued: number;
  committedPending: number;
  reconciledExternal: number;
  resumedNextHops: number;
  needsReconcile: number;
  skippedForeignHost: number;
  skippedCancelled: number;
}

const ACTIVE_STAGES = new Set<PersistedJobStage>([
  "queued",
  "executing",
  "reply_committed",
  "needs_reconcile",
]);

const MAX_SETTLED_JOBS = 200;
const MAX_CHAINS = 200;
const MAX_CONSUMED_ACTIONS = 500;

export function createEmptyPersistedQueueState(): PersistedQueueState {
  return { version: 1, jobs: {}, chains: {}, consumedActions: {} };
}

/**
 * Durable write-ahead ledger for RelayEngine jobs and collaboration chains.
 * Pure TypeScript (zero Node builtins — Mobile-safe).
 *
 * Every mutation flushes through `persistence.save()` before returning so callers
 * can enforce strict "persist BEFORE execute" semantics across crash windows.
 */
export class QueueStore {
  private jobs = new Map<string, PersistedQueueJob>();
  private chains = new Map<string, PersistedChainState>();
  private consumedActions = new Map<
    string,
    { receiptKey: string; outcome: "running" | "done" | "failed" | "cancelled"; updatedAt: number }
  >();
  private flushChain: Promise<void> = Promise.resolve();

  constructor(private persistence?: QueuePersistence) {}

  async init(): Promise<void> {
    if (!this.persistence) return;
    const loaded = await this.persistence.load();
    this.jobs.clear();
    this.chains.clear();
    this.consumedActions.clear();
    if (!loaded || typeof loaded !== "object") return;
    if (loaded.jobs && typeof loaded.jobs === "object") {
      for (const [k, v] of Object.entries(loaded.jobs)) {
        if (v && typeof v === "object" && typeof v.jobId === "string") {
          this.jobs.set(k, v);
        }
      }
    }
    if (loaded.chains && typeof loaded.chains === "object") {
      for (const [k, v] of Object.entries(loaded.chains)) {
        if (v && typeof v === "object" && typeof v.chainId === "string") {
          this.chains.set(k, {
            ...v,
            seenLoopSigs: Array.isArray(v.seenLoopSigs) ? [...v.seenLoopSigs] : [],
          });
        }
      }
    }
    if (loaded.consumedActions && typeof loaded.consumedActions === "object") {
      for (const [k, v] of Object.entries(loaded.consumedActions)) {
        if (v && typeof v === "object" && typeof v.receiptKey === "string") {
          this.consumedActions.set(k, { ...v });
        }
      }
    }
  }

  hasConsumedAction(actionId: string): boolean {
    return this.consumedActions.has(actionId);
  }

  getConsumedAction(actionId: string):
    | { receiptKey: string; outcome: "running" | "done" | "failed" | "cancelled"; updatedAt: number }
    | undefined {
    return this.consumedActions.get(actionId);
  }

  async recordConsumedAction(
    actionId: string,
    receiptKey: string,
    outcome: "running" | "done" | "failed" | "cancelled"
  ): Promise<void> {
    await this.commitTransaction(() => {
      this.consumedActions.set(actionId, {
        receiptKey,
        outcome,
        updatedAt: Date.now(),
      });
    });
  }

  getJob(jobId: string): PersistedQueueJob | undefined {
    return this.jobs.get(jobId);
  }

  listJobs(): PersistedQueueJob[] {
    return Array.from(this.jobs.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  listRecoverableJobs(): PersistedQueueJob[] {
    return this.listJobs().filter(
      (j) =>
        j.stage === "queued" ||
        j.stage === "executing" ||
        j.stage === "reply_committed"
    );
  }

  getChain(chainId: string): PersistedChainState | undefined {
    return this.chains.get(chainId);
  }

  getChainSeenSet(chainId: string): Set<string> {
    return new Set(this.chains.get(chainId)?.seenLoopSigs ?? []);
  }

  isChainCancelled(chainId: string): boolean {
    return Boolean(this.chains.get(chainId)?.cancelled);
  }

  async ensureChain(opts: {
    chainId: string;
    hostId: string;
    goalId?: string;
  }): Promise<PersistedChainState> {
    const existing = this.chains.get(opts.chainId);
    if (existing) {
      if (opts.goalId && !existing.goalId) {
        await this.commitTransaction(() => {
          const live = this.chains.get(opts.chainId);
          if (live && !live.goalId) {
            live.goalId = opts.goalId;
            live.updatedAt = Date.now();
          }
        });
      }
      return this.chains.get(opts.chainId)!;
    }
    await this.commitTransaction(() => {
      if (!this.chains.has(opts.chainId)) {
        this.chains.set(opts.chainId, {
          chainId: opts.chainId,
          hostId: opts.hostId,
          goalId: opts.goalId,
          seenLoopSigs: [],
          updatedAt: Date.now(),
        });
      }
    });
    return this.chains.get(opts.chainId)!;
  }

  async recordChainLoopSig(
    chainId: string,
    hostId: string,
    loopSig: string,
    goalId?: string
  ): Promise<void> {
    await this.commitTransaction(() => {
      let chain = this.chains.get(chainId);
      if (!chain) {
        chain = {
          chainId,
          hostId,
          goalId,
          seenLoopSigs: [],
          updatedAt: Date.now(),
        };
        this.chains.set(chainId, chain);
      }
      if (!chain.seenLoopSigs.includes(loopSig)) {
        chain.seenLoopSigs.push(loopSig);
        chain.updatedAt = Date.now();
      }
    });
  }

  /**
   * Single atomic durable commit that records all next-hop `loopSig` deduplication entries,
   * persists all next-hop `queued` jobs, AND settles the parent job to `done` in ONE single
   * `persistence.save()` call — eliminating any crash window between loopSig, next-hop enqueue,
   * and parent completion. Rolls back completely in memory if persistence fails.
   */
  async commitParentAndEnqueueNextHops(opts: {
    parentJobId: string;
    chainId: string;
    hostId: string;
    goalId?: string;
    nextHops: Array<{
      loopSig: string;
      job: PersistedQueueJob;
    }>;
  }): Promise<void> {
    await this.commitTransaction(() => {
      const now = Date.now();
      let chain = this.chains.get(opts.chainId);
      if (!chain) {
        chain = {
          chainId: opts.chainId,
          hostId: opts.hostId,
          goalId: opts.goalId,
          seenLoopSigs: [],
          updatedAt: now,
        };
        this.chains.set(opts.chainId, chain);
      }
      for (const hop of opts.nextHops) {
        if (!chain.seenLoopSigs.includes(hop.loopSig)) {
          chain.seenLoopSigs.push(hop.loopSig);
        }
        this.jobs.set(hop.job.jobId, {
          ...hop.job,
          updatedAt: now,
        });
      }
      chain.updatedAt = now;
      const parent = this.jobs.get(opts.parentJobId);
      if (parent) {
        parent.stage = "done";
        parent.updatedAt = now;
      }
    });
  }

  async markChainCancelled(chainId: string, hostId?: string): Promise<void> {
    await this.commitTransaction(() => {
      const now = Date.now();
      let chain = this.chains.get(chainId);
      if (!chain) {
        chain = {
          chainId,
          hostId: hostId ?? "",
          seenLoopSigs: [],
          cancelled: true,
          updatedAt: now,
        };
        this.chains.set(chainId, chain);
      } else {
        chain.cancelled = true;
        chain.updatedAt = now;
      }
      for (const job of this.jobs.values()) {
        if (
          job.chainId === chainId &&
          (job.stage === "queued" || job.stage === "reply_committed")
        ) {
          job.stage = "cancelled";
          job.updatedAt = now;
        }
      }
    });
  }

  async upsertJob(job: PersistedQueueJob): Promise<void> {
    await this.commitTransaction(() => {
      const now = Date.now();
      this.jobs.set(job.jobId, {
        ...job,
        updatedAt: now,
      });
      if (job.trigger.actionId) {
        const outcome =
          job.stage === "done"
            ? "done"
            : job.stage === "cancelled"
              ? "cancelled"
              : job.stage === "failed" || job.stage === "needs_reconcile"
                ? "failed"
                : "running";
        this.consumedActions.set(job.trigger.actionId, {
          receiptKey: job.jobId,
          outcome,
          updatedAt: now,
        });
      }
    });
  }

  async updateJob(
    jobId: string,
    mutator: (job: PersistedQueueJob) => void
  ): Promise<PersistedQueueJob | undefined> {
    if (!this.jobs.has(jobId)) return undefined;
    await this.commitTransaction(() => {
      const existing = this.jobs.get(jobId);
      if (!existing) return;
      mutator(existing);
      const now = Date.now();
      existing.updatedAt = now;
      if (existing.trigger.actionId) {
        const outcome =
          existing.stage === "done"
            ? "done"
            : existing.stage === "cancelled"
              ? "cancelled"
              : existing.stage === "failed" || existing.stage === "needs_reconcile"
                ? "failed"
                : "running";
        this.consumedActions.set(existing.trigger.actionId, {
          receiptKey: existing.jobId,
          outcome,
          updatedAt: now,
        });
      }
    });
    return this.jobs.get(jobId);
  }

  async deleteJob(jobId: string): Promise<void> {
    if (!this.jobs.has(jobId)) return;
    await this.commitTransaction(() => {
      this.jobs.delete(jobId);
    });
  }

  snapshot(): PersistedQueueState {
    const jobsObj: Record<string, PersistedQueueJob> = {};
    for (const [k, v] of this.jobs.entries()) {
      jobsObj[k] = v;
    }
    const chainsObj: Record<string, PersistedChainState> = {};
    for (const [k, v] of this.chains.entries()) {
      chainsObj[k] = v;
    }
    const consumedObj: NonNullable<PersistedQueueState["consumedActions"]> = {};
    for (const [k, v] of this.consumedActions.entries()) {
      consumedObj[k] = { ...v };
    }
    return {
      version: 1,
      jobs: jobsObj,
      chains: chainsObj,
      consumedActions: consumedObj,
    };
  }

  /**
   * Serializes mutations and enforces transactional rollback if `persistence.save()` throws
   * (e.g. localStorage `QuotaExceededError`), guaranteeing in-memory and on-disk state never diverge.
   */
  private async commitTransaction(mutate: () => void): Promise<void> {
    const run = this.flushChain.then(async () => {
      if (!this.persistence) {
        mutate();
        this.pruneSettled();
        return;
      }
      const backup = JSON.stringify(this.snapshot());
      mutate();
      this.pruneSettled();
      const nextState = this.snapshot();
      try {
        await this.persistence.save(nextState);
      } catch (err) {
        this.restoreFromBackup(backup);
        throw err;
      }
    });
    this.flushChain = run.then(
      () => undefined,
      () => undefined
    );
    await run;
  }

  private restoreFromBackup(backupJson: string): void {
    const parsed = JSON.parse(backupJson) as PersistedQueueState;
    this.jobs.clear();
    this.chains.clear();
    this.consumedActions.clear();
    for (const [k, v] of Object.entries(parsed.jobs)) {
      this.jobs.set(k, v);
    }
    for (const [k, v] of Object.entries(parsed.chains)) {
      this.chains.set(k, v);
    }
    if (parsed.consumedActions) {
      for (const [k, v] of Object.entries(parsed.consumedActions)) {
        this.consumedActions.set(k, v);
      }
    }
  }

  private pruneSettled(): void {
    const activeJobs: Array<[string, PersistedQueueJob]> = [];
    const settledJobs: Array<[string, PersistedQueueJob]> = [];
    for (const entry of this.jobs.entries()) {
      if (ACTIVE_STAGES.has(entry[1].stage)) {
        activeJobs.push(entry);
      } else {
        settledJobs.push(entry);
      }
    }
    if (settledJobs.length > MAX_SETTLED_JOBS) {
      settledJobs.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      this.jobs = new Map([
        ...activeJobs,
        ...settledJobs.slice(0, MAX_SETTLED_JOBS),
      ]);
    }

    if (this.chains.size > MAX_CHAINS) {
      const pinnedChainIds = new Set(activeJobs.map(([, j]) => j.chainId));
      const pinned: Array<[string, PersistedChainState]> = [];
      const others: Array<[string, PersistedChainState]> = [];
      for (const entry of this.chains.entries()) {
        if (pinnedChainIds.has(entry[0])) pinned.push(entry);
        else others.push(entry);
      }
      others.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      this.chains = new Map([
        ...pinned,
        ...others.slice(0, Math.max(0, MAX_CHAINS - pinned.length)),
      ]);
    }

    if (this.consumedActions.size > MAX_CONSUMED_ACTIONS) {
      const sorted = Array.from(this.consumedActions.entries()).sort(
        (a, b) => b[1].updatedAt - a[1].updatedAt
      );
      this.consumedActions = new Map(sorted.slice(0, MAX_CONSUMED_ACTIONS));
    }
  }
}

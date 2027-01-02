/**
 * Pure, zero-Node, session-scoped flat FIFO scheduler.
 *
 * Guarantees:
 * 1. Mutual exclusion per Agent Session (`sessionKey`): peak concurrency is strictly 1
 *    across multiple Rooms and 1-on-1 Threads sharing the same underlying CLI session,
 *    while distinct Agent Sessions execute concurrently.
 * 2. Lock inheritance & queue merging on first `threadId` bind (`oldKey -> newKey`):
 *    `aliasSessionKey()` merges existing and incoming queued jobs onto the single active
 *    lane in FIFO order without allowing new/old keys to run concurrently.
 * 3. Deadlock-free flat execution: session locks cover only a single turn's execution & commit;
 *    next-hop relays are enqueued independently after the current lock is released.
 * 4. Distinct single-run vs. whole-chain cancellation + full exception isolation so a failed
 *    or cancelled job can never wedge subsequent queued jobs.
 */

export class SchedulerCancelledError extends Error {
  readonly scope: "job" | "chain";
  constructor(scope: "job" | "chain", message?: string) {
    super(
      message ??
        (scope === "chain"
          ? "Collaboration chain cancelled"
          : "Queued job cancelled")
    );
    this.name = "SchedulerCancelledError";
    this.scope = scope;
  }
}

export interface ScheduledJobMeta {
  jobId: string;
  sessionKey: string;
  chainId: string;
  goalId?: string;
  receiptKey: string;
  filePath: string;
  targetHandle: string;
  targetFilePath?: string;
  targetThreadId?: string;
  enqueuedAt: number;
}

export interface SchedulerSnapshot {
  activeLanes: number;
  runningCount: number;
  queuedCount: number;
  runningJobs: ScheduledJobMeta[];
  queuedJobs: ScheduledJobMeta[];
}

interface InternalJob<T = unknown> {
  seq: number;
  meta: ScheduledJobMeta;
  run: () => Promise<T>;
  resolveLiveKey?: () => string;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

interface SessionLane {
  canonicalKey: string;
  activeJobs: Set<InternalJob>;
  queue: InternalJob[];
  draining: boolean;
}

const MAX_CANCELLED_CHAINS = 500;

export class SessionScheduler {
  private lanes = new Map<string, SessionLane>();
  private aliases = new Map<string, string>();
  private cancelledChains = new Set<string>();
  private idleWaiters: Array<() => void> = [];
  private nextSeq = 0;

  constructor(private onChange?: (snapshot: SchedulerSnapshot) => void) {}

  resolveSessionKey(rawKey: string): string {
    let cur = rawKey;
    const visited = new Set<string>();
    while (this.aliases.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      cur = this.aliases.get(cur)!;
    }
    // Path compression
    for (const k of visited) {
      if (k !== cur) this.aliases.set(k, cur);
    }
    return cur;
  }

  /**
   * Migrates a session key (e.g. `codex:file:Alpha.md` -> `codex:thr_123`) while preserving
   * the active lock and merging queued jobs from both keys in FIFO order.
   */
  aliasSessionKey(oldKey: string, newKey: string): void {
    const from = this.resolveSessionKey(oldKey);
    const to = this.resolveSessionKey(newKey);
    if (!from || !to || from === to) return;

    this.aliases.set(from, to);
    for (const [k, v] of this.aliases.entries()) {
      if (v === from) this.aliases.set(k, to);
    }

    const fromLane = this.lanes.get(from);
    const toLane = this.lanes.get(to);

    if (!fromLane) return;

    if (!toLane) {
      this.lanes.delete(from);
      fromLane.canonicalKey = to;
      this.lanes.set(to, fromLane);
      this.notify();
      return;
    }

    // Both lanes exist: merge onto one canonical lane under `to`, preserving global FIFO order
    // by enqueue sequence (`seq`) and tracking every live active job accurately.
    this.lanes.delete(from);
    for (const active of fromLane.activeJobs) {
      toLane.activeJobs.add(active);
    }
    fromLane.activeJobs.clear();
    if (fromLane.queue.length > 0) {
      toLane.queue.push(...fromLane.queue);
      fromLane.queue = [];
      toLane.queue.sort((a, b) => a.seq - b.seq);
    }
    for (const j of toLane.queue) {
      j.meta.sessionKey = to;
    }
    this.notify();
    if (!toLane.draining && toLane.activeJobs.size === 0 && toLane.queue.length > 0) {
      void this.drainLane(toLane);
    }
  }

  private getOrCreateLane(canonical: string): SessionLane {
    let lane = this.lanes.get(canonical);
    if (!lane) {
      lane = {
        canonicalKey: canonical,
        activeJobs: new Set<InternalJob>(),
        queue: [],
        draining: false,
      };
      this.lanes.set(canonical, lane);
    }
    return lane;
  }

  /**
   * Enqueues a job onto its canonical Agent Session lane and resolves when that job finishes.
   * Distinct sessions run concurrently; jobs on the same session execute strictly FIFO (concurrency = 1).
   *
   * Optional `resolveLiveKey` is evaluated right BEFORE execution starts; if the target was rebound
   * to a different Session Key while waiting in the queue, the job is transparently re-queued onto
   * the new canonical lane (preserving its global `seq`) rather than colliding with an active run.
   */
  enqueue<T>(
    meta: ScheduledJobMeta,
    run: () => Promise<T>,
    resolveLiveKey?: () => string
  ): Promise<T> {
    if (this.cancelledChains.has(meta.chainId)) {
      return Promise.reject(new SchedulerCancelledError("chain"));
    }

    const canonical = this.resolveSessionKey(meta.sessionKey);
    const lane = this.getOrCreateLane(canonical);
    const seq = ++this.nextSeq;

    return new Promise<T>((resolve, reject) => {
      const job: InternalJob<T> = {
        seq,
        meta: { ...meta, sessionKey: canonical },
        run,
        resolveLiveKey,
        resolve,
        reject,
      };
      lane.queue.push(job as InternalJob);
      this.notify();
      void this.drainLane(lane);
    });
  }

  /**
   * Cancels a single queued job by `receiptKey` without affecting other jobs on the same session.
   */
  cancelQueuedJob(receiptKey: string): boolean {
    for (const lane of this.lanes.values()) {
      const idx = lane.queue.findIndex((j) => j.meta.receiptKey === receiptKey);
      if (idx !== -1) {
        const [removed] = lane.queue.splice(idx, 1);
        removed.reject(new SchedulerCancelledError("job"));
        this.cleanupLaneIfEmpty(lane);
        this.notify();
        return true;
      }
    }
    return false;
  }

  /**
   * Cancels all queued jobs initiated from `filePath` without touching other files' queued jobs.
   */
  cancelQueuedJobsForFile(filePath: string): number {
    let count = 0;
    for (const lane of Array.from(this.lanes.values())) {
      const remaining: InternalJob[] = [];
      for (const job of lane.queue) {
        if (job.meta.filePath === filePath) {
          job.reject(new SchedulerCancelledError("job"));
          count++;
        } else {
          remaining.push(job);
        }
      }
      if (remaining.length !== lane.queue.length) {
        lane.queue = remaining;
        this.cleanupLaneIfEmpty(lane);
      }
    }
    if (count > 0) this.notify();
    return count;
  }

  /**
   * Marks `chainId` cancelled and purges all queued jobs belonging to that chain across all lanes,
   * leaving unrelated chains queued on the same sessions completely untouched.
   */
  cancelChain(chainId: string): number {
    this.cancelledChains.add(chainId);
    if (this.cancelledChains.size > MAX_CANCELLED_CHAINS) {
      const oldest = this.cancelledChains.values().next().value;
      if (oldest) this.cancelledChains.delete(oldest);
    }

    let count = 0;
    for (const lane of Array.from(this.lanes.values())) {
      const remaining: InternalJob[] = [];
      for (const job of lane.queue) {
        if (job.meta.chainId === chainId) {
          job.reject(new SchedulerCancelledError("chain"));
          count++;
        } else {
          remaining.push(job);
        }
      }
      if (remaining.length !== lane.queue.length) {
        lane.queue = remaining;
        this.cleanupLaneIfEmpty(lane);
      }
    }
    if (count > 0) this.notify();
    return count;
  }

  isChainCancelled(chainId: string): boolean {
    return this.cancelledChains.has(chainId);
  }

  isSessionBusy(sessionKey: string): boolean {
    const lane = this.lanes.get(this.resolveSessionKey(sessionKey));
    return Boolean(lane && (lane.activeJobs.size > 0 || lane.queue.length > 0));
  }

  hasWorkForTarget(filePath: string, threadId?: string): boolean {
    const matches = (m: ScheduledJobMeta) =>
      m.filePath === filePath ||
      m.targetFilePath === filePath ||
      Boolean(threadId && m.targetThreadId && m.targetThreadId === threadId);

    for (const lane of this.lanes.values()) {
      for (const active of lane.activeJobs) {
        if (matches(active.meta)) return true;
      }
      if (lane.queue.some((j) => matches(j.meta))) return true;
    }
    return false;
  }

  getSnapshot(): SchedulerSnapshot {
    const runningJobs: ScheduledJobMeta[] = [];
    const queuedJobs: ScheduledJobMeta[] = [];
    for (const lane of this.lanes.values()) {
      for (const active of lane.activeJobs) {
        runningJobs.push({ ...active.meta });
      }
      for (const j of lane.queue) queuedJobs.push({ ...j.meta });
    }
    return {
      activeLanes: this.lanes.size,
      runningCount: runningJobs.length,
      queuedCount: queuedJobs.length,
      runningJobs,
      queuedJobs,
    };
  }

  whenIdle(): Promise<void> {
    if (this.lanes.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private async drainLane(initialLane: SessionLane): Promise<void> {
    let lane = initialLane;
    if (lane.draining) return;
    lane.draining = true;

    try {
      while (true) {
        const canonical = this.resolveSessionKey(lane.canonicalKey);
        const live = this.lanes.get(canonical);
        if (!live) break;
        if (live !== lane) {
          // Lane was merged into `live` by `aliasSessionKey`; hand off draining safely
          lane.draining = false;
          if (!live.draining && live.activeJobs.size === 0 && live.queue.length > 0) {
            void this.drainLane(live);
          }
          return;
        }
        if (lane.activeJobs.size > 0) break;
        const job = lane.queue.shift();
        if (!job) break;

        if (this.cancelledChains.has(job.meta.chainId)) {
          job.reject(new SchedulerCancelledError("chain"));
          this.notify();
          continue;
        }

        // Re-check live Session Key BEFORE starting execution: if the target was rebound
        // to a different Session while queued (e.g. Alpha rebound to Beta's busy Session),
        // re-route onto the target lane preserving global `seq` — NEVER run concurrently!
        if (job.resolveLiveKey) {
          const liveKey = this.resolveSessionKey(job.resolveLiveKey());
          if (liveKey && liveKey !== lane.canonicalKey) {
            job.meta.sessionKey = liveKey;
            const targetLane = this.getOrCreateLane(liveKey);
            targetLane.queue.push(job);
            targetLane.queue.sort((a, b) => a.seq - b.seq);
            this.notify();
            if (
              !targetLane.draining &&
              targetLane.activeJobs.size === 0 &&
              targetLane.queue.length > 0
            ) {
              void this.drainLane(targetLane);
            }
            continue;
          }
        }

        lane.activeJobs.add(job);
        this.notify();

        try {
          const result = await job.run();
          job.resolve(result);
        } catch (err) {
          job.reject(err);
        } finally {
          // Re-resolve in case `aliasSessionKey()` migrated or merged this lane mid-run
          const postCanonical = this.resolveSessionKey(lane.canonicalKey);
          const postLane = this.lanes.get(postCanonical) ?? lane;
          postLane.activeJobs.delete(job);
          lane.activeJobs.delete(job);
          if (postLane !== lane) {
            lane.draining = false;
            this.cleanupLaneIfEmpty(lane);
            lane = postLane;
            if (lane.draining) {
              this.notify();
              return;
            }
            lane.draining = true;
          }
          this.notify();
        }
      }
    } finally {
      lane.draining = false;
      this.cleanupLaneIfEmpty(lane);
      const live = this.lanes.get(this.resolveSessionKey(lane.canonicalKey));
      if (live && !live.draining && live.activeJobs.size === 0 && live.queue.length > 0) {
        void this.drainLane(live);
      }
    }
  }

  private cleanupLaneIfEmpty(lane: SessionLane): void {
    if (lane.activeJobs.size === 0 && lane.queue.length === 0) {
      if (this.lanes.get(lane.canonicalKey) === lane) {
        this.lanes.delete(lane.canonicalKey);
      }
      if (this.lanes.size === 0 && this.idleWaiters.length > 0) {
        const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
        for (const w of waiters) w();
      }
    }
  }

  private notify(): void {
    this.onChange?.(this.getSnapshot());
  }
}

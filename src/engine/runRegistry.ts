import {
  ActiveRunSteerController,
  ProgressEvent,
  ProviderId,
  SteerRecord,
} from "../types";

export interface ActiveRunState {
  /** Unique identifier for this specific execution attempt. */
  runId: string;
  /** Collaboration chain identifier shared across linked relay hops. */
  chainId: string;
  /** Optional long-running Goal identifier. */
  goalId?: string;
  /** Canonical Agent Session key (`provider:threadId` / fallback) for session-level serialization. */
  sessionKey: string;
  filePath: string;
  receiptKey: string;
  targetHandle: string;
  /** Canonical Thread file path of the executing target Agent (may differ from `filePath` for Room / Inline triggers). */
  targetFilePath?: string;
  /** Bound external CLI thread/session ID of the executing target Agent, if any. */
  targetThreadId?: string;
  provider: ProviderId;
  startedAt: number;
  stage: ProgressEvent["stage"];
  statusText: string;
  abortController: AbortController;
  steerController?: ActiveRunSteerController;
  turnSeq?: number;
  steers: SteerRecord[];
  pendingSteerPromise?: Promise<void>;
}

/**
 * Narrow read-only query interface consumed by ExternalSyncEngine and UI layers
 * so sync never has to depend on the full RelayEngine.
 */
export interface RunQuery {
  getActiveRunForFile(filePath: string): ActiveRunState | undefined;
  getActiveRunAffectingFile(filePath: string): ActiveRunState | undefined;
  getActiveRunsAffectingFile(filePath: string): ActiveRunState[];
  isTargetBusy(filePath: string, threadId?: string): boolean;
  getActiveRuns(): ActiveRunState[];
}

/**
 * Single Source of Truth for in-flight local CLI runs.
 * Indexes runs by `receiptKey` and supports lookups by both:
 * - `sourcePath` (the document the user is looking at / steering in), AND
 * - `targetFilePath` / `targetThreadId` (the target Agent's canonical Thread,
 *   so Room or Inline calls properly block concurrent external sync on that Thread!).
 */
export class RunRegistry implements RunQuery {
  private runs = new Map<string, ActiveRunState>();

  constructor(private onChange?: (runs: ActiveRunState[]) => void) {}

  register(run: ActiveRunState): void {
    this.runs.set(run.receiptKey, run);
    this.notify();
  }

  delete(receiptKey: string): boolean {
    const deleted = this.runs.delete(receiptKey);
    if (deleted) this.notify();
    return deleted;
  }

  has(receiptKey: string): boolean {
    return this.runs.has(receiptKey);
  }

  get(receiptKey: string): ActiveRunState | undefined {
    return this.runs.get(receiptKey);
  }

  getActiveRuns(): ActiveRunState[] {
    return Array.from(this.runs.values());
  }

  getActiveRunForFile(filePath: string): ActiveRunState | undefined {
    for (const run of this.runs.values()) {
      if (run.filePath === filePath) return run;
    }
    return undefined;
  }

  /**
   * Returns all active runs affecting `filePath` (primary runs initiated in `filePath` first,
   * followed by runs targeting this Agent's canonical Thread from a Room / inline mention).
   */
  getActiveRunsAffectingFile(filePath: string): ActiveRunState[] {
    const primary: ActiveRunState[] = [];
    const secondary: ActiveRunState[] = [];
    for (const run of this.runs.values()) {
      if (run.filePath === filePath) primary.push(run);
      else if (run.targetFilePath === filePath) secondary.push(run);
    }
    return [...primary, ...secondary];
  }

  /**
   * Returns an active run affecting `filePath` — either initiated directly in `filePath`
   * OR targeting this Agent's canonical Thread from a Multi-Agent Room / inline mention.
   */
  getActiveRunAffectingFile(filePath: string): ActiveRunState | undefined {
    return this.getActiveRunsAffectingFile(filePath)[0];
  }

  /**
   * Returns true if ANY active local run is currently targeting this file or external thread ID
   * (whether initiated directly in this Thread, from a Multi-Agent Room, or via an inline @mention).
   */
  isTargetBusy(filePath: string, threadId?: string): boolean {
    for (const run of this.runs.values()) {
      if (run.filePath === filePath) return true;
      if (run.targetFilePath && run.targetFilePath === filePath) return true;
      if (threadId && run.targetThreadId && run.targetThreadId === threadId) {
        return true;
      }
    }
    return false;
  }

  cancelRun(receiptKey: string): boolean {
    const run = this.runs.get(receiptKey);
    if (!run) return false;
    run.abortController.abort();
    return true;
  }

  cancelAllRunsForFile(filePath: string): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (run.filePath === filePath || run.targetFilePath === filePath) {
        run.abortController.abort();
        count++;
      }
    }
    return count;
  }

  cancelChain(chainId: string): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (run.chainId === chainId) {
        run.abortController.abort();
        count++;
      }
    }
    return count;
  }

  notify(): void {
    this.onChange?.(this.getActiveRuns());
  }
}

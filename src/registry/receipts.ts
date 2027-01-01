import { ReceiptRecord } from "../types";

export interface ReceiptPersistence {
  load(): Promise<Record<string, ReceiptRecord>>;
  save(records: Record<string, ReceiptRecord>): Promise<void>;
}

/**
 * Idempotent receipt ledger keyed by trigger hash.
 * Prevents duplicate model calls across iCloud sync jitter, Obsidian restarts,
 * or concurrent vault modify events.
 */
export class ReceiptStore {
  private records = new Map<string, ReceiptRecord>();
  private inFlight = new Set<string>();

  constructor(private persistence?: ReceiptPersistence) {}

  async init(): Promise<void> {
    if (!this.persistence) return;
    const loaded = await this.persistence.load();
    this.records.clear();
    for (const [k, v] of Object.entries(loaded)) {
      // Any record stuck in "running" from an abrupt crash stays non-auto-retried
      // until user edits/re-checks with a new prompt or explicitly retries.
      this.records.set(k, v);
    }
  }

  hasProcessedOrRunning(key: string): boolean {
    if (this.inFlight.has(key)) return true;
    const rec = this.records.get(key);
    if (!rec) return false;
    return rec.stage === "done" || rec.stage === "running";
  }

  get(key: string): ReceiptRecord | undefined {
    return this.records.get(key);
  }

  async claim(key: string, filePath: string, targets: string[]): Promise<boolean> {
    if (this.hasProcessedOrRunning(key)) return false;
    this.inFlight.add(key);
    this.records.set(key, {
      key,
      filePath,
      stage: "running",
      updatedAt: Date.now(),
      targets,
    });
    await this.flush();
    return true;
  }

  async markDone(key: string, embedHeading?: string): Promise<void> {
    this.inFlight.delete(key);
    const existing = this.records.get(key);
    if (existing) {
      existing.stage = "done";
      existing.updatedAt = Date.now();
      existing.embedHeading = embedHeading;
      existing.error = undefined;
    }
    await this.flush();
  }

  async markError(key: string, error: string): Promise<void> {
    this.inFlight.delete(key);
    const existing = this.records.get(key);
    if (existing) {
      existing.stage = "error";
      existing.updatedAt = Date.now();
      existing.error = error;
    }
    await this.flush();
  }

  async clearKey(key: string): Promise<void> {
    this.inFlight.delete(key);
    this.records.delete(key);
    await this.flush();
  }

  private async flush(): Promise<void> {
    if (!this.persistence) return;
    // Keep the most recent 2000 receipts to keep plugin storage lean,
    // while NEVER evicting currently active ("running") receipts.
    if (this.records.size > 2000) {
      const running: Array<[string, ReceiptRecord]> = [];
      const settled: Array<[string, ReceiptRecord]> = [];
      for (const entry of this.records.entries()) {
        if (entry[1].stage === "running" || this.inFlight.has(entry[0])) {
          running.push(entry);
        } else {
          settled.push(entry);
        }
      }
      settled.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const keepSettled = Math.max(0, 1500 - running.length);
      this.records = new Map([...running, ...settled.slice(0, keepSettled)]);
    }
    const obj: Record<string, ReceiptRecord> = {};
    for (const [k, v] of this.records.entries()) {
      obj[k] = v;
    }
    await this.persistence.save(obj);
  }
}

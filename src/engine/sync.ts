import {
  AgentAdapter,
  AgentPostSettings,
  ExternalRunInfo,
  ExternalThreadSummary,
  LocalDeviceConfig,
  ProviderId,
  VaultBridge,
} from "../types";
import { splitFrontmatter } from "../protocol/frontmatter";
import { appendExternalTurns } from "../protocol/formatter";
import { hashReceipt } from "../protocol/markdown";
import { ContactsRegistry } from "../registry/contacts";
import {
  createDefaultLocalDeviceConfig,
  evaluateHostOwnership,
} from "../registry/device";
import { InboxService, InboxWriter } from "./inboxService";
import { RunQuery } from "./runRegistry";

/**
 * Periodically pulls new turns from externally active CLI sessions that the user
 * has bound into Obsidian, appending them BEFORE any bottom draft.
 *
 * Uses narrow `RunQuery` + `InboxService` dependencies (no coupling to full RelayEngine)
 * and re-validates binding, cursor, and active-run state INSIDE `vault.process()`.
 */
export interface ExternalActiveRun extends ExternalRunInfo {
  filePath: string;
  handle: string;
}

export interface SyncRunSource extends RunQuery {
  pushInboxNotice?: InboxWriter["pushNotice"];
}

export class ExternalSyncEngine {
  private syncing = false;
  private pollingRuns = false;
  private externalRuns = new Map<string, ExternalActiveRun>();
  private defaultDevice: LocalDeviceConfig = createDefaultLocalDeviceConfig();
  private inboxService: InboxService;

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private adapters: Partial<Record<ProviderId, AgentAdapter>>,
    private runs: SyncRunSource,
    private getSettings: () => AgentPostSettings,
    private getDeviceConfig?: () => LocalDeviceConfig,
    inboxService?: InboxService
  ) {
    this.inboxService =
      inboxService ?? new InboxService(vault, contacts, getSettings);
  }

  private device(): LocalDeviceConfig {
    return this.getDeviceConfig ? this.getDeviceConfig() : this.defaultDevice;
  }

  private isOwnedByThisHost(contact: {
    hostId?: string;
    host?: string;
    threadId?: string;
  }): boolean {
    const settings = this.getSettings();
    const decision = evaluateHostOwnership({
      device: this.device(),
      defaultHostId: settings.defaultHostId,
      knownHosts: settings.knownHosts,
      targetHostId: contact.hostId,
      targetHostName: contact.host,
      targetThreadId: contact.threadId || undefined,
    });
    return decision.action === "run";
  }

  getExternalRunForFile(filePath: string): ExternalActiveRun | undefined {
    return this.externalRuns.get(filePath);
  }

  getAllExternalRuns(): ExternalActiveRun[] {
    return Array.from(this.externalRuns.values());
  }

  /**
   * Lightweight poll (sub-millisecond stat + tail read on bound threads) that detects
   * externally running Codex / Antigravity / Claude / WorkBuddy sessions
   * and returns whether UI badges changed plus any files that just transitioned running -> idle.
   */
  async pollExternalRunStates(): Promise<{
    changed: boolean;
    newlyFinishedPaths: string[];
  }> {
    if (this.pollingRuns) {
      return { changed: false, newlyFinishedPaths: [] };
    }
    const settings = this.getSettings();
    if (settings.paused || this.device().role === "client") {
      if (this.externalRuns.size > 0) {
        this.externalRuns.clear();
        return { changed: true, newlyFinishedPaths: [] };
      }
      return { changed: false, newlyFinishedPaths: [] };
    }

    this.pollingRuns = true;
    try {
      const boundContacts = this.contacts
        .listAll(false)
        .filter(
          (c) =>
            Boolean(c.threadId) &&
            Boolean(c.filePath) &&
            this.isOwnedByThisHost(c)
        );

      const nextRuns = new Map<string, ExternalActiveRun>();
      for (const contact of boundContacts) {
        // Local Obsidian-initiated runs (direct, Room, or Inline) are tracked by RunRegistry
        if (this.runs.isTargetBusy(contact.filePath, contact.threadId)) continue;
        const adapter = this.adapters[contact.provider];
        if (!adapter?.detectExternalRun) continue;
        try {
          const info = await adapter.detectExternalRun(contact.threadId);
          if (info) {
            nextRuns.set(contact.filePath, {
              ...info,
              filePath: contact.filePath,
              handle: contact.handle,
            });
          }
        } catch {
          // Ignore transient read errors while external app is writing
        }
      }

      let changed = nextRuns.size !== this.externalRuns.size;
      const newlyFinishedPaths: string[] = [];

      for (const [fp, prev] of this.externalRuns.entries()) {
        const cur = nextRuns.get(fp);
        if (!cur) {
          changed = true;
          if (!this.runs.isTargetBusy(fp, prev.threadId)) {
            newlyFinishedPaths.push(fp);
          }
        } else if (
          cur.stage !== prev.stage ||
          cur.statusText !== prev.statusText
        ) {
          changed = true;
        }
      }
      if (!changed) {
        for (const fp of nextRuns.keys()) {
          if (!this.externalRuns.has(fp)) {
            changed = true;
            break;
          }
        }
      }

      this.externalRuns = nextRuns;
      return { changed, newlyFinishedPaths };
    } finally {
      this.pollingRuns = false;
    }
  }

  async syncBoundThreads(): Promise<number> {
    if (this.syncing) return 0;
    const settings = this.getSettings();
    if (settings.paused || this.device().role === "client") return 0;

    this.syncing = true;
    let totalAppended = 0;

    try {
      const boundContacts = this.contacts
        .listAll(false)
        .filter(
          (c) =>
            Boolean(c.threadId) &&
            Boolean(c.filePath) &&
            this.isOwnedByThisHost(c)
        );
      if (boundContacts.length === 0) return 0;

      // Group by provider so we only query each provider's index once per cycle
      const byProvider = new Map<ProviderId, typeof boundContacts>();
      for (const c of boundContacts) {
        const list = byProvider.get(c.provider) ?? [];
        list.push(c);
        byProvider.set(c.provider, list);
      }

      for (const [provider, list] of byProvider.entries()) {
        const adapter = this.adapters[provider];
        if (!adapter || adapter.supportsHistory === false) continue;
        let externalIndex: ExternalThreadSummary[] = [];
        try {
          externalIndex = await adapter.listExternalThreads(200);
        } catch {
          continue;
        }
        const summaryMap = new Map(
          externalIndex.map((s) => [s.externalId, s])
        );

        for (const contact of list) {
          // Yield cleanly to the renderer event loop between threads so UI stays responsive
          await new Promise((r) => setTimeout(r, 0));
          // Never pull partial external turns while Obsidian (including Room/Inline!) OR external CLI is running this thread
          if (this.runs.isTargetBusy(contact.filePath, contact.threadId)) continue;
          if (this.externalRuns.has(contact.filePath)) continue;
          const summary = summaryMap.get(contact.threadId);
          if (!summary) continue;
          if (!(await this.vault.exists(contact.filePath))) continue;

          const currentDoc = await this.vault.read(contact.filePath);
          const { data } = splitFrontmatter(currentDoc);
          const snapshotCursor =
            typeof data.last_synced_turn === "string"
              ? data.last_synced_turn
              : "";
          const snapshotProvider = data.provider;
          const snapshotThreadId =
            typeof data.thread_id === "string" ? data.thread_id.trim() : "";

          if (
            snapshotProvider !== contact.provider ||
            snapshotThreadId !== contact.threadId
          ) {
            continue;
          }

          const newTurns = await adapter.fetchExternalTurns(
            summary,
            snapshotCursor || undefined,
            30
          );
          if (newTurns.length === 0) continue;

          const isActive = this.vault.getActiveFilePath() === contact.filePath;
          let appended = 0;
          await this.vault.process(contact.filePath, (latest) => {
            // Atomic commit boundary validation (P0-2):
            // Abort this batch if the thread was rebound, its cursor moved forward concurrently,
            // or a local run started targeting this thread while we were reading JSONL.
            if (this.runs.isTargetBusy(contact.filePath, snapshotThreadId)) {
              return latest;
            }
            const latestData = splitFrontmatter(latest).data;
            const latestThreadId =
              typeof latestData.thread_id === "string"
                ? latestData.thread_id.trim()
                : "";
            const latestCursor =
              typeof latestData.last_synced_turn === "string"
                ? latestData.last_synced_turn
                : "";

            if (
              latestData.provider !== snapshotProvider ||
              latestThreadId !== snapshotThreadId ||
              latestCursor !== snapshotCursor
            ) {
              return latest;
            }

            const res = appendExternalTurns(
              latest,
              newTurns,
              contact.handle,
              contact.provider,
              !isActive
            );
            appended = res.appendedCount;
            return res.updatedMarkdown;
          });

          if (appended > 0) {
            totalAppended += appended;
            this.contacts.upsertFromDocument(
              contact.filePath,
              await this.vault.read(contact.filePath)
            );
            if (!isActive) {
              const lastTurn = newTurns[newTurns.length - 1];
              const notice = {
                uid: hashReceipt("ext-sync", contact.filePath, lastTurn.id),
                title: `@${contact.handle} 有 ${appended} 条新外部同步消息`,
                targetPath: contact.filePath,
              };
              if (this.runs.pushInboxNotice) {
                await this.runs.pushInboxNotice(notice);
              } else {
                await this.inboxService.pushNotice(notice);
              }
            }
          }
        }
      }
    } finally {
      this.syncing = false;
    }

    return totalAppended;
  }

  /**
   * Delegates checked Inbox read-receipt syncing to the unified InboxService SSOT.
   */
  async syncReadReceiptsFromInbox(): Promise<number> {
    return this.inboxService.syncReadReceiptsFromInbox();
  }
}

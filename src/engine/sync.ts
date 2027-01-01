import {
  AgentAdapter,
  AgentPostSettings,
  ExternalRunInfo,
  ExternalThreadSummary,
  LocalDeviceConfig,
  ProviderId,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  appendExternalTurns,
  extractInboxEntries,
  formatTimestamp,
} from "../protocol/formatter";
import { hashReceipt } from "../protocol/markdown";
import { ContactsRegistry } from "../registry/contacts";
import { createDefaultLocalDeviceConfig } from "../registry/device";
import { RelayEngine } from "./relay";

/**
 * Periodically pulls new turns from externally active Codex / Antigravity threads
 * that the user has bound into Obsidian, appending them BEFORE any bottom draft.
 * Also syncs checked-off Inbox items back to thread frontmatter (`unread -> idle`).
 */
export interface ExternalActiveRun extends ExternalRunInfo {
  filePath: string;
  handle: string;
}

export class ExternalSyncEngine {
  private syncing = false;
  private pollingRuns = false;
  private externalRuns = new Map<string, ExternalActiveRun>();
  private defaultDevice: LocalDeviceConfig = createDefaultLocalDeviceConfig();

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private adapters: Partial<Record<ProviderId, AgentAdapter>>,
    private relay: RelayEngine,
    private getSettings: () => AgentPostSettings,
    private getDeviceConfig?: () => LocalDeviceConfig
  ) {}

  private device(): LocalDeviceConfig {
    return this.getDeviceConfig ? this.getDeviceConfig() : this.defaultDevice;
  }

  private isOwnedByThisHost(contact: { hostId?: string; host?: string }): boolean {
    const dev = this.device();
    if (dev.role === "client") return false;
    if (contact.hostId && contact.hostId !== dev.hostId) return false;
    if (
      !contact.hostId &&
      contact.host &&
      contact.host.toLowerCase() !== dev.hostName.toLowerCase()
    ) {
      return false;
    }
    return true;
  }

  getExternalRunForFile(filePath: string): ExternalActiveRun | undefined {
    return this.externalRuns.get(filePath);
  }

  getAllExternalRuns(): ExternalActiveRun[] {
    return Array.from(this.externalRuns.values());
  }

  /**
   * Lightweight poll (sub-millisecond stat + tail read on bound threads) that detects
   * externally running Codex / Antigravity sessions (e.g. running in Codex Desktop App)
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
        // Local Obsidian-initiated runs are already tracked live by RelayEngine
        if (this.relay.getActiveRunForFile(contact.filePath)) continue;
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
          // Only trigger external sync if it wasn't taken over by a local Obsidian run
          if (!this.relay.getActiveRunForFile(fp)) {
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
        if (!adapter) continue;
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
          // Never pull partial external turns while Obsidian OR external Codex/AGY App is actively running this thread
          if (this.relay.getActiveRunForFile(contact.filePath)) continue;
          if (this.externalRuns.has(contact.filePath)) continue;
          const summary = summaryMap.get(contact.threadId);
          if (!summary) continue;
          if (!(await this.vault.exists(contact.filePath))) continue;

          const currentDoc = await this.vault.read(contact.filePath);
          const { data } = splitFrontmatter(currentDoc);
          const cursor =
            typeof data.last_synced_turn === "string"
              ? data.last_synced_turn
              : undefined;

          const newTurns = await adapter.fetchExternalTurns(
            summary,
            cursor,
            30
          );
          if (newTurns.length === 0) continue;

          const isActive = this.vault.getActiveFilePath() === contact.filePath;
          let appended = 0;
          await this.vault.process(contact.filePath, (latest) => {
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
              await this.relay.pushInboxNotice({
                uid: hashReceipt("ext-sync", contact.filePath, lastTurn.id),
                title: `@${contact.handle} 有 ${appended} 条新外部同步消息`,
                targetPath: contact.filePath,
              });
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
   * When the user checks `- [x]` on the latest item for a Thread inside `Agent Inbox.md`
   * (desktop or mobile), clear `status: unread` back to `idle` on that Thread note.
   * Crucially, resolves wikilinks FIRST and checks the newest (top-most) Inbox entry per
   * canonical Thread path so historical `- [x]` items never overwrite brand-new unread replies!
   */
  async syncReadReceiptsFromInbox(): Promise<number> {
    const settings = this.getSettings();
    if (!(await this.vault.exists(settings.inboxPath))) return 0;
    const inboxContent = await this.vault.read(settings.inboxPath);
    const entries = extractInboxEntries(inboxContent);

    const latestCheckedByPath = new Map<string, boolean>();
    for (const entry of entries) {
      const resolved = (await this.vault.exists(entry.rawTarget))
        ? entry.rawTarget
        : await this.vault.resolveLinkPath(entry.rawTarget, settings.inboxPath);
      if (!resolved) continue;
      // Entries are newest-first; the first occurrence decides whether this Thread's latest notice is read.
      if (!latestCheckedByPath.has(resolved)) {
        latestCheckedByPath.set(resolved, entry.checked);
      }
    }

    let cleared = 0;
    for (const [resolved, isLatestChecked] of latestCheckedByPath.entries()) {
      if (!isLatestChecked) continue;
      if (!(await this.vault.exists(resolved))) continue;

      const doc = await this.vault.read(resolved);
      const { data } = splitFrontmatter(doc);
      if (data.status === "unread") {
        await this.vault.process(resolved, (latest) =>
          updateFrontmatter(latest, { status: "idle", updated: formatTimestamp() })
        );
        this.contacts.upsertFromDocument(
          resolved,
          await this.vault.read(resolved)
        );
        cleared++;
      }
    }

    return cleared;
  }
}

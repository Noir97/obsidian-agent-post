import {
  AgentAdapter,
  AgentPostSettings,
  ExternalThreadSummary,
  ProviderId,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  appendExternalTurns,
  extractCheckedInboxTargets,
  formatTimestamp,
} from "../protocol/formatter";
import { hashReceipt } from "../protocol/markdown";
import { ContactsRegistry } from "../registry/contacts";
import { RelayEngine } from "./relay";

/**
 * Periodically pulls new turns from externally active Codex / Antigravity threads
 * that the user has bound into Obsidian, appending them BEFORE any bottom draft.
 * Also syncs checked-off Inbox items back to thread frontmatter (`unread -> idle`).
 */
export class ExternalSyncEngine {
  private syncing = false;

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private adapters: Record<ProviderId, AgentAdapter>,
    private relay: RelayEngine,
    private getSettings: () => AgentPostSettings
  ) {}

  async syncBoundThreads(): Promise<number> {
    if (this.syncing) return 0;
    const settings = this.getSettings();
    if (settings.paused) return 0;

    this.syncing = true;
    let totalAppended = 0;

    try {
      const boundContacts = this.contacts
        .listAll(false)
        .filter((c) => Boolean(c.threadId) && Boolean(c.filePath));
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
          // Never pull partial external turns while Obsidian is actively running this thread
          if (this.relay.getActiveRunForFile(contact.filePath)) continue;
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
   * When the user checks `- [x]` on an item inside `Agent Inbox.md` (desktop or mobile),
   * clear `status: unread` back to `idle` on the linked Thread note.
   */
  async syncReadReceiptsFromInbox(): Promise<number> {
    const settings = this.getSettings();
    if (!(await this.vault.exists(settings.inboxPath))) return 0;
    const inboxContent = await this.vault.read(settings.inboxPath);
    const checkedTargets = extractCheckedInboxTargets(inboxContent);
    let cleared = 0;

    for (const targetPath of checkedTargets) {
      const resolved =
        (await this.vault.exists(targetPath))
          ? targetPath
          : await this.vault.resolveLinkPath(targetPath, settings.inboxPath);
      if (!resolved || !(await this.vault.exists(resolved))) continue;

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

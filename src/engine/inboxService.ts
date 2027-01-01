import { AgentPostSettings, VaultBridge } from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  extractInboxEntries,
  formatTimestamp,
  prependInboxNotice,
  renderInitialInbox,
  resolveLatestInboxCheckedTargets,
} from "../protocol/formatter";
import { ContactsRegistry } from "../registry/contacts";

export interface InboxNoticeInput {
  uid: string;
  title: string;
  targetPath: string;
  targetHeading?: string;
  sourcePath?: string;
}

export interface InboxWriter {
  pushNotice(opts: InboxNoticeInput): Promise<void>;
}

/**
 * Single Source of Truth for Agent Inbox notifications and `unread -> idle` read transitions.
 *
 * Crucially, `markReadIfUnread()` checks `status === "unread"` INSIDE `vault.process()`,
 * guaranteeing that a stale Inbox checkoff or delayed file-open event can NEVER clobber
 * a concurrent transition to `running`, `waiting`, or `error`.
 */
export class InboxService implements InboxWriter {
  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private getSettings: () => AgentPostSettings
  ) {}

  async pushNotice(opts: InboxNoticeInput): Promise<void> {
    const settings = this.getSettings();
    const inboxDir = settings.inboxPath.includes("/")
      ? settings.inboxPath.slice(0, settings.inboxPath.lastIndexOf("/"))
      : "";
    if (inboxDir) {
      await this.vault.ensureFolder(inboxDir);
    }
    if (!(await this.vault.exists(settings.inboxPath))) {
      await this.vault.create(
        settings.inboxPath,
        renderInitialInbox(settings.basePath)
      );
    }
    await this.vault.process(settings.inboxPath, (doc) =>
      prependInboxNotice(doc, opts)
    );
  }

  /**
   * Atomically transitions a Thread or Room from `status: unread` -> `status: idle`.
   * Re-verifies `latest.status === "unread"` inside `vault.process()` so concurrent
   * `running` / `waiting` / `error` transitions are never overwritten.
   */
  async markReadIfUnread(
    filePath: string,
    opts?: { touchUpdated?: boolean }
  ): Promise<boolean> {
    if (!(await this.vault.exists(filePath))) return false;
    let changed = false;
    await this.vault.process(filePath, (latest) => {
      const { data } = splitFrontmatter(latest);
      if (
        (data.type !== "agent-thread" && data.type !== "agent-room") ||
        data.status !== "unread"
      ) {
        return latest;
      }
      changed = true;
      return updateFrontmatter(
        latest,
        opts?.touchUpdated
          ? { status: "idle", updated: formatTimestamp() }
          : { status: "idle" }
      );
    });
    if (changed && (await this.vault.exists(filePath))) {
      this.contacts.upsertFromDocument(filePath, await this.vault.read(filePath));
    }
    return changed;
  }

  /**
   * Syncs checked `- [x]` items in `Agent Inbox.md` back to Thread frontmatter (`unread -> idle`).
   * Resolves wikilinks FIRST and evaluates only the newest (top-most) Inbox entry per canonical path.
   */
  async syncReadReceiptsFromInbox(): Promise<number> {
    const settings = this.getSettings();
    if (!(await this.vault.exists(settings.inboxPath))) return 0;
    const inboxContent = await this.vault.read(settings.inboxPath);
    const rawEntries = extractInboxEntries(inboxContent);

    const resolvedEntries: Array<{ targetPath: string; checked: boolean }> = [];
    for (const entry of rawEntries) {
      const resolved = (await this.vault.exists(entry.rawTarget))
        ? entry.rawTarget
        : await this.vault.resolveLinkPath(entry.rawTarget, settings.inboxPath);
      if (!resolved) continue;
      resolvedEntries.push({ targetPath: resolved, checked: entry.checked });
    }

    const targetsToMarkRead = resolveLatestInboxCheckedTargets(resolvedEntries);
    let cleared = 0;
    for (const targetPath of targetsToMarkRead) {
      if (await this.markReadIfUnread(targetPath, { touchUpdated: true })) {
        cleared++;
      }
    }
    return cleared;
  }
}

import {
  AgentContact,
  ContactConflict,
  ThreadStatus,
  VaultBridge,
} from "../types";
import { splitFrontmatter } from "../protocol/frontmatter";
import { normalizeHandle } from "../protocol/markdown";
import {
  ALL_PROVIDER_IDS,
  isProviderId,
  PROVIDER_CATALOG,
} from "../protocol/providers";

const BUILTIN_CONTACTS: AgentContact[] = ALL_PROVIDER_IDS.map((pid) => {
  const meta = PROVIDER_CATALOG[pid];
  return {
    handle: meta.id,
    aliases: [...meta.builtinAliases],
    provider: meta.id,
    threadId: "",
    filePath: "",
    description: meta.builtinDescription,
    status: "idle",
    isBuiltin: true,
  };
});

/**
 * Maintains the live `@handle -> { provider, threadId, filePath }` Agent Contacts Registry
 * derived purely from `type: agent-thread` Markdown files inside the Vault.
 *
 * Single Source of Truth: `byFilePath` holds all named contacts, and `rebuildHandleIndex()`
 * deterministically derives `byHandle` and `conflicts` on every rebuild/upsert/remove
 * so removing either side of a duplicate handle cleanly promotes the surviving contact.
 */
export class ContactsRegistry {
  private byHandle = new Map<string, AgentContact>();
  private byFilePath = new Map<string, AgentContact>();
  private conflicts: ContactConflict[] = [];

  constructor() {
    this.rebuildHandleIndex();
  }

  private rebuildHandleIndex(): void {
    this.byHandle.clear();
    this.conflicts = [];

    // Seed built-in generic providers first; named contacts override them
    for (const c of BUILTIN_CONTACTS) {
      this.byHandle.set(c.handle.toLowerCase(), c);
      for (const alias of c.aliases) {
        this.byHandle.set(alias.toLowerCase(), c);
      }
    }

    const ownership = new Map<string, string[]>();
    for (const [filePath, contact] of this.byFilePath.entries()) {
      const keys = Array.from(
        new Set(
          [contact.handle, ...contact.aliases]
            .map((h) => normalizeHandle(h).toLowerCase())
            .filter(Boolean)
        )
      );
      for (const k of keys) {
        const existing = ownership.get(k) ?? [];
        existing.push(filePath);
        ownership.set(k, existing);
        if (existing.length === 1) {
          this.byHandle.set(k, contact);
        }
      }
    }

    for (const [handle, paths] of ownership.entries()) {
      if (paths.length > 1) {
        this.conflicts.push({ handle, filePaths: paths });
      }
    }
  }

  async rebuildFromVault(vault: VaultBridge): Promise<void> {
    const files = await vault.listMarkdownFiles();
    const docs: Array<{ path: string; content: string }> = [];
    for (const f of files) {
      if (f.size > 2_000_000) continue;
      try {
        const content = await vault.read(f.path);
        // Quick cheap filter before full frontmatter parse
        if (content.startsWith("---") && content.includes("agent-thread")) {
          docs.push({ path: f.path, content });
        }
      } catch {
        // Skip unreadable/syncing files safely
      }
    }
    this.rebuildFromDocuments(docs);
  }

  rebuildFromDocuments(docs: Array<{ path: string; content: string }>): void {
    this.byFilePath.clear();
    for (const doc of docs) {
      const contact = this.parseContact(doc.path, doc.content);
      if (contact) {
        this.byFilePath.set(doc.path, contact);
      }
    }
    this.rebuildHandleIndex();
  }

  upsertFromDocument(filePath: string, content: string): AgentContact | null {
    const contact = this.parseContact(filePath, content);
    if (!contact) {
      if (this.byFilePath.delete(filePath)) {
        this.rebuildHandleIndex();
      }
      return null;
    }
    this.byFilePath.set(filePath, contact);
    this.rebuildHandleIndex();
    return contact;
  }

  removeFile(filePath: string): void {
    if (!this.byFilePath.delete(filePath)) return;
    this.rebuildHandleIndex();
  }

  resolve(handleOrAlias: string): AgentContact | null {
    const key = normalizeHandle(handleOrAlias).toLowerCase();
    return this.byHandle.get(key) ?? null;
  }

  getByFilePath(filePath: string): AgentContact | null {
    return this.byFilePath.get(filePath) ?? null;
  }

  listAll(includeBuiltins = true): AgentContact[] {
    const named = Array.from(this.byFilePath.values()).sort((a, b) =>
      a.handle.localeCompare(b.handle)
    );
    return includeBuiltins ? [...named, ...BUILTIN_CONTACTS] : named;
  }

  getKnownHandlesSet(): Set<string> {
    return new Set(this.byHandle.keys());
  }

  getConflicts(): ContactConflict[] {
    return [...this.conflicts];
  }

  isConflicted(handle: string): boolean {
    const key = normalizeHandle(handle).toLowerCase();
    return this.conflicts.some((c) => c.handle === key);
  }

  getStatusCounts(): { unread: number; waiting: number; running: number; error: number } {
    let unread = 0;
    let waiting = 0;
    let running = 0;
    let error = 0;
    for (const c of this.byFilePath.values()) {
      if (c.status === "unread") unread++;
      else if (c.status === "waiting") waiting++;
      else if (c.status === "running") running++;
      else if (c.status === "error") error++;
    }
    return { unread, waiting, running, error };
  }

  private parseContact(filePath: string, content: string): AgentContact | null {
    const { hasFrontmatter, data } = splitFrontmatter(content);
    if (!hasFrontmatter || data.type !== "agent-thread") return null;

    const provider = data.provider;
    if (!isProviderId(provider)) {
      return null;
    }

    const rawHandle =
      typeof data.handle === "string" && data.handle.trim()
        ? normalizeHandle(data.handle)
        : filePath.split("/").pop()?.replace(/\.md$/i, "") ?? "";

    if (!rawHandle) return null;

    const aliases = Array.isArray(data.aliases)
      ? data.aliases.map((a) => normalizeHandle(String(a))).filter(Boolean)
      : [];

    const validStatuses: ThreadStatus[] = [
      "draft",
      "queued",
      "running",
      "waiting",
      "unread",
      "idle",
      "error",
    ];
    const status: ThreadStatus =
      typeof data.status === "string" &&
      validStatuses.includes(data.status as ThreadStatus)
        ? (data.status as ThreadStatus)
        : "idle";

    return {
      handle: rawHandle,
      aliases,
      provider,
      threadId: typeof data.thread_id === "string" ? data.thread_id.trim() : "",
      host:
        typeof data.host === "string" && data.host.trim()
          ? data.host.trim()
          : undefined,
      hostId:
        typeof data.host_id === "string" && data.host_id.trim()
          ? data.host_id.trim()
          : undefined,
      filePath,
      description:
        typeof data.description === "string" ? data.description.trim() : "",
      artifactsDir:
        typeof data.artifacts_dir === "string" && data.artifacts_dir.trim()
          ? data.artifacts_dir.trim().replace(/^\/+|\/+$/g, "")
          : undefined,
      status,
      appSource:
        data.app_source === "desktop-app" || data.app_source === "cli"
          ? data.app_source
          : undefined,
      forkedFrom:
        typeof data.forked_from === "string" && data.forked_from.trim()
          ? data.forked_from.trim()
          : undefined,
      isBuiltin: false,
    };
  }
}

import {
  AgentContact,
  ContactConflict,
  ProviderId,
  ThreadStatus,
  VaultBridge,
} from "../types";
import { splitFrontmatter } from "../protocol/frontmatter";
import { normalizeHandle } from "../protocol/markdown";

const BUILTIN_CONTACTS: AgentContact[] = [
  {
    handle: "codex",
    aliases: [],
    provider: "codex",
    threadId: "",
    filePath: "",
    description: "通用 Codex（新建会话或默认路由）",
    status: "idle",
    isBuiltin: true,
  },
  {
    handle: "agy",
    aliases: ["antigravity"],
    provider: "agy",
    threadId: "",
    filePath: "",
    description: "通用 Antigravity（新建会话或默认路由）",
    status: "idle",
    isBuiltin: true,
  },
  {
    handle: "claude",
    aliases: ["cc"],
    provider: "claude",
    threadId: "",
    filePath: "",
    description: "通用 Claude Code（新建会话或默认路由）",
    status: "idle",
    isBuiltin: true,
  },
  {
    handle: "workbuddy",
    aliases: ["wb", "codebuddy"],
    provider: "workbuddy",
    threadId: "",
    filePath: "",
    description: "通用 WorkBuddy / CodeBuddy（新建会话或默认路由）",
    status: "idle",
    isBuiltin: true,
  },
];

/**
 * Maintains the live `@handle -> { provider, threadId, filePath }` Agent Contacts Registry
 * derived purely from `type: agent-thread` Markdown files inside the Vault.
 */
export class ContactsRegistry {
  private byHandle = new Map<string, AgentContact>();
  private byFilePath = new Map<string, AgentContact>();
  private conflicts: ContactConflict[] = [];

  constructor() {
    this.seedBuiltins();
  }

  private seedBuiltins(): void {
    for (const c of BUILTIN_CONTACTS) {
      this.byHandle.set(c.handle.toLowerCase(), c);
      for (const alias of c.aliases) {
        this.byHandle.set(alias.toLowerCase(), c);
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
    this.byHandle.clear();
    this.byFilePath.clear();
    this.conflicts = [];
    this.seedBuiltins();

    const ownership = new Map<string, string[]>();

    for (const doc of docs) {
      const contact = this.parseContact(doc.path, doc.content);
      if (!contact) continue;
      this.byFilePath.set(doc.path, contact);

      const keys = [contact.handle, ...contact.aliases]
        .map((h) => normalizeHandle(h).toLowerCase())
        .filter(Boolean);

      for (const k of keys) {
        const existing = ownership.get(k) ?? [];
        existing.push(doc.path);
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

  upsertFromDocument(filePath: string, content: string): AgentContact | null {
    const prev = this.byFilePath.get(filePath);
    if (prev) {
      this.removeFile(filePath);
    }
    const contact = this.parseContact(filePath, content);
    if (!contact) return null;

    this.byFilePath.set(filePath, contact);
    const keys = [contact.handle, ...contact.aliases]
      .map((h) => normalizeHandle(h).toLowerCase())
      .filter(Boolean);

    for (const k of keys) {
      const existing = this.byHandle.get(k);
      if (existing && !existing.isBuiltin && existing.filePath !== filePath) {
        const c = this.conflicts.find((x) => x.handle === k);
        if (c) {
          if (!c.filePaths.includes(filePath)) c.filePaths.push(filePath);
        } else {
          this.conflicts.push({
            handle: k,
            filePaths: [existing.filePath, filePath],
          });
        }
      } else {
        this.byHandle.set(k, contact);
      }
    }
    return contact;
  }

  removeFile(filePath: string): void {
    const existing = this.byFilePath.get(filePath);
    if (!existing) return;
    this.byFilePath.delete(filePath);
    for (const [k, v] of this.byHandle.entries()) {
      if (!v.isBuiltin && v.filePath === filePath) {
        this.byHandle.delete(k);
      }
    }
    // Re-seed builtins if shadowed key was removed
    for (const b of BUILTIN_CONTACTS) {
      if (!this.byHandle.has(b.handle.toLowerCase())) {
        this.byHandle.set(b.handle.toLowerCase(), b);
      }
      for (const a of b.aliases) {
        if (!this.byHandle.has(a.toLowerCase())) {
          this.byHandle.set(a.toLowerCase(), b);
        }
      }
    }
    // Clean up resolved conflicts
    this.conflicts = this.conflicts
      .map((c) => ({
        handle: c.handle,
        filePaths: c.filePaths.filter((p) => p !== filePath),
      }))
      .filter((c) => c.filePaths.length > 1);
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
    if (
      provider !== "codex" &&
      provider !== "agy" &&
      provider !== "claude" &&
      provider !== "workbuddy"
    ) {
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
      provider: provider as ProviderId,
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

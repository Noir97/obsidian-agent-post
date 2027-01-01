import { App, Notice, TFile } from "obsidian";
import { AgentPostSettings, VaultBridge } from "../types";
import {
  syncRoomRenamedHandle,
  syncStaleDraftGateHandle,
} from "../protocol/formatter";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import { validateHandle } from "../protocol/markdown";
import { ContactsRegistry } from "../registry/contacts";

/**
 * Unified service owning all Agent rename & Room-cascade flows:
 * 1. Explicit menu/command rename (`renameAgentFileAndHandle`)
 * 2. User renaming `.md` filename in File Explorer (`handleFileRenamed`)
 * 3. User editing `handle:` directly in frontmatter (`syncSingleStaleDraftGate`)
 * 4. Startup stale draft-gate reconciliation (`syncAllStaleDraftGateHandles`)
 */
export class RenameService {
  private internalRenames = new Set<string>();

  constructor(
    private app: App,
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private getSettings: () => AgentPostSettings,
    private onChanged: () => void
  ) {}

  async renameAgentFileAndHandle(
    file: TFile,
    newHandle: string
  ): Promise<string> {
    const existing = this.contacts.resolve(newHandle);
    if (existing && !existing.isBuiltin && existing.filePath !== file.path) {
      new Notice(`通讯录中已存在 @${newHandle}，请换一个名称。`);
      return file.path;
    }

    const oldPath = file.path;
    const parentDir = oldPath.includes("/")
      ? oldPath.slice(0, oldPath.lastIndexOf("/"))
      : this.getSettings().threadsFolder;
    const safeName = newHandle.replace(/[\\/:*?"<>|]/g, "-");
    const targetPath = parentDir ? `${parentDir}/${safeName}.md` : `${safeName}.md`;

    const oldContact = this.contacts.getByFilePath(oldPath);
    const knownWithoutOld = this.contacts.getKnownHandlesSet();
    if (oldContact) {
      knownWithoutOld.delete(oldContact.handle.toLowerCase());
    }
    await this.vault.process(oldPath, (doc) => {
      const updated = updateFrontmatter(doc, { handle: newHandle });
      return syncStaleDraftGateHandle(updated, knownWithoutOld);
    });

    let finalPath = oldPath;
    if (targetPath !== oldPath && !(await this.vault.exists(targetPath))) {
      this.internalRenames.add(targetPath);
      try {
        await this.app.fileManager.renameFile(file, targetPath);
        finalPath = targetPath;
      } finally {
        setTimeout(() => this.internalRenames.delete(targetPath), 3000);
      }
    }

    this.contacts.removeFile(oldPath);
    if (await this.vault.exists(finalPath)) {
      this.contacts.upsertFromDocument(
        finalPath,
        await this.vault.read(finalPath)
      );
    }
    const updatedRooms = oldContact
      ? await this.syncRenamedHandleAcrossRooms(oldContact.handle, newHandle)
      : 0;
    this.onChanged();
    const roomSuffix =
      updatedRooms > 0 ? `，并同步更新了 ${updatedRooms} 个讨论室` : "";
    new Notice(
      `已重命名为 @${newHandle}（文件名与引用链接已同步更新${roomSuffix}）`
    );
    return finalPath;
  }

  async handleFileRenamed(file: TFile, oldPath: string): Promise<void> {
    this.contacts.removeFile(oldPath);
    const isInternal = this.internalRenames.has(file.path);
    let content = await this.app.vault.read(file);
    const { data } = splitFrontmatter(content);
    const stemCheck = validateHandle(file.basename);
    const newStem = stemCheck.normalized;
    const inThreadsFolder = file.path.startsWith(
      `${this.getSettings().threadsFolder}/`
    );

    if (
      !isInternal &&
      inThreadsFolder &&
      data.type === "agent-thread" &&
      stemCheck.ok &&
      typeof data.handle === "string" &&
      data.handle.trim() !== newStem
    ) {
      const oldHandle = data.handle.trim().replace(/^@+/, "");
      const oldHandleLower = oldHandle.toLowerCase();
      const conflict = this.contacts.resolve(newStem);
      if (!conflict || conflict.isBuiltin || conflict.filePath === file.path) {
        const knownWithoutOld = this.contacts.getKnownHandlesSet();
        knownWithoutOld.delete(oldHandleLower);
        await this.vault.process(file.path, (doc) => {
          const updatedFm = updateFrontmatter(doc, { handle: newStem });
          return syncStaleDraftGateHandle(updatedFm, knownWithoutOld);
        });
        content = await this.vault.read(file.path);
        const updatedRooms = await this.syncRenamedHandleAcrossRooms(
          oldHandle,
          newStem
        );
        if (updatedRooms > 0) {
          new Notice(
            `已将 @${oldHandle} → @${newStem} 同步更新至 ${updatedRooms} 个讨论室`
          );
        }
      }
    }

    this.contacts.upsertFromDocument(file.path, content);
    this.onChanged();
  }

  async syncSingleStaleDraftGate(filePath: string): Promise<string> {
    if (!(await this.vault.exists(filePath))) return filePath;
    const prevContact = this.contacts.getByFilePath(filePath);
    const content = await this.vault.read(filePath);
    const { data } = splitFrontmatter(content);
    if (data.type !== "agent-thread") return filePath;

    const newHandle =
      typeof data.handle === "string" ? data.handle.trim().replace(/^@+/, "") : "";

    this.contacts.upsertFromDocument(filePath, content);
    const known = this.contacts.getKnownHandlesSet();
    const synced = syncStaleDraftGateHandle(content, known);
    if (synced !== content) {
      await this.vault.process(filePath, (doc) =>
        syncStaleDraftGateHandle(doc, this.contacts.getKnownHandlesSet())
      );
    }

    const threadsFolder = this.getSettings().threadsFolder;
    if (
      prevContact &&
      newHandle &&
      prevContact.handle !== newHandle &&
      filePath.startsWith(`${threadsFolder}/`) &&
      !this.internalRenames.has(filePath)
    ) {
      await this.syncRenamedHandleAcrossRooms(prevContact.handle, newHandle);
      const safeName = newHandle.replace(/[\\/:*?"<>|]/g, "-");
      const targetPath = `${threadsFolder}/${safeName}.md`;
      const absFile = this.app.vault.getAbstractFileByPath(filePath);
      if (
        absFile instanceof TFile &&
        targetPath !== filePath &&
        !(await this.vault.exists(targetPath))
      ) {
        this.internalRenames.add(targetPath);
        try {
          await this.app.fileManager.renameFile(absFile, targetPath);
          this.contacts.removeFile(filePath);
          this.contacts.upsertFromDocument(
            targetPath,
            await this.vault.read(targetPath)
          );
          return targetPath;
        } finally {
          setTimeout(() => this.internalRenames.delete(targetPath), 3000);
        }
      }
    }

    return filePath;
  }

  async syncAllStaleDraftGateHandles(): Promise<void> {
    const known = this.contacts.getKnownHandlesSet();
    for (const c of this.contacts.listAll(false)) {
      if (!c.filePath || !(await this.vault.exists(c.filePath))) continue;
      const content = await this.vault.read(c.filePath);
      const synced = syncStaleDraftGateHandle(content, known);
      if (synced !== content) {
        await this.vault.process(c.filePath, (doc) =>
          syncStaleDraftGateHandle(doc, this.contacts.getKnownHandlesSet())
        );
      }
    }
  }

  async syncRenamedHandleAcrossRooms(
    oldHandle: string,
    newHandle: string
  ): Promise<number> {
    if (
      !oldHandle ||
      !newHandle ||
      oldHandle.toLowerCase() === newHandle.toLowerCase()
    ) {
      return 0;
    }
    const files = await this.vault.listMarkdownFiles();
    let updatedCount = 0;
    for (const f of files) {
      if (f.size > 2_000_000) continue;
      try {
        const content = await this.vault.read(f.path);
        if (!content.startsWith("---") || !content.includes("agent-room")) {
          continue;
        }
        const next = syncRoomRenamedHandle(content, oldHandle, newHandle);
        if (next !== content) {
          await this.vault.process(f.path, (doc) =>
            syncRoomRenamedHandle(doc, oldHandle, newHandle)
          );
          updatedCount++;
        }
      } catch {
        // Skip unreadable files safely
      }
    }
    return updatedCount;
  }
}

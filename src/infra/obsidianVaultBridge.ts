import { App, FileSystemAdapter, TFile } from "obsidian";
import { VaultBridge, VaultFileStat } from "../types";

/**
 * Obsidian Vault implementation of `VaultBridge`.
 */
export class ObsidianVaultBridge implements VaultBridge {
  constructor(private app: App) {}

  getVaultRootPath(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return typeof process !== "undefined" && typeof process.cwd === "function"
      ? process.cwd()
      : "";
  }

  async exists(filePath: string): Promise<boolean> {
    return Boolean(this.app.vault.getAbstractFileByPath(filePath));
  }

  async read(filePath: string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    return this.app.vault.read(file);
  }

  async create(filePath: string, content: string): Promise<void> {
    const dir = filePath.includes("/")
      ? filePath.slice(0, filePath.lastIndexOf("/"))
      : "";
    if (dir) await this.ensureFolder(dir);
    await this.app.vault.create(filePath, content);
  }

  async modify(filePath: string, content: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    await this.app.vault.modify(file, content);
  }

  async process(
    filePath: string,
    fn: (data: string) => string
  ): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    return this.app.vault.process(file, fn);
  }

  async ensureFolder(folderPath: string): Promise<void> {
    const normalized = folderPath.replace(/^\/+|\/+$/g, "");
    if (!normalized) return;
    const parts = normalized.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {
          // Folder may already exist due to concurrent creation
        }
      }
    }
  }

  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    return this.app.vault.getMarkdownFiles().map((f) => ({
      path: f.path,
      mtime: f.stat.mtime,
      size: f.stat.size,
    }));
  }

  async resolveLinkPath(
    linkPath: string,
    sourcePath: string
  ): Promise<string | null> {
    const file = this.app.metadataCache.getFirstLinkpathDest(
      linkPath,
      sourcePath
    );
    return file ? file.path : null;
  }

  getActiveFilePath(): string | null {
    // Only consider a file actively read when this Obsidian window actually has focus;
    // leaving a Thread open on an unfocused Mac must not swallow `unread` badges on Mobile.
    if (
      typeof document !== "undefined" &&
      typeof document.hasFocus === "function" &&
      !document.hasFocus()
    ) {
      return null;
    }
    return this.app.workspace.getActiveFile()?.path ?? null;
  }
}

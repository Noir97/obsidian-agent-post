import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CodexAdapter } from "../src/adapters/codex";
import { AgyAdapter } from "../src/adapters/agy";
import { runQuickCommand, resolveExecutable } from "../src/adapters/base";
import { DEFAULT_SETTINGS, VaultBridge, VaultFileStat } from "../src/types";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { RelayEngine } from "../src/engine/relay";
import { renderNewThreadDocument } from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";

class DiskVaultBridge implements VaultBridge {
  constructor(private root: string) {}
  getVaultRootPath(): string {
    return this.root;
  }
  private abs(p: string): string {
    return path.join(this.root, p);
  }
  async exists(p: string): Promise<boolean> {
    return fs.existsSync(this.abs(p));
  }
  async read(p: string): Promise<string> {
    return fs.readFileSync(this.abs(p), "utf8");
  }
  async create(p: string, content: string): Promise<void> {
    fs.mkdirSync(path.dirname(this.abs(p)), { recursive: true });
    fs.writeFileSync(this.abs(p), content, "utf8");
  }
  async modify(p: string, content: string): Promise<void> {
    fs.writeFileSync(this.abs(p), content, "utf8");
  }
  async process(p: string, fn: (data: string) => string): Promise<string> {
    const next = fn(await this.read(p));
    await this.modify(p, next);
    return next;
  }
  async ensureFolder(folderPath: string): Promise<void> {
    fs.mkdirSync(this.abs(folderPath), { recursive: true });
  }
  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    const out: VaultFileStat[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) {
          const st = fs.statSync(full);
          out.push({
            path: path.relative(this.root, full).split(path.sep).join("/"),
            mtime: st.mtimeMs,
            size: st.size,
          });
        }
      }
    };
    walk(this.root);
    return out;
  }
  async resolveLinkPath(linkPath: string): Promise<string | null> {
    const clean = linkPath.endsWith(".md") ? linkPath : `${linkPath}.md`;
    if (fs.existsSync(this.abs(clean))) return clean;
    return null;
  }
  getActiveFilePath(): string | null {
    return null;
  }
}

const LIVE = process.env.RUN_LIVE_CLI_TESTS === "1";

describe.skipIf(!LIVE)("Live local CLI integration tests (Codex + Antigravity)", () => {
  it(
    "CodexAdapter: detects runtime, discovers external threads, creates and resumes a real thread",
    async () => {
      const codex = new CodexAdapter(() => "");
      const status = await codex.detectRuntime();
      expect(status.available).toBe(true);
      expect(status.executablePath).toBeTruthy();

      const external = await codex.listExternalThreads(10);
      expect(external.length).toBeGreaterThan(0);

      // Turn 1: create new thread
      const r1 = await codex.sendTurn({
        prompt: "Remember the secret code APOLLO91 and reply with exactly: CODEX_LIVE_1",
        cwd: os.tmpdir(),
        vaultPath: os.tmpdir(),
        permissionMode: "read-only",
      });
      expect(r1.threadId).toBeTruthy();
      expect(r1.replyText).toContain("CODEX_LIVE_1");

      // Turn 2: resume the SAME thread and verify memory
      try {
        const r2 = await codex.sendTurn({
          threadId: r1.threadId,
          prompt: "What secret code did I tell you? Reply with only the code.",
          cwd: os.tmpdir(),
          vaultPath: os.tmpdir(),
          permissionMode: "read-only",
        });
        expect(r2.threadId).toBe(r1.threadId);
        expect(r2.replyText).toContain("APOLLO91");
      } finally {
        const bin = resolveExecutable("codex");
        if (bin && r1.threadId) {
          await runQuickCommand(bin, ["archive", r1.threadId], 5000);
        }
      }
    },
    180_000
  );

  it(
    "AgyAdapter: detects runtime, discovers external threads, creates and resumes a real conversation",
    async () => {
      const agy = new AgyAdapter(() => "");
      const status = await agy.detectRuntime();
      expect(status.available).toBe(true);
      expect(status.executablePath).toBeTruthy();

      const external = await agy.listExternalThreads(10);
      expect(external.length).toBeGreaterThan(0);

      const r1 = await agy.sendTurn({
        prompt: "Remember the secret code ORION84 and reply with exactly: AGY_LIVE_1",
        cwd: os.tmpdir(),
        vaultPath: os.tmpdir(),
        permissionMode: "read-only",
        model: "gemini-4-hydrogen-low",
      });
      expect(r1.threadId).toBeTruthy();
      expect(r1.replyText).toContain("AGY_LIVE_1");

      try {
        const r2 = await agy.sendTurn({
          threadId: r1.threadId,
          prompt: "What secret code did I tell you? Reply with only the code.",
          cwd: os.tmpdir(),
          vaultPath: os.tmpdir(),
          permissionMode: "read-only",
          model: "gemini-4-hydrogen-low",
        });
        expect(r2.threadId).toBe(r1.threadId);
        expect(r2.replyText).toContain("ORION84");
      } finally {
        const bin = resolveExecutable("agy");
        if (bin && r1.threadId) {
          await runQuickCommand(bin, ["conversations", "clean", "-y", r1.threadId], 5000);
        }
      }
    },
    180_000
  );

  it(
    "Live Cross-Agent Disk Vault E2E: User -> @架构师 (AGY) -> human-gated checkbox -> @审查官 (Codex) -> embed back",
    async () => {
      const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "ap-live-vault-"));
      const vault = new DiskVaultBridge(tmpVault);
      const codex = new CodexAdapter(() => "");
      const agy = new AgyAdapter(() => "");
      let agyConvId = "";
      let codexThreadId = "";

      try {
        const archPath = "Agent Post/Threads/架构师.md";
        const revPath = "Agent Post/Threads/审查官.md";

        await vault.create(
          archPath,
          renderNewThreadDocument({
            handle: "架构师",
            provider: "agy",
            description: "负责系统架构设计",
          })
            .replace(
              "## @me\n\n\n",
              "## @me\n\n用一句话总结 Append-Only Markdown 的优点，并在回复最后单独另起一行严格输出：`- [ ] @审查官 请用一句话评价上面架构师的观点`（不要加代码块）。\n\n"
            )
            .replace("- [ ] 发送给 @架构师", "- [x] 发送给 @架构师")
        );

        await vault.create(
          revPath,
          renderNewThreadDocument({
            handle: "审查官",
            provider: "codex",
            description: "负责方案审查",
          })
        );

        const contacts = new ContactsRegistry();
        await contacts.rebuildFromVault(vault);
        const relay = new RelayEngine(
          vault,
          contacts,
          new ReceiptStore(),
          { codex, agy },
          () => ({
            ...DEFAULT_SETTINGS,
            defaultThreadPermission: "read-only",
            inlineMentionPermission: "read-only",
            agyModel: "gemini-4-hydrogen-low",
          })
        );

        // 1. User ticks draft gate -> real AGY responds & proposes delegation to @审查官
        expect(await relay.processFile(archPath)).toBe(1);
        const archAfter1 = await vault.read(archPath);
        const fm1 = splitFrontmatter(archAfter1).data;
        agyConvId = String(fm1.thread_id || "");
        expect(agyConvId).toBeTruthy();
        expect(archAfter1).toContain("- [ ] @审查官");
        expect(fm1.status).toBe("waiting");

        // 2. Human reviews and ticks the standalone `- [ ] @审查官 ...` line in @架构师's reply
        const ticked = archAfter1.replace(/^- \[ \] @审查官/m, "- [x] @审查官");
        expect(ticked).not.toBe(archAfter1);
        await vault.modify(archPath, ticked);
        expect(await relay.processFile(archPath)).toBe(1);

        const revAfter = await vault.read(revPath);
        codexThreadId = String(splitFrontmatter(revAfter).data.thread_id || "");
        expect(codexThreadId).toBeTruthy();
        expect(revAfter).toContain("### T001 · @审查官");

        const archAfter2 = await vault.read(archPath);
        expect(archAfter2).toMatch(/!\[\[Agent Post\/Threads\/审查官#T001 · @审查官 · /);
        expect(archAfter2).toContain("- [ ] 将以上回复回传给 @架构师");
      } finally {
        const agyBin = resolveExecutable("agy");
        if (agyBin && agyConvId) {
          await runQuickCommand(agyBin, ["conversations", "clean", "-y", agyConvId], 5000);
        }
        const codexBin = resolveExecutable("codex");
        if (codexBin && codexThreadId) {
          await runQuickCommand(codexBin, ["archive", codexThreadId], 5000);
        }
        fs.rmSync(tmpVault, { recursive: true, force: true });
      }
    },
    240_000
  );
});

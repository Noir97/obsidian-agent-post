import { describe, expect, it } from "vitest";
import { evaluateHostOwnership } from "../src/registry/device";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  LocalDeviceConfig,
  ProviderId,
  VaultBridge,
  VaultFileStat,
} from "../src/types";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { RelayEngine } from "../src/engine/relay";
import { renderNewThreadDocument } from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";

const HOST_A: LocalDeviceConfig = {
  hostId: "mac-aaaa1111",
  hostName: "Work-MacBook",
  role: "runner",
  codexPath: "",
  agyPath: "",
  claudePath: "",
  workbuddyPath: "",
  opencodePath: "",
  dshPath: "",
  acpCommand: "",
};

const HOST_B: LocalDeviceConfig = {
  hostId: "win-bbbb2222",
  hostName: "Home-Desktop",
  role: "runner",
  codexPath: "",
  agyPath: "",
  claudePath: "",
  workbuddyPath: "",
  opencodePath: "",
  dshPath: "",
  acpCommand: "",
};

const CLIENT_C: LocalDeviceConfig = {
  hostId: "mac-cccc3333",
  hostName: "Travel-Air",
  role: "client",
  codexPath: "",
  agyPath: "",
  claudePath: "",
  workbuddyPath: "",
  opencodePath: "",
  dshPath: "",
  acpCommand: "",
};

class SimpleVault implements VaultBridge {
  files = new Map<string, string>();
  getVaultRootPath(): string {
    return "/mock-vault";
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(p);
  }
  async read(p: string): Promise<string> {
    const v = this.files.get(p);
    if (v === undefined) throw new Error(`Missing ${p}`);
    return v;
  }
  async create(p: string, content: string): Promise<void> {
    this.files.set(p, content);
  }
  async modify(p: string, content: string): Promise<void> {
    this.files.set(p, content);
  }
  async process(p: string, fn: (data: string) => string): Promise<string> {
    const next = fn(await this.read(p));
    this.files.set(p, next);
    return next;
  }
  async ensureFolder(): Promise<void> {}
  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    return Array.from(this.files.entries())
      .filter(([k]) => k.endsWith(".md"))
      .map(([path, c]) => ({ path, mtime: Date.now(), size: c.length }));
  }
  async resolveLinkPath(): Promise<string | null> {
    return null;
  }
  getActiveFilePath(): string | null {
    return null;
  }
}

describe("Multi-Host Ownership & Isolation", () => {
  it("enforces deterministic ownership across runner hosts, client-only devices, legacy threads, and new unassigned threads", () => {
    // 1. Client-only device never executes anything
    expect(
      evaluateHostOwnership({
        device: CLIENT_C,
        defaultHostId: HOST_A.hostId,
        targetHostId: HOST_A.hostId,
        targetHostName: HOST_A.hostName,
      })
    ).toEqual({
      action: "skip",
      reason: "client-only",
      ownerLabel: "Work-MacBook",
    });

    // 2. Explicit host_id routing: Host A runs, Host B skips
    expect(
      evaluateHostOwnership({
        device: HOST_A,
        defaultHostId: HOST_A.hostId,
        targetHostId: HOST_A.hostId,
        targetHostName: HOST_A.hostName,
      })
    ).toEqual({ action: "run" });

    expect(
      evaluateHostOwnership({
        device: HOST_B,
        defaultHostId: HOST_A.hostId,
        targetHostId: HOST_A.hostId,
        targetHostName: HOST_A.hostName,
      })
    ).toEqual({
      action: "skip",
      reason: "remote-host",
      ownerLabel: "Work-MacBook",
    });

    // 3. Legacy bound thread without host_id: only the machine with local thread_id runs & backfills
    expect(
      evaluateHostOwnership({
        device: HOST_B,
        defaultHostId: HOST_A.hostId,
        targetThreadId: "codex_only_on_A",
        hasLocalThread: false,
      })
    ).toEqual({ action: "skip", reason: "missing-local-thread" });

    expect(
      evaluateHostOwnership({
        device: HOST_A,
        defaultHostId: HOST_A.hostId,
        targetThreadId: "codex_only_on_A",
        hasLocalThread: true,
      })
    ).toEqual({ action: "run", backfillHost: true });

    // 4. Brand-new unassigned thread (no host, no thread_id): only defaultHostId claims it
    expect(
      evaluateHostOwnership({
        device: HOST_B,
        defaultHostId: HOST_A.hostId,
      })
    ).toEqual({
      action: "skip",
      reason: "not-default-host",
      ownerLabel: HOST_A.hostId,
    });

    expect(
      evaluateHostOwnership({
        device: HOST_A,
        defaultHostId: HOST_A.hostId,
      })
    ).toEqual({ action: "run", backfillHost: true });
  });

  it("prevents Host B from claiming or erroring on Host A's thread in RelayEngine, then lets Host A run and backfill host metadata", async () => {
    const vault = new SimpleVault();
    const threadPath = "Agent Post/Threads/LegacyCodex.md";
    const doc = renderNewThreadDocument({
      handle: "LegacyCodex",
      provider: "codex",
      threadId: "thr_only_on_host_a",
    })
      .replace("## @me\n\n\n", "## @me\n\n请帮我检查最新状态\n\n")
      .replace("- [ ] 发送给 @LegacyCodex", "- [x] 发送给 @LegacyCodex");
    await vault.create(threadPath, doc);

    const makeAdapter = (id: ProviderId, ownsLocal: boolean): AgentAdapter => ({
      id,
      detectRuntime: async () => ({ provider: id, available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      hasLocalThread: async () => ownsLocal,
      sendTurn: async (req) => ({
        threadId: req.threadId || "new_thr",
        replyText: `handled by ${ownsLocal ? "HOST_A" : "HOST_B"}`,
        durationMs: 300,
        toolsUsed: [],
      }),
    });

    const settings = { ...DEFAULT_SETTINGS, defaultHostId: HOST_A.hostId };

    // Host B scans first: does NOT have local thread -> must silently skip without modifying doc!
    const contactsB = new ContactsRegistry();
    await contactsB.rebuildFromVault(vault);
    const relayB = new RelayEngine(
      vault,
      contactsB,
      new ReceiptStore(),
      { codex: makeAdapter("codex", false), agy: makeAdapter("agy", false) },
      () => settings,
      {},
      () => HOST_B
    );
    expect(await relayB.processFile(threadPath)).toBe(0);
    // Document remains untouched (`- [x]` still waiting for Host A!)
    expect(await vault.read(threadPath)).toContain("- [x] 发送给 @LegacyCodex");

    // Host A scans next: HAS local thread -> executes and backfills host/host_id!
    const contactsA = new ContactsRegistry();
    await contactsA.rebuildFromVault(vault);
    const relayA = new RelayEngine(
      vault,
      contactsA,
      new ReceiptStore(),
      { codex: makeAdapter("codex", true), agy: makeAdapter("agy", true) },
      () => settings,
      {},
      () => HOST_A
    );
    expect(await relayA.processFile(threadPath)).toBe(1);
    const after = await vault.read(threadPath);
    expect(after).toContain("handled by HOST_A");
    const fm = splitFrontmatter(after).data;
    expect(fm.host).toBe("Work-MacBook");
    expect(fm.host_id).toBe("mac-aaaa1111");
  });
});

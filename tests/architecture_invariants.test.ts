import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EditorState, StateField } from "@codemirror/state";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  ExternalThreadSummary,
  ExternalTurn,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
  VaultBridge,
  VaultFileStat,
} from "../src/types";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { loadLocalDeviceConfig } from "../src/registry/device";
import { InboxService } from "../src/engine/inboxService";
import { RelayEngine } from "../src/engine/relay";
import { ExternalSyncEngine } from "../src/engine/sync";
import {
  appendExternalTurns,
  renderNewRoomDocument,
  renderNewThreadDocument,
  switchDraftGateTarget,
} from "../src/protocol/formatter";
import {
  buildAgentEnvelope,
  computeEnvelopeBootstrapHash,
} from "../src/protocol/envelope";
import { splitFrontmatter, updateFrontmatter } from "../src/protocol/frontmatter";
import { findDraftZone, scanTriggers } from "../src/protocol/markdown";
import {
  readJsonlTailLines,
  sliceExternalTurns,
} from "../src/adapters/shared/adapterUtils";
import {
  EditorInfoLike,
  resolveEditorFilePath,
  ThreadWidgetCallbacks,
} from "../src/ui/threadWidget";

class FaultInjectableVault implements VaultBridge {
  files = new Map<string, string>();
  activeFile: string | null = null;
  onBeforeProcess?: (path: string, vault: FaultInjectableVault) => void;
  failNextReadFor?: string;

  getVaultRootPath(): string {
    return "/mock-vault";
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(p);
  }
  async read(p: string): Promise<string> {
    if (this.failNextReadFor === p) {
      this.failNextReadFor = undefined;
      throw new Error("simulated transient vault read error");
    }
    const v = this.files.get(p);
    if (v === undefined) throw new Error(`Missing file: ${p}`);
    return v;
  }
  async create(p: string, content: string): Promise<void> {
    this.files.set(p, content);
  }
  async modify(p: string, content: string): Promise<void> {
    this.files.set(p, content);
  }
  async process(p: string, fn: (data: string) => string): Promise<string> {
    this.onBeforeProcess?.(p, this);
    const next = fn(await this.read(p));
    this.files.set(p, next);
    return next;
  }
  async ensureFolder(_folder: string): Promise<void> {}
  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    return Array.from(this.files.entries())
      .filter(([k]) => k.endsWith(".md"))
      .map(([path, content]) => ({
        path,
        mtime: Date.now(),
        size: content.length,
      }));
  }
  async resolveLinkPath(linkPath: string): Promise<string | null> {
    const clean = linkPath.endsWith(".md") ? linkPath : `${linkPath}.md`;
    return this.files.has(clean) ? clean : null;
  }
  getActiveFilePath(): string | null {
    return this.activeFile;
  }
}

describe("Architecture Invariants (P0 & P1 Astra Audit)", () => {
  it("P0-1: markReadIfUnread never clobbers concurrent running/waiting/error status inside vault.process", async () => {
    const vault = new FaultInjectableVault();
    const fp = "Agent Post/Threads/Architect.md";
    await vault.create(
      fp,
      updateFrontmatter(
        renderNewThreadDocument({
          handle: "Architect",
          provider: "codex",
          threadId: "thr_1",
        }),
        { status: "unread" }
      )
    );
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const inbox = new InboxService(vault, contacts, () => DEFAULT_SETTINGS);

    // Simulate status transitioning to "running" right before vault.process executes
    vault.onBeforeProcess = (p, v) => {
      if (p === fp) {
        v.files.set(p, updateFrontmatter(v.files.get(p)!, { status: "running" }));
      }
    };

    const changed = await inbox.markReadIfUnread(fp);
    expect(changed).toBe(false);
    expect(splitFrontmatter(await vault.read(fp)).data.status).toBe("running");
  });

  it("P0-2: stale external sync cannot roll back last_synced_turn or write after thread rebind", async () => {
    const vault = new FaultInjectableVault();
    const fp = "Agent Post/Threads/Mentor.md";
    await vault.create(
      fp,
      renderNewThreadDocument({
        handle: "Mentor",
        provider: "codex",
        threadId: "thr_orig",
        lastSyncedTurn: "codex_line_1",
      })
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((r) => {
      fetchStarted = r;
    });

    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async (): Promise<ExternalThreadSummary[]> => [
        {
          provider: "codex",
          externalId: "thr_orig",
          title: "Mentor",
          preview: "",
          updatedAt: Date.now(),
        },
      ],
      fetchExternalTurns: async (): Promise<ExternalTurn[]> => {
        fetchStarted();
        await fetchGate;
        return [{ id: "codex_line_3", role: "assistant", text: "Stale external turn" }];
      },
      sendTurn: async (): Promise<SendTurnResult> => ({
        threadId: "thr_orig",
        replyText: "ok",
        durationMs: 100,
        toolsUsed: [],
      }),
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );
    const sync = new ExternalSyncEngine(
      vault,
      contacts,
      { codex },
      relay.runs,
      () => DEFAULT_SETTINGS
    );

    // 1. Start sync while cursor = codex_line_1
    const syncPromise = sync.syncBoundThreads();
    await fetchStartedPromise;

    // 2. While fetchExternalTurns is in-flight, local reply advances cursor to codex_line_8
    await vault.modify(
      fp,
      updateFrontmatter(await vault.read(fp), {
        last_synced_turn: "codex_line_8",
      })
    );

    releaseFetch();
    expect(await syncPromise).toBe(0);

    const after = await vault.read(fp);
    expect(splitFrontmatter(after).data.last_synced_turn).toBe("codex_line_8");
    expect(after).not.toContain("Stale external turn");
  });

  it("P0-2 + P1-1: Room calling a bound @Agent blocks concurrent external sync on that Agent's Thread", async () => {
    const vault = new FaultInjectableVault();
    const agentPath = "Agent Post/Threads/Coder.md";
    const roomPath = "Agent Post/Rooms/DevRoom.md";

    await vault.create(
      agentPath,
      renderNewThreadDocument({
        handle: "Coder",
        provider: "codex",
        threadId: "codex_coder_1",
        lastSyncedTurn: "codex_line_1",
      })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({
        title: "DevRoom",
        participants: ["Coder"],
      })
        .replace("## @me\n\n\n", "## @me\n\nReview the architecture\n\n")
        .replace("- [ ] 发送给 @Coder", "- [x] 发送给 @Coder")
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let releaseRun!: () => void;
    const runGate = new Promise<void>((r) => {
      releaseRun = r;
    });
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((r) => {
      runStarted = r;
    });

    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [
        {
          provider: "codex",
          externalId: "codex_coder_1",
          title: "Coder",
          preview: "",
          updatedAt: Date.now(),
        },
      ],
      fetchExternalTurns: async () => [
        { id: "codex_line_2", role: "assistant", text: "Should NOT sync while Room runs" },
      ],
      sendTurn: async (_req: SendTurnRequest) => {
        runStarted();
        await runGate;
        return {
          threadId: "codex_coder_1",
          replyText: "Room reply done",
          durationMs: 200,
          toolsUsed: [],
        };
      },
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );
    const sync = new ExternalSyncEngine(
      vault,
      contacts,
      { codex },
      relay.runs,
      () => DEFAULT_SETTINGS
    );

    const roomPromise = relay.processFile(roomPath);
    await runStartedPromise;

    // Coder's Thread MUST be marked busy & visible as running in File Explorer even though
    // the active run originated in DevRoom.md, with DevRoom.md as the source.
    expect(relay.runs.isTargetBusy(agentPath, "codex_coder_1")).toBe(true);
    expect(relay.getActiveRunForFile(roomPath)?.targetHandle).toBe("Coder");
    expect(relay.getActiveRunForFile(agentPath)).toBeUndefined();
    expect(relay.getActiveRunAffectingFile(agentPath)?.filePath).toBe(roomPath);
    expect(await sync.syncBoundThreads()).toBe(0);
    expect(await vault.read(agentPath)).not.toContain("Should NOT sync while Room runs");

    releaseRun();
    expect(await roomPromise).toBe(1);
    expect(relay.runs.isTargetBusy(agentPath, "codex_coder_1")).toBe(false);
    expect(relay.getActiveRunAffectingFile(agentPath)).toBeUndefined();
  });

  it("P0-3: appendExternalTurns keeps distinct-ID repeated short turns while suppressing genuine single local echo", () => {
    const doc = renderNewThreadDocument({
      handle: "Mentor",
      provider: "codex",
      threadId: "thr_1",
    });

    // Two distinct external turns with the exact same short text "OK"
    const res1 = appendExternalTurns(
      doc,
      [
        { id: "codex_line_1", role: "assistant", text: "OK" },
        { id: "codex_line_2", role: "assistant", text: "OK" },
      ],
      "Mentor",
      "codex",
      true
    );
    expect(res1.appendedCount).toBe(2);
    expect(res1.updatedMarkdown).toContain("ap:turn=codex_line_1");
    expect(res1.updatedMarkdown).toContain("ap:turn=codex_line_2");

    // Re-syncing the same IDs stays strictly idempotent
    const res2 = appendExternalTurns(
      res1.updatedMarkdown,
      [
        { id: "codex_line_1", role: "assistant", text: "OK" },
        { id: "codex_line_2", role: "assistant", text: "OK" },
      ],
      "Mentor",
      "codex",
      true
    );
    expect(res2.appendedCount).toBe(0);

    // Invalidated cursor returns empty slice instead of replaying history
    expect(
      sliceExternalTurns(
        [
          { id: "codex_line_1", role: "user", text: "Old" },
          { id: "codex_line_2", role: "assistant", text: "Reply" },
        ],
        "codex_line_999",
        10
      )
    ).toEqual([]);
  });

  it("P0-4: aborts cleanly if user unchecks/edits draft before commit, settles receipt on post-claim fault, and allows repeated inline mentions", async () => {
    // 1. Repeated identical inline `- [x] @Coder repeat` in the same note gets distinct receiptKey
    const noteWithRepeat = [
      "- [x] @Coder repeat %% ap:done=oldreceipt123 %%",
      "",
      "- [x] @Coder repeat",
    ].join("\n");
    const known = new Set(["coder"]);
    const firstScan = scanTriggers("- [x] @Coder repeat\n", {
      filePath: "Note.md",
      autoTriggerHiddenComments: true,
      knownHandles: known,
    });
    const secondScan = scanTriggers(noteWithRepeat, {
      filePath: "Note.md",
      autoTriggerHiddenComments: true,
      knownHandles: known,
    });
    expect(secondScan).toHaveLength(1);
    expect(secondScan[0].receiptKey).not.toBe(firstScan[0].receiptKey);

    // 2. Draft edited & unchecked between scan and vault.process commit -> aborts without clobbering new draft
    const vault = new FaultInjectableVault();
    const fp = "Agent Post/Threads/Coder.md";
    await vault.create(
      fp,
      renderNewThreadDocument({
        handle: "Coder",
        provider: "codex",
        threadId: "c1",
      })
        .replace("## @me\n\n\n", "## @me\n\nOld prompt\n\n")
        .replace("- [ ] 发送给 @Coder", "- [x] 发送给 @Coder")
    );
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const receipts = new ReceiptStore();
    let sendCalls = 0;
    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async (): Promise<RuntimeStatus> => ({
        provider: "codex",
        available: true,
      }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async () => {
        sendCalls++;
        return { threadId: "c1", replyText: "should not send", durationMs: 10, toolsUsed: [] };
      },
    };
    const relay = new RelayEngine(
      vault,
      contacts,
      receipts,
      { codex },
      () => DEFAULT_SETTINGS
    );

    vault.onBeforeProcess = (p, v) => {
      if (p === fp) {
        v.files.set(
          p,
          v.files
            .get(p)!
            .replace("Old prompt", "Brand new unfinished draft")
            .replace("- [x] 发送给 @Coder", "- [ ] 发送给 @Coder")
        );
      }
    };
    expect(await relay.processFile(fp)).toBe(0);
    expect(sendCalls).toBe(0);
    expect(await vault.read(fp)).toContain("Brand new unfinished draft");
    expect(await vault.read(fp)).toContain("- [ ] 发送给 @Coder");

    // 3. Fault right after receipts.claim() settles receipt to error (never stuck running)
    vault.onBeforeProcess = undefined;
    const fp2 = "Agent Post/Threads/Faulty.md";
    await vault.create(
      fp2,
      renderNewThreadDocument({ handle: "Faulty", provider: "codex", threadId: "c2" })
        .replace("## @me\n\n\n", "## @me\n\nTrigger fault\n\n")
        .replace("- [ ] 发送给 @Faulty", "- [x] 发送给 @Faulty")
    );
    contacts.upsertFromDocument(fp2, await vault.read(fp2));
    // First read inside withFileLock succeeds; second read right after claim() fails!
    let reads = 0;
    const origRead = vault.read.bind(vault);
    vault.read = async (p: string) => {
      if (p === fp2) {
        reads++;
        if (reads === 2) throw new Error("boom after claim");
      }
      return origRead(p);
    };
    await expect(relay.processFile(fp2)).rejects.toThrow("boom after claim");
    // No receipt may remain stuck in "running"
    const triggerKey = scanTriggers(await origRead(fp2), {
      filePath: fp2,
      autoTriggerHiddenComments: true,
      knownHandles: contacts.getKnownHandlesSet(),
    })[0].receiptKey;
    expect(receipts.get(triggerKey)?.stage).toBe("error");
    expect(receipts.hasProcessedOrRunning(triggerKey)).toBe(false);
  });

  it("P0-5: Mobile-first empty localStorage never persists client role, and CM6 editorInfoField isolates split-pane files", () => {
    // 1. Mobile-first on empty localStorage -> Desktop load still becomes runner!
    const store = new Map<string, string>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      const mobileCfg = loadLocalDeviceConfig(undefined, {
        isMobile: true,
        isIos: true,
      });
      expect(mobileCfg.role).toBe("client");
      expect(store.size).toBe(0);

      const desktopCfg = loadLocalDeviceConfig(undefined, {
        isMobile: false,
        hostName: "MacBook-Pro",
        platform: "macOS",
        hostPrefix: "mac",
      });
      expect(desktopCfg.role).toBe("runner");
      expect(desktopCfg.hostId).toMatch(/^mac-/);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }

    // 2. Per-editor editorInfoField resolves Editor B's own path even when global active file is A
    const mockInfoField = StateField.define<EditorInfoLike>({
      create: () => ({ file: { path: "Agent Post/Threads/FileB.md" } }),
      update: (v) => v,
    });
    const stateB = EditorState.create({
      doc: "---\ntype: agent-thread\nhandle: FileB\n---\n",
      extensions: [mockInfoField],
    });
    const callbacks: ThreadWidgetCallbacks = {
      getActiveFilePath: () => "Agent Post/Threads/FileA.md",
      editorInfoField: mockInfoField,
      getActiveRun: () => undefined,
      onTriggerSend: () => {},
      onCancelRun: () => {},
      onSwitchTarget: () => {},
    };
    expect(resolveEditorFilePath(stateB, callbacks)).toBe(
      "Agent Post/Threads/FileB.md"
    );
  });

  it("P0-6: ContactsRegistry promotes surviving duplicate when FIRST file is removed, and updateFrontmatter preserves custom YAML verbatim", () => {
    // 1. Removing the FIRST registered duplicate file promotes the surviving file cleanly
    const reg = new ContactsRegistry();
    reg.rebuildFromDocuments([
      {
        path: "Agent Post/Threads/DupA.md",
        content: renderNewThreadDocument({
          handle: "SharedName",
          provider: "codex",
          threadId: "thr_a",
        }),
      },
      {
        path: "Agent Post/Threads/DupB.md",
        content: renderNewThreadDocument({
          handle: "SharedName",
          provider: "agy",
          threadId: "thr_b",
        }),
      },
    ]);
    expect(reg.isConflicted("SharedName")).toBe(true);
    reg.removeFile("Agent Post/Threads/DupA.md");
    expect(reg.isConflicted("SharedName")).toBe(false);
    expect(reg.resolve("SharedName")?.filePath).toBe("Agent Post/Threads/DupB.md");
    expect(reg.resolve("SharedName")?.threadId).toBe("thr_b");

    // 2. Lossless YAML patching preserves Chinese keys, nested objects, block lists, and comments
    const richDoc = [
      "---",
      "# User header comment",
      "type: agent-thread",
      "handle: Architect",
      "状态说明: 核心长期线程",
      "nested_meta:",
      "  owner: Daniel",
      "  priority: P0",
      "status: idle",
      "tags:",
      "  - agent-thread",
      "  - custom/keep",
      "---",
      "",
      "Body text.",
    ].join("\n");

    const patched = updateFrontmatter(richDoc, {
      status: "unread",
      last_synced_turn: "codex_line_42",
    });

    expect(patched).toContain("# User header comment");
    expect(patched).toContain("状态说明: 核心长期线程");
    expect(patched).toContain("nested_meta:\n  owner: Daniel\n  priority: P0");
    expect(patched).toContain("tags:\n  - agent-thread\n  - custom/keep");
    expect(patched).toContain("status: unread");
    expect(patched).toContain("last_synced_turn: codex_line_42");
    expect(patched).toContain("Body text.");
  });

  it("P0-7: bounded readJsonlTailLines handles oversized JSONL with exact byte offsets and O(1) incremental resume", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-tail-test-"));
    const p = path.join(tmpDir, "huge.jsonl");
    try {
      const lines = Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({ idx: i, text: `第${i}行-${"x".repeat(60)}` })
      );
      fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");

      // Bounded tail read smaller than file size -> truncatedFromHead=true, skips partial first line, preserves exact UTF-8 byte offsets
      const tail = readJsonlTailLines(p, { maxBytes: 400 });
      expect(tail.truncatedFromHead).toBe(true);
      expect(tail.lines.length).toBeGreaterThan(0);
      const lastEntry = tail.lines[tail.lines.length - 1];
      expect(JSON.parse(lastEntry.text).idx).toBe(39);

      // Append a brand-new line and resume O(1) from lastEntry.byteOffset
      const newLine = JSON.stringify({ idx: 40, text: "最新追加消息" });
      fs.appendFileSync(p, newLine + "\n", "utf8");
      const resumed = readJsonlTailLines(p, {
        maxBytes: 400,
        fromByteOffset: lastEntry.byteOffset,
      });
      expect(resumed.lines.map((l) => JSON.parse(l.text).idx)).toEqual([39, 40]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("v0.7.1: sends compact bootstrap once (with custom artifacts_dir), then pure zero-boilerplate prompt on follow-up turns, and slims frontmatter", async () => {
    const vault = new FaultInjectableVault();
    const fp = "Agent Post/Threads/ProdWatch.md";
    const initialDoc = renderNewThreadDocument({
      handle: "ProdWatch",
      provider: "codex",
      threadId: "thr_pw",
      artifactsDir: "Projects/OpsReports",
    });

    // Slim frontmatter omits noisy defaults (origin, relay_mode, max_hops, relay_allow, sync_mode, tags)
    expect(initialDoc).not.toContain("origin:");
    expect(initialDoc).not.toContain("relay_mode:");
    expect(initialDoc).not.toContain("max_hops:");
    expect(initialDoc).not.toContain("relay_allow:");
    expect(initialDoc).not.toContain("tags:");
    expect(initialDoc).toContain("artifacts_dir: Projects/OpsReports");

    await vault.create(
      fp,
      initialDoc
        .replace("## @me\n\n\n", "## @me\n\n排查一下今天的错误\n\n")
        .replace("- [ ] 发送给 @ProdWatch", "- [x] 发送给 @ProdWatch")
    );
    await vault.create(
      "Agent Post/Threads/UnrelatedAgent.md",
      renderNewThreadDocument({
        handle: "UnrelatedAgent",
        provider: "agy",
        description: "Should never pollute 1-on-1 prompts",
      })
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const prompts: string[] = [];
    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async (req) => {
        prompts.push(req.prompt);
        return {
          threadId: "thr_pw",
          replyText: `Reply #${prompts.length}`,
          durationMs: 100,
          toolsUsed: [],
        };
      },
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );

    // Turn 1: compact bootstrap with custom artifacts_dir, ZERO unrelated peer roster!
    expect(await relay.processFile(fp)).toBe(1);
    expect(prompts[0]).toContain("Projects/OpsReports/");
    expect(prompts[0]).not.toContain("UnrelatedAgent");

    const afterTurn1 = await vault.read(fp);
    expect(splitFrontmatter(afterTurn1).data.envelope_hash).toBe(
      computeEnvelopeBootstrapHash("Projects/OpsReports")
    );

    // Turn 2: regular follow-up sends ONLY bare user text ("解释下") — zero boilerplate!
    await vault.modify(
      fp,
      afterTurn1
        .replace("## @me\n\n\n", "## @me\n\n解释下\n\n")
        .replace("- [ ] 发送给 @ProdWatch", "- [x] 发送给 @ProdWatch")
    );
    expect(await relay.processFile(fp)).toBe(1);
    expect(prompts[1]).toBe("解释下");

    // Room mode includes ONLY Room participants, never unrelated vault agents
    const roomEnv = buildAgentEnvelope({
      userPrompt: "讨论方案",
      senderHandle: "@me",
      targetHandle: "ProdWatch",
      sourcePath: "Agent Post/Rooms/Dev.md",
      hydratedNotes: [],
      contactsRoster: contacts.listAll(false),
      isInlineMention: false,
      mode: "room",
      roomParticipants: ["ProdWatch"],
    });
    expect(roomEnv).not.toContain("UnrelatedAgent");
  });

  it("v0.7.4 P0-1: auto-relay claims delegation line atomically so concurrent rescan never double-executes target Agent", async () => {
    const vault = new FaultInjectableVault();
    const fpA = "Agent Post/Threads/Alpha.md";
    const fpB = "Agent Post/Threads/Beta.md";
    await vault.create(
      fpA,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_a",
      })
        .replace("## @me\n\n\n", "## @me\n\n请转给 Beta 审查\n\n")
        .replace("- [ ] 发送给 @Alpha", "- [x] 发送给 @Alpha")
    );
    await vault.create(
      fpB,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "codex",
        threadId: "thr_b",
      })
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let betaCalls = 0;
    let releaseBeta!: () => void;
    let betaStarted!: () => void;
    const betaStartedPromise = new Promise<void>((r) => {
      betaStarted = r;
    });

    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async (req) => {
        if (req.threadId === "thr_a") {
          return {
            threadId: "thr_a",
            replyText: "我先看完，交给 Beta：\n\n- [ ] @Beta 帮忙检查并发一致性",
            durationMs: 50,
            toolsUsed: [],
          };
        }
        betaCalls++;
        betaStarted();
        await new Promise<void>((r) => {
          releaseBeta = r;
        });
        return {
          threadId: "thr_b",
          replyText: "Beta 已检查完成，无问题。",
          durationMs: 80,
          toolsUsed: [],
        };
      },
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true })
    );

    const runPromise = relay.processFile(fpA);
    await betaStartedPromise;

    // Simulate Obsidian's debounced vault.on("modify") rescanning fpA while Beta is still running!
    const concurrentDispatched = await relay.processFile(fpA);
    expect(concurrentDispatched).toBe(0);

    releaseBeta();
    await runPromise;

    expect(betaCalls).toBe(1);
    const finalA = await vault.read(fpA);
    expect(finalA).not.toContain("ap:running=");
    expect(finalA).toContain("ap:done=");
  });

  it("v0.7.4 P0-2: mid-turn steering preserves a newer draft edited while controller.steer() is awaiting", async () => {
    const vault = new FaultInjectableVault();
    const fp = "Agent Post/Threads/Coder.md";
    await vault.create(
      fp,
      renderNewThreadDocument({
        handle: "Coder",
        provider: "codex",
        threadId: "thr_c",
      })
        .replace("## @me\n\n\n", "## @me\n\n开始长任务\n\n")
        .replace("- [ ] 发送给 @Coder", "- [x] 发送给 @Coder")
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let finishTurn!: () => void;
    let steerReady!: () => void;
    const steerReadyPromise = new Promise<void>((r) => {
      steerReady = r;
    });
    let releaseSteer!: () => void;
    let steerInvoked!: () => void;
    const steerInvokedPromise = new Promise<void>((r) => {
      steerInvoked = r;
    });

    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async (req) => {
        req.onSteerReady?.({
          mode: "native",
          steer: async () => {
            steerInvoked();
            await new Promise<void>((r) => {
              releaseSteer = r;
            });
            return { mode: "native", accepted: true };
          },
        });
        steerReady();
        await new Promise<void>((r) => {
          finishTurn = r;
        });
        return {
          threadId: "thr_c",
          replyText: "长任务完成。",
          durationMs: 120,
          toolsUsed: [],
        };
      },
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );

    const mainRun = relay.processFile(fp);
    await steerReadyPromise;

    // User submits steer A
    await vault.process(fp, (doc) =>
      doc
        .replace("## @me\n\n\n", "## @me\n\n纠偏内容 A\n\n")
        .replace("- [ ] 发送给 @Coder", "- [x] 发送给 @Coder")
    );
    const steerRun = relay.processFile(fp);
    await steerInvokedPromise;

    // While steer A is awaiting, user unchecks and replaces the draft with new draft B!
    await vault.process(fp, (doc) =>
      doc
        .replace("纠偏内容 A", "新草稿内容 B")
        .replace("- [x] 发送给 @Coder", "- [ ] 发送给 @Coder")
    );

    releaseSteer();
    await steerRun;

    const afterSteer = await vault.read(fp);
    expect(afterSteer).toContain("纠偏内容 A");
    const liveDraft = findDraftZone(afterSteer);
    expect(liveDraft).not.toBeNull();
    expect(liveDraft?.checked).toBe(false);
    expect(liveDraft?.draftText).toBe("新草稿内容 B");

    finishTurn();
    await mainRun;
  });

  it("v0.7.4: switchDraftGateTarget preserves destination suffix and cross-agent thread draft restores bottom draft zone", async () => {
    const vault = new FaultInjectableVault();
    const fpA = "Agent Post/Threads/Alpha.md";
    const fpB = "Agent Post/Threads/Beta.md";
    const docA = renderNewThreadDocument({
      handle: "Alpha",
      provider: "codex",
      threadId: "thr_a",
    }).replace(
      "- [ ] 发送给 @Alpha",
      "- [ ] 发送给 @Alpha -> [[Notes/Summary#Result]]"
    );

    const switched = switchDraftGateTarget(docA, "Beta");
    expect(switched).toContain("- [ ] 发送给 @Beta -> [[Notes/Summary#Result]]");

    // Cross-agent bottom draft send (without destination redirect) restores a fresh bottom draft zone
    const crossDocA = renderNewThreadDocument({
      handle: "Alpha",
      provider: "codex",
      threadId: "thr_a",
    })
      .replace("## @me\n\n\n", "## @me\n\n请 Beta 帮我看看\n\n")
      .replace("- [ ] 发送给 @Alpha", "- [x] 发送给 @Beta");

    await vault.create(fpA, crossDocA);
    await vault.create(
      fpB,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "codex",
        threadId: "thr_b",
      })
    );
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async () => ({
        threadId: "thr_b",
        replyText: "Beta 回复完成",
        durationMs: 20,
        toolsUsed: [],
      }),
    };
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );
    expect(await relay.processFile(fpA)).toBe(1);
    const updatedA = await vault.read(fpA);
    const bottomDraft = findDraftZone(updatedA);
    expect(bottomDraft).not.toBeNull();
    expect(bottomDraft?.checked).toBe(false);
    expect(bottomDraft?.targets).toEqual(["Alpha"]);
  });
});

it("steers and stops a Room run from its private Thread without another send or Room draft loss", async () => {
  const vault = new FaultInjectableVault();
  const thread = "Threads/Coder.md";
  const room = "Rooms/Review.md";
  const confirm = (doc: string, text: string) => doc
    .replace("## @me\n", "## @me\n\n" + text + "\n")
    .replace("- [ ] 发送给 @Coder", "- [x] 发送给 @Coder");
  await vault.create(thread, updateFrontmatter(renderNewThreadDocument({
    handle: "Coder", provider: "codex", threadId: "local-thread",
  }), { next_turn_seq: 17 }));
  await vault.create(room, confirm(renderNewRoomDocument({
    title: "Review", participants: ["Coder"],
  }), "start"));
  const contacts = new ContactsRegistry();
  await contacts.rebuildFromVault(vault);
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const calls: SendTurnRequest[] = [];
  const steers: string[] = [];
  const codex: AgentAdapter = {
    id: "codex",
    detectRuntime: async () => ({ provider: "codex", available: true }),
    listExternalThreads: async () => [],
    fetchExternalTurns: async () => [],
    sendTurn: async (req) => {
      calls.push(req);
      if (calls.length > 1) throw new Error("duplicate send");
      req.onSteerReady?.({ mode: "native", steer: async (text) => {
        steers.push(text);
        return { accepted: true, mode: "native" };
      }});
      started();
      await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve()));
      throw new Error("cancelled");
    },
  };
  const relay = new RelayEngine(vault, contacts, new ReceiptStore(), { codex }, () => DEFAULT_SETTINGS);
  const running = relay.processFile(room);
  await ready;
  expect(relay.getActiveRunAffectingFile(thread)?.filePath).toBe(room);
  await vault.process(room, (doc) => doc.replace("## @me\n", "## @me\n\nroom draft\n"));
  await vault.process(thread, (doc) => confirm(doc, "change direction"));
  expect(await relay.processFile(thread)).toBe(1);
  expect(await relay.processFile(thread)).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0].permissionMode).toBe("full");
  expect(steers).toEqual(["change direction"]);
  expect(await vault.read(thread)).toContain("ap:turn=steer_017_1");
  expect(findDraftZone(await vault.read(thread))?.checked).toBe(false);
  expect(findDraftZone(await vault.read(room))?.draftText).toBe("room draft");
  expect(relay.cancelAllRunsForFile(thread)).toBe(1);
  expect(calls[0].signal?.aborted).toBe(true);
  await running;
  expect(relay.getActiveRunAffectingFile(thread)).toBeUndefined();
});

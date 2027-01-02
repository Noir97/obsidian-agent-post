import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/adapters/codex";
import { buildAgentEnvelope } from "../src/protocol/envelope";
import {
  PersistedQueueState,
  QueuePersistence,
  QueueStore,
} from "../src/engine/queueStore";
import { RelayEngine } from "../src/engine/relay";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import {
  appendExternalTurns,
  renderNewThreadDocument,
} from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  ExternalThreadSummary,
  ExternalTurn,
  LocalDeviceConfig,
  ProviderId,
  ReceiptRecord,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
  VaultBridge,
  VaultFileStat,
} from "../src/types";

class MemoryVault implements VaultBridge {
  files = new Map<string, string>();
  activeFile: string | null = null;
  getVaultRootPath(): string {
    return "/mock-vault";
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(p);
  }
  async read(p: string): Promise<string> {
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
    const next = fn(await this.read(p));
    this.files.set(p, next);
    return next;
  }
  async ensureFolder(): Promise<void> {}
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
    if (this.files.has(clean)) return clean;
    for (const key of this.files.keys()) {
      if (key.split("/").pop() === clean) return key;
    }
    return null;
  }
  getActiveFilePath(): string | null {
    return this.activeFile;
  }
}

class MemoryQueueStorage implements QueuePersistence {
  rawJson: string | null = null;
  saveHistory: PersistedQueueState[] = [];
  onSave?: (state: PersistedQueueState) => void;

  async load(): Promise<PersistedQueueState | null> {
    return this.rawJson ? (JSON.parse(this.rawJson) as PersistedQueueState) : null;
  }
  async save(state: PersistedQueueState): Promise<void> {
    const cloned = JSON.parse(JSON.stringify(state)) as PersistedQueueState;
    this.rawJson = JSON.stringify(cloned);
    this.saveHistory.push(cloned);
    this.onSave?.(cloned);
  }
}

function makeDevice(
  hostId: string,
  role: "runner" | "client" = "runner"
): LocalDeviceConfig {
  return {
    hostId,
    hostName: hostId,
    role,
    codexPath: "",
    agyPath: "",
    claudePath: "",
    workbuddyPath: "",
    opencodePath: "",
    dshPath: "",
    acpCommand: "",
  };
}

function makeAdapter(
  id: ProviderId,
  handler: (req: SendTurnRequest) => Promise<SendTurnResult>,
  external?: {
    threads?: ExternalThreadSummary[];
    turns?: ExternalTurn[];
  }
): AgentAdapter {
  return {
    id,
    async detectRuntime(): Promise<RuntimeStatus> {
      return { provider: id, available: true, version: "mock-1.0" };
    },
    async listExternalThreads(): Promise<ExternalThreadSummary[]> {
      return external?.threads ?? [];
    },
    async fetchExternalTurns(): Promise<ExternalTurn[]> {
      return external?.turns ?? [];
    },
    sendTurn: handler,
  };
}

describe("Stage 3: Durable QueueStore & Crash/Restart Recovery", () => {
  it("enforces write-ahead persistence (persists queued & executing BEFORE adapter.sendTurn runs)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
        hostId: "mac-A",
      }).replace("\n\n- [ ] 发送给 @Alpha", "\n\n持久化顺序验证\n\n- [x] 发送给 @Alpha")
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const storage = new MemoryQueueStorage();
    const queueStore = new QueueStore(storage);
    await queueStore.init();

    const timeline: string[] = [];
    storage.onSave = (state) => {
      const stages = Object.values(state.jobs).map((j) => j.stage);
      if (stages.length > 0) timeline.push(`persist:${stages[0]}`);
    };

    const codex = makeAdapter("codex", async () => {
      timeline.push("adapter:sendTurn");
      return {
        threadId: "thr_alpha",
        turnId: "t_1",
        replyText: "写前持久化完成",
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    await engine.processFile(alphaPath);

    const adapterIdx = timeline.indexOf("adapter:sendTurn");
    expect(adapterIdx).toBeGreaterThan(0);
    expect(timeline.slice(0, adapterIdx)).toContain("persist:queued");
    expect(timeline.slice(0, adapterIdx)).toContain("persist:executing");
    expect(timeline.slice(adapterIdx + 1)).toContain("persist:reply_committed");
    expect(timeline[timeline.length - 1]).toBe("persist:done");
  });

  it("Crash Window #1 (queued before execution): resumes cleanly on restart without duplicating user turn", async () => {
    const vault = new MemoryVault();
    const roomPath = "Agent Post/Rooms/Dev.md";
    const alphaPath = "Agent Post/Threads/Alpha.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
        hostId: "mac-A",
      })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\nstatus: running\nnext_turn_seq: 2\nupdated: 2027-01-02 23:40\n---\n\n# Dev\n\n### T001 · @me · 2027-01-02 23:40\n%% ap:turn=u_001 | from=@me | done=rk_crash_1 | mid=m_crash_1_u %%\n\n崩溃前已提交草稿\n\n---\n\n## @me\n\n\n\n- [ ] 发送给 @Alpha\n`
    );

    const storage = new MemoryQueueStorage();
    await storage.save({
      version: 1,
      chains: {
        c_crash_1: {
          chainId: "c_crash_1",
          hostId: "mac-A",
          goalId: "goal_1",
          seenLoopSigs: ["sig_existing"],
          updatedAt: Date.now(),
        },
      },
      jobs: {
        rk_crash_1: {
          jobId: "rk_crash_1",
          hostId: "mac-A",
          sourcePath: roomPath,
          chainId: "c_crash_1",
          messageId: "m_crash_1_u",
          goalId: "goal_1",
          stage: "queued",
          committedTurnSeq: 1,
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 10,
            rawLine: "- [x] 发送给 @Alpha",
            targets: ["Alpha"],
            prompt: "崩溃前已提交草稿",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_crash_1",
            chainId: "c_crash_1",
            messageId: "m_crash_1_u",
            goalId: "goal_1",
          },
        },
      },
    });

    // Simulate stale "running" receipt persisted before crash
    let savedReceipts: Record<string, ReceiptRecord> = {
      rk_crash_1: {
        key: "rk_crash_1",
        filePath: roomPath,
        stage: "running",
        updatedAt: Date.now() - 1000,
        targets: ["Alpha"],
      },
    };
    const receipts = new ReceiptStore({
      load: async () => savedReceipts,
      save: async (r) => {
        savedReceipts = r;
      },
    });
    await receipts.init();

    const queueStore = new QueueStore(storage);
    await queueStore.init();
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let adapterCalls = 0;
    const codex = makeAdapter("codex", async () => {
      adapterCalls++;
      return {
        threadId: "thr_alpha",
        turnId: "t_resumed_1",
        replyText: "重启后安全恢复执行完成",
        durationMs: 15,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      receipts,
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    const report = await engine.recoverPersistedQueue();
    expect(report.resumedQueued).toBe(1);
    expect(adapterCalls).toBe(1);

    const roomDoc = await vault.read(roomPath);
    // User turn was NOT duplicated; assistant reply committed cleanly
    expect(roomDoc.split("崩溃前已提交草稿").length - 1).toBe(1);
    expect(roomDoc).toContain("重启后安全恢复执行完成");
    expect(queueStore.getJob("rk_crash_1")?.stage).toBe("done");

    // Second recovery pass is strictly idempotent
    const report2 = await engine.recoverPersistedQueue();
    expect(report2.resumedQueued).toBe(0);
    expect(adapterCalls).toBe(1);
  });

  it("Crash Window #2A (adapter finished, crashed before Markdown write): commits verified reply with ZERO adapter replay and continues next hop", async () => {
    const vault = new MemoryVault();
    const roomPath = "Agent Post/Rooms/Dev.md";
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
        hostId: "mac-A",
      })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "agy",
        threadId: "thr_beta",
        hostId: "mac-A",
      })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\n  - Beta\nstatus: running\nnext_turn_seq: 2\nupdated: 2027-01-02 23:41\n---\n\n# Dev\n\n### T001 · @me · 2027-01-02 23:41\n%% ap:turn=u_001 | from=@me | done=rk_crash_2a | mid=m_crash_2a_u %%\n\n@Alpha 执行发布并交给 Beta 复核\n\n---\n\n## @me\n\n\n\n- [ ] 发送给 @Alpha @Beta\n`
    );

    const storage = new MemoryQueueStorage();
    await storage.save({
      version: 1,
      chains: {
        c_crash_2a: {
          chainId: "c_crash_2a",
          hostId: "mac-A",
          seenLoopSigs: [],
          updatedAt: Date.now(),
        },
      },
      jobs: {
        rk_crash_2a: {
          jobId: "rk_crash_2a",
          hostId: "mac-A",
          sourcePath: roomPath,
          chainId: "c_crash_2a",
          messageId: "m_crash_2a_u",
          stage: "executing",
          committedTurnSeq: 1,
          invokedTargets: ["Alpha"],
          pendingCommits: [
            {
              rawTarget: "Alpha",
              backfillHost: false,
              assistantMessageId: "m_crash_2a_a",
              committed: false,
              result: {
                threadId: "thr_alpha",
                turnId: "t_alpha_done_before_crash",
                replyText: "已完成一次性发布。\n\n@Beta 请核验发布产物",
                durationMs: 50,
                toolsUsed: [],
              },
            },
          ],
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 10,
            rawLine: "- [x] 发送给 @Alpha @Beta",
            targets: ["Alpha"],
            prompt: "@Alpha 执行发布并交给 Beta 复核",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_crash_2a",
            chainId: "c_crash_2a",
            messageId: "m_crash_2a_u",
          },
        },
      },
    });

    const queueStore = new QueueStore(storage);
    await queueStore.init();
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let alphaCalls = 0;
    let betaCalls = 0;
    const codex = makeAdapter("codex", async () => {
      alphaCalls++;
      return {
        threadId: "thr_alpha",
        turnId: `t_alpha_return_${alphaCalls}`,
        replyText: "Alpha 收到 Beta 核验，结束。",
        durationMs: 10,
        toolsUsed: [],
      };
    });
    const agy = makeAdapter("agy", async () => {
      betaCalls++;
      return {
        threadId: "thr_beta",
        turnId: "t_beta_1",
        replyText: "Beta 核验通过！",
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    const report = await engine.recoverPersistedQueue();
    expect(report.committedPending).toBe(1);
    expect(report.resumedNextHops).toBe(1);
    expect(betaCalls).toBe(1);
    // Alpha was NEVER re-invoked for the release turn — only invoked once for Beta's auto-return!
    expect(alphaCalls).toBe(1);

    const roomDoc = await vault.read(roomPath);
    expect(roomDoc).toContain("已完成一次性发布。");
    expect(roomDoc).toContain("Beta 核验通过！");
    expect(roomDoc).toContain("Alpha 收到 Beta 核验，结束。");
    expect(queueStore.getJob("rk_crash_2a")?.stage).toBe("done");
  });

  it("Crash Window #2B (crashed mid-execution): refuses blind replay for unverified side effects, and reconciles read-only when external transcript proves completion", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
        hostId: "mac-A",
      })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "agy",
        threadId: "thr_beta",
        hostId: "mac-A",
      })
    );

    const storage = new MemoryQueueStorage();
    await storage.save({
      version: 1,
      chains: {
        c_unverified: { chainId: "c_unverified", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
        c_verified: { chainId: "c_verified", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
      },
      jobs: {
        rk_unverified: {
          jobId: "rk_unverified",
          hostId: "mac-A",
          sourcePath: alphaPath,
          chainId: "c_unverified",
          messageId: "m_unverified_u",
          stage: "executing",
          invokedTargets: ["Alpha"],
          createdAt: Date.now() - 2000,
          updatedAt: Date.now() - 2000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 5,
            rawLine: "- [x] 发送给 @Alpha",
            targets: ["Alpha"],
            prompt: "执行 npm publish",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_unverified",
            chainId: "c_unverified",
            messageId: "m_unverified_u",
          },
        },
        rk_verified: {
          jobId: "rk_verified",
          hostId: "mac-A",
          sourcePath: betaPath,
          chainId: "c_verified",
          messageId: "m_verified_u",
          stage: "executing",
          invokedTargets: ["Beta"],
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 5,
            rawLine: "- [x] 发送给 @Beta",
            targets: ["Beta"],
            prompt: "查询结果",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_verified",
            chainId: "c_verified",
            messageId: "m_verified_u",
          },
        },
      },
    });

    const queueStore = new QueueStore(storage);
    await queueStore.init();
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let codexSendCalls = 0;
    let agySendCalls = 0;

    // Codex has NO matching transcript entry -> MUST NOT replay!
    const codex = makeAdapter(
      "codex",
      async () => {
        codexSendCalls++;
        return { threadId: "thr_alpha", replyText: "SHOULD NOT RUN", durationMs: 1, toolsUsed: [] };
      },
      {
        threads: [{ provider: "codex", externalId: "thr_alpha", title: "A", preview: "", updatedAt: Date.now() }],
        turns: [],
      }
    );

    // AGY external transcript DOES contain the verified completed turn matching `m_verified_u`!
    const agy = makeAdapter(
      "agy",
      async () => {
        agySendCalls++;
        return { threadId: "thr_beta", replyText: "SHOULD NOT RUN", durationMs: 1, toolsUsed: [] };
      },
      {
        threads: [{ provider: "agy", externalId: "thr_beta", title: "B", preview: "", updatedAt: Date.now() }],
        turns: [
          { id: "agy_step_50", role: "user", text: "查询结果", messageId: "m_verified_u" },
          {
            id: "agy_step_51",
            role: "assistant",
            text: "外部日志核实到的真实结果",
            replyToMessageId: "m_verified_u",
            completionState: "final",
          },
        ],
      }
    );

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    const report = await engine.recoverPersistedQueue();
    expect(report.needsReconcile).toBe(1);
    expect(report.reconciledExternal).toBe(1);
    expect(codexSendCalls).toBe(0);
    expect(agySendCalls).toBe(0);
    expect(queueStore.getJob("rk_unverified")?.stage).toBe("needs_reconcile");
    expect(await vault.read(alphaPath)).toContain("避免重复触发外部副作用");
    expect(queueStore.getJob("rk_verified")?.stage).toBe("done");
    expect(await vault.read(betaPath)).toContain("外部日志核实到的真实结果");
  });

  it("Crash Window #3 (reply committed, crashed before next-hop enqueue): resumes ONLY missing next hop with preserved chainId/goalId/hop", async () => {
    const vault = new MemoryVault();
    const roomPath = "Agent Post/Rooms/Dev.md";
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\n  - Beta\nstatus: running\nnext_turn_seq: 2\nupdated: 2027-01-02 23:42\n---\n\n# Dev\n\n### T001 · @Alpha · 2027-01-02 23:42\n%% ap:turn=a_001 | provider=codex | from=@Alpha | mid=m_parent_a | reply_to=m_parent_u %%\n\n代码已写完。\n\n@Beta 请做安全复审\n\n---\n\n## @me\n\n\n\n- [ ] 发送给 @Alpha @Beta\n`
    );

    const storage = new MemoryQueueStorage();
    await storage.save({
      version: 1,
      chains: {
        c_crash_3: {
          chainId: "c_crash_3",
          hostId: "mac-A",
          goalId: "goal_v090_stage3",
          seenLoopSigs: [],
          updatedAt: Date.now(),
        },
      },
      jobs: {
        rk_crash_3: {
          jobId: "rk_crash_3",
          hostId: "mac-A",
          sourcePath: roomPath,
          chainId: "c_crash_3",
          messageId: "m_parent_u",
          goalId: "goal_v090_stage3",
          stage: "reply_committed",
          committedTurnSeq: 1,
          committedReplies: [
            {
              targetHandle: "Alpha",
              contactFilePath: alphaPath,
              replyText: "代码已写完。\n\n@Beta 请做安全复审",
              assistantMessageId: "m_parent_a",
            },
          ],
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 10,
            rawLine: "- [x] 发送给 @Alpha @Beta",
            targets: ["Alpha"],
            prompt: "@Alpha 写代码",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 2,
            receiptKey: "rk_crash_3",
            chainId: "c_crash_3",
            messageId: "m_parent_u",
            goalId: "goal_v090_stage3",
          },
        },
      },
    });

    const queueStore = new QueueStore(storage);
    await queueStore.init();
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const observed: Array<{ handle: string; chainId: string; goalId?: string }> = [];
    let betaPrompt = "";
    const codex = makeAdapter("codex", async () => ({
      threadId: "thr_alpha",
      turnId: "t_alpha_after_beta",
      replyText: "收到 Beta 复审结论，收工。",
      durationMs: 10,
      toolsUsed: [],
    }));
    const agy = makeAdapter("agy", async (req) => {
      betaPrompt = req.prompt;
      return {
        threadId: "thr_beta",
        turnId: "t_beta_review",
        replyText: "安全复审通过！",
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {
        onActiveRunsChange: (runs) => {
          for (const r of runs) {
            if (!observed.some((x) => x.handle === r.targetHandle && x.chainId === r.chainId)) {
              observed.push({ handle: r.targetHandle, chainId: r.chainId, goalId: r.goalId });
            }
          }
        },
      },
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    const report = await engine.recoverPersistedQueue();
    expect(report.resumedNextHops).toBe(1);
    expect(betaPrompt).toContain("Relay Hop: 3");
    expect(observed[0]).toEqual({
      handle: "Beta",
      chainId: "c_crash_3",
      goalId: "goal_v090_stage3",
    });

    const roomDoc = await vault.read(roomPath);
    // Parent reply NOT duplicated; Beta's resumed next hop IS written
    expect(roomDoc.split("代码已写完。").length - 1).toBe(1);
    expect(roomDoc).toContain("安全复审通过！");
    expect(queueStore.getJob("rk_crash_3")?.stage).toBe("done");
    expect(queueStore.getChainSeenSet("c_crash_3").size).toBeGreaterThan(0);

    // Idempotent on second recovery call
    const report2 = await engine.recoverPersistedQueue();
    expect(report2.resumedNextHops).toBe(0);
    expect(report2.resumedQueued).toBe(0);
  });

  it("enforces host isolation, Mobile client protection, and cancelled-chain preservation on restart", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha", hostId: "mac-A" })
    );

    const storage = new MemoryQueueStorage();
    await storage.save({
      version: 1,
      chains: {
        c_foreign: { chainId: "c_foreign", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
        c_cancelled: { chainId: "c_cancelled", hostId: "mac-A", seenLoopSigs: [], cancelled: true, updatedAt: Date.now() },
      },
      jobs: {
        rk_foreign: {
          jobId: "rk_foreign",
          hostId: "mac-A",
          sourcePath: alphaPath,
          chainId: "c_foreign",
          messageId: "m_foreign",
          stage: "queued",
          createdAt: Date.now() - 2000,
          updatedAt: Date.now() - 2000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 5,
            rawLine: "- [x] 发送给 @Alpha",
            targets: ["Alpha"],
            prompt: "只属于 mac-A 的任务",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_foreign",
            chainId: "c_foreign",
            messageId: "m_foreign",
          },
        },
        rk_cancelled: {
          jobId: "rk_cancelled",
          hostId: "mac-A",
          sourcePath: alphaPath,
          chainId: "c_cancelled",
          messageId: "m_cancelled",
          stage: "queued",
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          trigger: {
            kind: "draft-gate",
            lineIndex: 5,
            rawLine: "- [x] 发送给 @Alpha",
            targets: ["Alpha"],
            prompt: "已取消的链",
            contextSnippet: "",
            currentHeading: "## @me",
            senderHandle: "@me",
            hop: 0,
            receiptKey: "rk_cancelled",
            chainId: "c_cancelled",
            messageId: "m_cancelled",
          },
        },
      },
    });

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let calls = 0;
    const codex = makeAdapter("codex", async () => {
      calls++;
      return { threadId: "thr_alpha", replyText: "ran", durationMs: 1, toolsUsed: [] };
    });

    // 1. Mobile client NEVER executes or mutates persisted queue
    const mobileStore = new QueueStore(storage);
    await mobileStore.init();
    const mobileEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS,
      {},
      () => makeDevice("ios-phone", "client"),
      undefined,
      undefined,
      undefined,
      mobileStore
    );
    const mobileReport = await mobileEngine.recoverPersistedQueue();
    expect(mobileReport.resumedQueued).toBe(0);
    expect(calls).toBe(0);
    expect(mobileStore.getJob("rk_foreign")?.stage).toBe("queued");

    // 2. Foreign Desktop runner (`win-B`) skips `mac-A`'s jobs
    const winStore = new QueueStore(storage);
    await winStore.init();
    const winEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS,
      {},
      () => makeDevice("win-B", "runner"),
      undefined,
      undefined,
      undefined,
      winStore
    );
    const winReport = await winEngine.recoverPersistedQueue();
    expect(winReport.skippedForeignHost).toBe(2);
    expect(winReport.resumedQueued).toBe(0);
    expect(calls).toBe(0);

    // 3. Owning runner (`mac-A`) skips the cancelled chain and marks its job cancelled
    const macStore = new QueueStore(storage);
    await macStore.init();
    const macEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS,
      {},
      () => makeDevice("mac-A", "runner"),
      undefined,
      undefined,
      undefined,
      macStore
    );
    // Remove `rk_foreign` just to verify `rk_cancelled` alone is skipped cleanly
    await macStore.deleteJob("rk_foreign");
    const macReport = await macEngine.recoverPersistedQueue();
    expect(macReport.skippedCancelled).toBe(1);
    expect(macReport.resumedQueued).toBe(0);
    expect(calls).toBe(0);
    expect(macStore.getJob("rk_cancelled")?.stage).toBe("cancelled");
    expect(splitFrontmatter(await vault.read(alphaPath)).data.status).toBe("idle");
  });

  it("Fault Injection P0 #1: QuotaExceededError before `executing` blocks Adapter invocation (never runs twice on restart)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
        hostId: "mac-A",
      }).replace("\n\n- [ ] 发送给 @Alpha", "\n\n高危发布任务\n\n- [x] 发送给 @Alpha")
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    // Fault-injecting storage: succeeds for `queued`, throws QuotaExceededError on `executing`!
    let failOnExecuting = true;
    const storage = new MemoryQueueStorage();
    const faultyPersistence: QueuePersistence = {
      load: () => storage.load(),
      async save(state) {
        const hasExecuting = Object.values(state.jobs).some(
          (j) => j.stage === "executing"
        );
        if (failOnExecuting && hasExecuting) {
          const err = new Error("QuotaExceededError: localStorage full");
          err.name = "QuotaExceededError";
          throw err;
        }
        await storage.save(state);
      },
    };

    const queueStore1 = new QueueStore(faultyPersistence);
    await queueStore1.init();
    let adapterCalls = 0;
    const notices: string[] = [];
    const codex = makeAdapter("codex", async () => {
      adapterCalls++;
      return {
        threadId: "thr_alpha",
        turnId: `t_${adapterCalls}`,
        replyText: "发布完成",
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine1 = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      { onNotice: (m) => notices.push(m) },
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore1
    );

    await engine1.processFile(alphaPath);

    // CRITICAL: Adapter MUST have been called ZERO times when `executing` persistence failed!
    expect(adapterCalls).toBe(0);
    expect(notices.some((n) => n.includes("持久化执行前状态失败"))).toBe(true);
    expect(await vault.read(alphaPath)).toContain("QuotaExceededError");

    // Simulate user freeing disk space & restarting plugin:
    // Because the first attempt NEVER invoked the adapter, even if the persisted `queued` job
    // recovers (or stays failed), total executions across BOTH boots is at most 1 (NEVER 2)!
    failOnExecuting = false;
    const queueStore2 = new QueueStore(faultyPersistence);
    await queueStore2.init();
    const engine2 = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore2
    );
    await engine2.recoverPersistedQueue();
    expect(adapterCalls).toBeLessThanOrEqual(1);
  });

  it("Fault Injection P0 #2: real CodexAdapter distinguishes commentary vs final_answer during crash reconciliation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-stage3-codex-"));
    try {
      const vault = new MemoryVault();
      const alphaPath = "Agent Post/Threads/Alpha.md";
      const betaPath = "Agent Post/Threads/Beta.md";
      await vault.create(
        alphaPath,
        renderNewThreadDocument({
          handle: "Alpha",
          provider: "codex",
          threadId: "thr_with_final",
          hostId: "mac-A",
        })
      );
      await vault.create(
        betaPath,
        renderNewThreadDocument({
          handle: "Beta",
          provider: "codex",
          threadId: "thr_commentary_only",
          hostId: "mac-A",
        })
      );

      const envFinal = buildAgentEnvelope({
        userPrompt: "执行任务 A",
        senderHandle: "@me",
        targetHandle: "Alpha",
        sourcePath: alphaPath,
        hydratedNotes: [],
        contactsRoster: [],
        isInlineMention: true,
        mode: "inline",
        messageId: "m_codex_final_1",
      });
      const logFinal = path.join(tmpDir, "final.jsonl");
      fs.writeFileSync(
        logFinal,
        [
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: envFinal }] },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              phase: "commentary",
              content: [{ type: "output_text", text: "progress: still checking" }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: "finished: verified final answer" }],
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      const envCommentary = buildAgentEnvelope({
        userPrompt: "执行任务 B",
        senderHandle: "@me",
        targetHandle: "Beta",
        sourcePath: betaPath,
        hydratedNotes: [],
        contactsRoster: [],
        isInlineMention: true,
        mode: "inline",
        messageId: "m_codex_prog_2",
      });
      const logCommentary = path.join(tmpDir, "commentary_only.jsonl");
      fs.writeFileSync(
        logCommentary,
        [
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: envCommentary }] },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              phase: "commentary",
              content: [{ type: "output_text", text: "progress: halfway done" }],
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      // Wrap REAL CodexAdapter.fetchExternalTurns so we test genuine phase parsing!
      const realCodex = new CodexAdapter(() => "");
      const summaryFinal: ExternalThreadSummary = {
        provider: "codex",
        externalId: "thr_with_final",
        title: "final",
        preview: "",
        updatedAt: Date.now(),
        rolloutPath: logFinal,
      };
      const summaryProg: ExternalThreadSummary = {
        provider: "codex",
        externalId: "thr_commentary_only",
        title: "prog",
        preview: "",
        updatedAt: Date.now(),
        rolloutPath: logCommentary,
      };

      let sendTurnCalls = 0;
      const adapter: AgentAdapter = {
        id: "codex",
        detectRuntime: async () => ({ provider: "codex", available: true }),
        listExternalThreads: async () => [summaryFinal, summaryProg],
        fetchExternalTurns: (s, after, limit) => realCodex.fetchExternalTurns(s, after, limit),
        sendTurn: async () => {
          sendTurnCalls++;
          return { threadId: "x", replyText: "SHOULD NOT RUN", durationMs: 1, toolsUsed: [] };
        },
      };

      const storage = new MemoryQueueStorage();
      await storage.save({
        version: 1,
        chains: {
          c_f: { chainId: "c_f", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
          c_p: { chainId: "c_p", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
        },
        jobs: {
          rk_f: {
            jobId: "rk_f",
            hostId: "mac-A",
            sourcePath: alphaPath,
            chainId: "c_f",
            messageId: "m_codex_final_1",
            stage: "executing",
            invokedTargets: ["Alpha"],
            createdAt: Date.now() - 2000,
            updatedAt: Date.now() - 2000,
            trigger: {
              kind: "draft-gate",
              lineIndex: 5,
              rawLine: "- [x] 发送给 @Alpha",
              targets: ["Alpha"],
              prompt: "执行任务 A",
              contextSnippet: "",
              currentHeading: "## @me",
              senderHandle: "@me",
              hop: 0,
              receiptKey: "rk_f",
              chainId: "c_f",
              messageId: "m_codex_final_1",
            },
          },
          rk_p: {
            jobId: "rk_p",
            hostId: "mac-A",
            sourcePath: betaPath,
            chainId: "c_p",
            messageId: "m_codex_prog_2",
            stage: "executing",
            invokedTargets: ["Beta"],
            createdAt: Date.now() - 1000,
            updatedAt: Date.now() - 1000,
            trigger: {
              kind: "draft-gate",
              lineIndex: 5,
              rawLine: "- [x] 发送给 @Beta",
              targets: ["Beta"],
              prompt: "执行任务 B",
              contextSnippet: "",
              currentHeading: "## @me",
              senderHandle: "@me",
              hop: 0,
              receiptKey: "rk_p",
              chainId: "c_p",
              messageId: "m_codex_prog_2",
            },
          },
        },
      });

      const queueStore = new QueueStore(storage);
      await queueStore.init();
      const contacts = new ContactsRegistry();
      await contacts.rebuildFromVault(vault);
      const engine = new RelayEngine(
        vault,
        contacts,
        new ReceiptStore(),
        { codex: adapter },
        () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
        {},
        () => makeDevice("mac-A"),
        undefined,
        undefined,
        undefined,
        queueStore
      );

      const report = await engine.recoverPersistedQueue();
      expect(sendTurnCalls).toBe(0);
      expect(report.reconciledExternal).toBe(1);
      expect(report.needsReconcile).toBe(1);

      // Alpha: reconciled ONLY `final_answer`, NOT `commentary`!
      const alphaDoc = await vault.read(alphaPath);
      expect(alphaDoc).toContain("finished: verified final answer");
      expect(alphaDoc).not.toContain("progress: still checking");
      expect(queueStore.getJob("rk_f")?.stage).toBe("done");

      // Beta: commentary-only MUST enter `needs_reconcile` and NEVER settle as done!
      const betaDoc = await vault.read(betaPath);
      expect(betaDoc).not.toContain("progress: halfway done");
      expect(queueStore.getJob("rk_p")?.stage).toBe("needs_reconcile");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Fault Injection P0 #3: loopSig + next-hop job + parent=done are committed atomically in ONE save (zero intermediate drop window)", async () => {
    const vault = new MemoryVault();
    const roomPath = "Agent Post/Rooms/Atomic.md";
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\n  - Beta\nstatus: idle\nnext_turn_seq: 1\nupdated: 2027-01-02 23:45\n---\n\n# Atomic\n\n---\n\n## @me\n\n@Alpha 做完交给 Beta\n\n- [x] 发送给 @Alpha @Beta\n`
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const storage = new MemoryQueueStorage();
    const queueStore = new QueueStore(storage);
    await queueStore.init();

    const codex = makeAdapter("codex", async (req) => ({
      threadId: "thr_alpha",
      turnId: "t_a",
      replyText: req.prompt.includes("做完交给 Beta")
        ? "Alpha 完了。\n\n- [ ] @Beta 请复审"
        : "Alpha 收尾。",
      durationMs: 10,
      toolsUsed: [],
    }));
    const agy = makeAdapter("agy", async () => ({
      threadId: "thr_beta",
      turnId: "t_b",
      replyText: "Beta 通过。",
      durationMs: 10,
      toolsUsed: [],
    }));

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    await engine.processFile(roomPath);

    // Inspect EVERY SINGLE persisted snapshot captured during the entire run!
    // Invariant: NEVER does any snapshot have `seenLoopSigs.length > 0` without a corresponding
    // child job already persisted in `state.jobs`!
    const parentJobId = Object.keys(storage.saveHistory[1].jobs)[0];
    expect(parentJobId).toBeTruthy();

    let sawReplyCommittedSnapshot = false;
    let sawAtomicParentDoneWithChildSnapshot = false;
    for (const snap of storage.saveHistory) {
      const parent = snap.jobs[parentJobId];
      if (!parent) continue;
      const chain = snap.chains[parent.chainId];
      const childJobs = Object.values(snap.jobs).filter(
        (j) => j.chainId === parent.chainId && j.jobId !== parentJobId
      );
      if (parent.stage === "reply_committed") {
        sawReplyCommittedSnapshot = true;
      }
      if (chain && chain.seenLoopSigs.length > 0) {
        // loopSig and child job MUST appear together atomically — NEVER orphaned!
        expect(childJobs.length).toBeGreaterThanOrEqual(1);
      }
      if (parent.stage === "done") {
        expect(childJobs.length).toBeGreaterThanOrEqual(1);
        if (childJobs.some((c) => c.stage === "queued")) {
          sawAtomicParentDoneWithChildSnapshot = true;
        }
      }
    }

    expect(sawReplyCommittedSnapshot).toBe(true);
    expect(sawAtomicParentDoneWithChildSnapshot).toBe(true);

    // Now simulate restarting from the EXACT post-atomic snapshot (parent=done, Beta=queued):
    const atomicSnap = storage.saveHistory.find((s) => {
      const p = s.jobs[parentJobId];
      const children = Object.values(s.jobs).filter((j) => j.jobId !== parentJobId);
      return p?.stage === "done" && children.some((c) => c.stage === "queued");
    })!;
    expect(atomicSnap).toBeTruthy();

    const replayStorage = new MemoryQueueStorage();
    await replayStorage.save(atomicSnap);
    const replayStore = new QueueStore(replayStorage);
    await replayStore.init();

    let replayBetaCalls = 0;
    const replayEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      {
        codex: makeAdapter("codex", async () => ({
          threadId: "thr_alpha",
          turnId: "t_a2",
          replyText: "Alpha 重启收尾。",
          durationMs: 1,
          toolsUsed: [],
        })),
        agy: makeAdapter("agy", async () => {
          replayBetaCalls++;
          return {
            threadId: "thr_beta",
            turnId: "t_b2",
            replyText: "Beta 重启恢复通过。",
            durationMs: 1,
            toolsUsed: [],
          };
        }),
      },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      replayStore
    );

    const replayReport = await replayEngine.recoverPersistedQueue();
    expect(replayReport.resumedQueued).toBe(1);
    expect(replayBetaCalls).toBe(1);
  });

  it("Combined Fault Injection #1: synced external commentary in Markdown (with reply_to) is NOT mistaken for done", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-stage3-synced-prog-"));
    try {
      const vault = new MemoryVault();
      const alphaPath = "Agent Post/Threads/Alpha.md";
      const baseDoc = renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_prog_only",
        hostId: "mac-A",
      });

      const env = buildAgentEnvelope({
        userPrompt: "执行高危脚本",
        senderHandle: "@me",
        targetHandle: "Alpha",
        sourcePath: alphaPath,
        hydratedNotes: [],
        contactsRoster: [],
        isInlineMention: true,
        mode: "inline",
        messageId: "m_synced_prog_1",
      });
      const logPath = path.join(tmpDir, "prog.jsonl");
      fs.writeFileSync(
        logPath,
        [
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: env }] },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              phase: "commentary",
              content: [{ type: "output_text", text: "progress: 正在执行中..." }],
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      // Step 1: Real CodexAdapter + appendExternalTurns syncs commentary (with `origin=external | reply_to=m_synced_prog_1`) into Markdown
      const realCodex = new CodexAdapter(() => "");
      const summary: ExternalThreadSummary = {
        provider: "codex",
        externalId: "thr_prog_only",
        title: "prog",
        preview: "",
        updatedAt: Date.now(),
        rolloutPath: logPath,
      };
      const extTurns = await realCodex.fetchExternalTurns(summary, undefined, 20);
      const synced = appendExternalTurns(baseDoc, extTurns, "Alpha", "codex", false);
      expect(synced.updatedMarkdown).toContain("origin=external");
      expect(synced.updatedMarkdown).toContain("reply_to=m_synced_prog_1");
      await vault.create(alphaPath, synced.updatedMarkdown);

      // Step 2: Restart recovery with `executing` job -> MUST enter `needs_reconcile`, NEVER `done`!
      const storage = new MemoryQueueStorage();
      await storage.save({
        version: 1,
        chains: {
          c_sp: { chainId: "c_sp", hostId: "mac-A", seenLoopSigs: [], updatedAt: Date.now() },
        },
        jobs: {
          rk_sp: {
            jobId: "rk_sp",
            hostId: "mac-A",
            sourcePath: alphaPath,
            chainId: "c_sp",
            messageId: "m_synced_prog_1",
            stage: "executing",
            invokedTargets: ["Alpha"],
            createdAt: Date.now() - 1000,
            updatedAt: Date.now() - 1000,
            trigger: {
              kind: "draft-gate",
              lineIndex: 5,
              rawLine: "- [x] 发送给 @Alpha",
              targets: ["Alpha"],
              prompt: "执行高危脚本",
              contextSnippet: "",
              currentHeading: "## @me",
              senderHandle: "@me",
              hop: 0,
              receiptKey: "rk_sp",
              chainId: "c_sp",
              messageId: "m_synced_prog_1",
            },
          },
        },
      });

      const queueStore = new QueueStore(storage);
      await queueStore.init();
      const contacts = new ContactsRegistry();
      await contacts.rebuildFromVault(vault);
      let sendCalls = 0;
      const adapter: AgentAdapter = {
        id: "codex",
        detectRuntime: async () => ({ provider: "codex", available: true }),
        listExternalThreads: async () => [summary],
        fetchExternalTurns: (s, after, limit) => realCodex.fetchExternalTurns(s, after, limit),
        sendTurn: async () => {
          sendCalls++;
          return { threadId: "thr_prog_only", replyText: "NO", durationMs: 1, toolsUsed: [] };
        },
      };

      const engine = new RelayEngine(
        vault,
        contacts,
        new ReceiptStore(),
        { codex: adapter },
        () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
        {},
        () => makeDevice("mac-A"),
        undefined,
        undefined,
        undefined,
        queueStore
      );

      const report = await engine.recoverPersistedQueue();
      expect(sendCalls).toBe(0);
      expect(report.needsReconcile).toBe(1);
      expect(report.reconciledExternal).toBe(0);
      expect(queueStore.getJob("rk_sp")?.stage).toBe("needs_reconcile");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Combined Fault Injection #2: transient save failure during atomic next-hop commit preserves reply_committed so restart resumes next hop", async () => {
    const vault = new MemoryVault();
    const roomPath = "Agent Post/Rooms/TransientFail.md";
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\n  - Beta\nstatus: idle\nnext_turn_seq: 1\nupdated: 2027-01-02 23:47\n---\n\n# TransientFail\n\n---\n\n## @me\n\n@Alpha 完成后交给 Beta\n\n- [x] 发送给 @Alpha @Beta\n`
    );

    const backing = new MemoryQueueStorage();
    let failAtomicNextHopOnce = true;
    const transientPersistence: QueuePersistence = {
      load: () => backing.load(),
      async save(state) {
        const hasDoneParentWithChild =
          Object.values(state.jobs).some((j) => j.stage === "done") &&
          Object.values(state.jobs).some((j) => j.stage === "queued");
        if (failAtomicNextHopOnce && hasDoneParentWithChild) {
          failAtomicNextHopOnce = false;
          throw new Error("Transient I/O error during atomic next-hop commit");
        }
        await backing.save(state);
      },
    };

    const store1 = new QueueStore(transientPersistence);
    await store1.init();
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let alphaCalls = 0;
    let betaCalls = 0;
    const codex = makeAdapter("codex", async (req) => {
      alphaCalls++;
      return {
        threadId: "thr_alpha",
        turnId: `t_a_${alphaCalls}`,
        replyText: req.prompt.includes("完成后交给 Beta")
          ? "Alpha 写完了。\n\n@Beta 请复审"
          : "Alpha 最终收尾。",
        durationMs: 5,
        toolsUsed: [],
      };
    });
    const agy = makeAdapter("agy", async () => {
      betaCalls++;
      return {
        threadId: "thr_beta",
        turnId: `t_b_${betaCalls}`,
        replyText: "Beta 恢复后复审通过。",
        durationMs: 5,
        toolsUsed: [],
      };
    });

    const engine1 = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      store1
    );

    // First run throws on the atomic next-hop commit; outer catch MUST preserve `reply_committed`!
    await expect(engine1.processFile(roomPath)).rejects.toThrow("Transient I/O error");
    const persistedJobs = Object.values((await backing.load())!.jobs);
    expect(persistedJobs).toHaveLength(1);
    expect(persistedJobs[0].stage).toBe("reply_committed");
    expect(betaCalls).toBe(0);

    // Storage is now healthy again -> restart & recover MUST resume Beta without re-running Alpha's first turn!
    const store2 = new QueueStore(transientPersistence);
    await store2.init();
    const engine2 = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      store2
    );

    const report = await engine2.recoverPersistedQueue();
    expect(report.resumedNextHops).toBe(1);
    expect(betaCalls).toBe(1);
    // Alpha ran once before crash + once for Beta's auto-return = 2 total (NEVER replayed Hop 0!)
    expect(alphaCalls).toBe(2);
    expect(await vault.read(roomPath)).toContain("Beta 恢复后复审通过。");
    expect((await vault.read(roomPath)).split("Alpha 写完了。").length - 1).toBe(1);
  });
});

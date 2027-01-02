import { describe, expect, it } from "vitest";
import {
  SchedulerCancelledError,
  SessionScheduler,
} from "../src/engine/sessionScheduler";
import { RelayEngine } from "../src/engine/relay";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import {
  renderNewRoomDocument,
  renderNewThreadDocument,
} from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  ExternalThreadSummary,
  ExternalTurn,
  ProviderId,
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

function makeAdapter(
  id: ProviderId,
  handler: (req: SendTurnRequest) => Promise<SendTurnResult>
): AgentAdapter {
  return {
    id,
    async detectRuntime(): Promise<RuntimeStatus> {
      return { provider: id, available: true, version: "mock-1.0" };
    },
    async listExternalThreads(): Promise<ExternalThreadSummary[]> {
      return [];
    },
    async fetchExternalTurns(): Promise<ExternalTurn[]> {
      return [];
    },
    sendTurn: handler,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("Stage 2: SessionScheduler unit invariants", () => {
  it("merges queues in FIFO order on aliasSessionKey migration with peak concurrency = 1", async () => {
    const scheduler = new SessionScheduler();
    const order: string[] = [];
    let current = 0;
    let peak = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });

    const jobMeta = (id: string, sessionKey: string, chainId = "c_1") => ({
      jobId: id,
      sessionKey,
      chainId,
      receiptKey: `rk_${id}`,
      filePath: `Room_${id}.md`,
      targetHandle: "Alpha",
      enqueuedAt: Date.now(),
    });

    const pA = scheduler.enqueue(jobMeta("A", "codex:file:Alpha.md"), async () => {
      current++;
      peak = Math.max(peak, current);
      order.push("A:start");
      await gateA;
      // Migrate key mid-run right when threadId is discovered
      scheduler.aliasSessionKey("codex:file:Alpha.md", "codex:thr_123");
      order.push("A:end");
      current--;
      return "A";
    });

    // B queues on oldKey before migration
    const pB = scheduler.enqueue(jobMeta("B", "codex:file:Alpha.md"), async () => {
      current++;
      peak = Math.max(peak, current);
      order.push("B");
      await delay(5);
      current--;
      return "B";
    });

    // Release A so it migrates `oldKey -> newKey`, then C arrives on newKey and D on oldKey
    releaseA();
    await delay(0);

    const pC = scheduler.enqueue(jobMeta("C", "codex:thr_123"), async () => {
      current++;
      peak = Math.max(peak, current);
      order.push("C");
      current--;
      return "C";
    });

    const pD = scheduler.enqueue(jobMeta("D", "codex:file:Alpha.md"), async () => {
      current++;
      peak = Math.max(peak, current);
      order.push("D");
      current--;
      return "D";
    });

    expect(await Promise.all([pA, pB, pC, pD])).toEqual(["A", "B", "C", "D"]);
    expect(peak).toBe(1);
    expect(order).toEqual(["A:start", "A:end", "B", "C", "D"]);
    expect(scheduler.getSnapshot()).toEqual({
      activeLanes: 0,
      runningCount: 0,
      queuedCount: 0,
      runningJobs: [],
      queuedJobs: [],
    });
  });

  it("isolates exceptions and separates single-job cancellation from chain cancellation", async () => {
    const scheduler = new SessionScheduler();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const ran: string[] = [];

    const meta = (id: string, chainId: string) => ({
      jobId: id,
      sessionKey: "codex:thr_shared",
      chainId,
      receiptKey: `rk_${id}`,
      filePath: `Room_${chainId}.md`,
      targetHandle: "Alpha",
      enqueuedAt: Date.now(),
    });

    const p1 = scheduler.enqueue(meta("1", "chain_A"), async () => {
      ran.push("1");
      await firstGate;
      throw new Error("simulated crash");
    });
    const p2 = scheduler.enqueue(meta("2", "chain_B"), async () => {
      ran.push("2");
      return "ok-2";
    });
    const p3 = scheduler.enqueue(meta("3", "chain_A"), async () => {
      ran.push("3");
      return "ok-3";
    });
    const p4 = scheduler.enqueue(meta("4", "chain_C"), async () => {
      ran.push("4");
      return "ok-4";
    });
    const p5 = scheduler.enqueue(meta("5", "chain_D"), async () => {
      ran.push("5");
      return "ok-5";
    });

    // Cancel single job #4 (chain_C) and whole chain_A (purges #3), leaving #2 and #5 intact
    expect(scheduler.cancelQueuedJob("rk_4")).toBe(true);
    expect(scheduler.cancelChain("chain_A")).toBe(1);

    releaseFirst();

    await expect(p1).rejects.toThrow("simulated crash");
    await expect(p3).rejects.toBeInstanceOf(SchedulerCancelledError);
    await expect(p4).rejects.toBeInstanceOf(SchedulerCancelledError);
    expect(await p2).toBe("ok-2");
    expect(await p5).toBe("ok-5");
    expect(ran).toEqual(["1", "2", "5"]);
    expect(scheduler.getSnapshot().activeLanes).toBe(0);
  });

  it("reports accurate runningCount and preserves global FIFO enqueue order when merging two already-active lanes", async () => {
    const scheduler = new SessionScheduler();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const order: string[] = [];

    const meta = (id: string, key: string) => ({
      jobId: id,
      sessionKey: key,
      chainId: `c_${id}`,
      receiptKey: `rk_${id}`,
      filePath: `Room_${id}.md`,
      targetHandle: "Alpha",
      enqueuedAt: Date.now(),
    });

    // seq 1: A running on oldKey; seq 2: B running on newKey
    const pA = scheduler.enqueue(meta("A", "codex:thr_old"), async () => {
      order.push("A");
      await gateA;
    });
    const pB = scheduler.enqueue(meta("B", "codex:thr_new"), async () => {
      order.push("B");
      await gateB;
    });
    // seq 3: C queued on oldKey BEFORE seq 4: D queued on newKey
    const pC = scheduler.enqueue(meta("C", "codex:thr_old"), async () => {
      order.push("C");
    });
    const pD = scheduler.enqueue(meta("D", "codex:thr_new"), async () => {
      order.push("D");
    });

    await delay(5);
    scheduler.aliasSessionKey("codex:thr_old", "codex:thr_new");

    // Snapshot MUST accurately report BOTH currently executing jobs (2, never 1)
    const midSnap = scheduler.getSnapshot();
    expect(midSnap.runningCount).toBe(2);
    expect(midSnap.queuedCount).toBe(2);

    releaseA();
    await delay(5);
    // B is still running -> neither C nor D may start yet!
    expect(order).toEqual(["A", "B"]);
    expect(scheduler.getSnapshot().runningCount).toBe(1);

    releaseB();
    await Promise.all([pA, pB, pC, pD]);

    // Global enqueue order strictly preserved: C (seq 3) BEFORE D (seq 4)
    expect(order).toEqual(["A", "B", "C", "D"]);
    expect(scheduler.getSnapshot().activeLanes).toBe(0);
  });
});

describe("Stage 2: RelayEngine + SessionScheduler integration & stress tests", () => {
  it("serializes same Agent Session across 2 Rooms + DM (peak concurrency = 1) while running distinct Sessions in parallel", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomA = "Agent Post/Rooms/RoomA.md";
    const roomB = "Agent Post/Rooms/RoomB.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha_shared",
      }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nDM 任务给 Alpha\n\n- [x] 发送给 @Alpha"
      )
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "agy",
        threadId: "thr_beta_separate",
      })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({
        title: "RoomA",
        participants: ["Alpha", "Beta"],
      }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\nRoomA 并发任务\n\n- [x] 发送给 @Alpha @Beta"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({
        title: "RoomB",
        participants: ["Alpha"],
      }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nRoomB 同 Session 任务\n\n- [x] 发送给 @Alpha"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let alphaCurrent = 0;
    let alphaPeak = 0;
    let totalCurrent = 0;
    let totalPeak = 0;

    const codex = makeAdapter("codex", async () => {
      alphaCurrent++;
      totalCurrent++;
      alphaPeak = Math.max(alphaPeak, alphaCurrent);
      totalPeak = Math.max(totalPeak, totalCurrent);
      await delay(25);
      alphaCurrent--;
      totalCurrent--;
      return {
        threadId: "thr_alpha_shared",
        turnId: `codex_t_${Math.random().toString(36).slice(2, 8)}`,
        replyText: "Alpha done",
        durationMs: 25,
        toolsUsed: [],
      };
    });

    const agy = makeAdapter("agy", async () => {
      totalCurrent++;
      totalPeak = Math.max(totalPeak, totalCurrent);
      await delay(25);
      totalCurrent--;
      return {
        threadId: "thr_beta_separate",
        turnId: "agy_t_1",
        replyText: "Beta done",
        durationMs: 25,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    await Promise.all([
      engine.processFile(roomA),
      engine.processFile(roomB),
      engine.processFile(alphaPath),
    ]);

    // Same Session across RoomA + RoomB + DM MUST have peak concurrency = 1!
    expect(alphaPeak).toBe(1);
    // Distinct Sessions (Alpha + Beta) MUST still run in parallel!
    expect(totalPeak).toBe(2);
    expect(await vault.read(roomA)).toContain("Alpha done");
    expect(await vault.read(roomA)).toContain("Beta done");
    expect(await vault.read(roomB)).toContain("Alpha done");
    expect(await vault.read(alphaPath)).toContain("Alpha done");
    expect(engine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("migrates session lock on first thread_id bind so queued Rooms reuse the newly bound thread without forking", async () => {
    const vault = new MemoryVault();
    const freshPath = "Agent Post/Threads/Fresh.md";
    const roomA = "Agent Post/Rooms/RoomA.md";
    const roomB = "Agent Post/Rooms/RoomB.md";
    const roomC = "Agent Post/Rooms/RoomC.md";

    await vault.create(
      freshPath,
      renderNewThreadDocument({
        handle: "Fresh",
        provider: "codex",
        threadId: "", // Unbound! Initial sessionKey is `codex:file:Agent Post/Threads/Fresh.md`
      })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({ title: "RoomA", participants: ["Fresh"] }).replace(
        "\n\n- [ ] 发送给 @Fresh",
        "\n\n第一次建会话\n\n- [x] 发送给 @Fresh"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({ title: "RoomB", participants: ["Fresh"] }).replace(
        "\n\n- [ ] 发送给 @Fresh",
        "\n\n排队等首次绑定\n\n- [x] 发送给 @Fresh"
      )
    );
    await vault.create(
      roomC,
      renderNewRoomDocument({ title: "RoomC", participants: ["Fresh"] }).replace(
        "\n\n- [ ] 发送给 @Fresh",
        "\n\n绑定后立即到达\n\n- [x] 发送给 @Fresh"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let current = 0;
    let peak = 0;
    const seenThreadIds: Array<string | undefined> = [];

    const codex = makeAdapter("codex", async (req) => {
      current++;
      peak = Math.max(peak, current);
      seenThreadIds.push(req.threadId);
      await delay(20);
      current--;
      return {
        threadId: req.threadId ?? "thr_fresh_bound_999",
        turnId: `t_${seenThreadIds.length}`,
        replyText: `Reply #${seenThreadIds.length}`,
        durationMs: 20,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );

    // RoomA and RoomB both start with unbound key; RoomC arrives mid-flight
    const pAB = Promise.all([engine.processFile(roomA), engine.processFile(roomB)]);
    await delay(10);
    const pC = engine.processFile(roomC);
    await Promise.all([pAB, pC]);

    expect(peak).toBe(1);
    // Only the very first call starts unbound (`undefined`); RoomB and RoomC BOTH reuse `thr_fresh_bound_999`!
    expect(seenThreadIds).toEqual([
      undefined,
      "thr_fresh_bound_999",
      "thr_fresh_bound_999",
    ]);
    expect(splitFrontmatter(await vault.read(freshPath)).data.thread_id).toBe(
      "thr_fresh_bound_999"
    );
    expect(engine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("releases session lock before next-hop relay (no deadlock on Alpha -> Beta -> Alpha + concurrent RoomB) and recovers after adapter errors", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomA = "Agent Post/Rooms/RoomA.md";
    const roomB = "Agent Post/Rooms/RoomB.md";
    const roomC = "Agent Post/Rooms/RoomC.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta" })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({ title: "RoomA", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 请做完交 Beta\n\n- [x] 发送给 @Alpha @Beta"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({ title: "RoomB", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nRoomB 故障任务\n\n- [x] 发送给 @Alpha"
      )
    );
    await vault.create(
      roomC,
      renderNewRoomDocument({ title: "RoomC", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nRoomC 后续正常任务\n\n- [x] 发送给 @Alpha"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let alphaCurrent = 0;
    let alphaPeak = 0;
    let alphaCalls = 0;

    const codex = makeAdapter("codex", async (req) => {
      alphaCurrent++;
      alphaPeak = Math.max(alphaPeak, alphaCurrent);
      alphaCalls++;
      const callIdx = alphaCalls;
      await delay(10);
      alphaCurrent--;
      if (req.prompt.includes("RoomB 故障任务")) {
        throw new Error("boom in RoomB");
      }
      if (req.prompt.includes("请做完交 Beta")) {
        return {
          threadId: "thr_alpha",
          turnId: `a_${callIdx}`,
          replyText: "Alpha 第一跳完成。\n\n@Beta 请复审",
          durationMs: 10,
          toolsUsed: [],
        };
      }
      return {
        threadId: "thr_alpha",
        turnId: `a_${callIdx}`,
        replyText: `Alpha 完成 #${callIdx}`,
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const agy = makeAdapter("agy", async () => {
      // Confirm Alpha's session lock is NOT held while Beta executes!
      await delay(10);
      return {
        threadId: "thr_beta",
        turnId: "b_1",
        replyText: "Beta 复审通过！",
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 })
    );

    await Promise.all([
      engine.processFile(roomA),
      engine.processFile(roomB),
      engine.processFile(roomC),
    ]);

    expect(alphaPeak).toBe(1);
    expect(await vault.read(roomA)).toContain("Beta 复审通过！");
    expect(await vault.read(roomB)).toContain("boom in RoomB");
    // RoomC MUST NOT be wedged by RoomB's thrown error!
    expect(await vault.read(roomC)).toContain("Alpha 完成");
    expect(engine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("steers RoomA while RoomB is queued on the same Session, and cancelling RoomB leaves RoomA untouched", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const roomA = "Agent Post/Rooms/RoomA.md";
    const roomB = "Agent Post/Rooms/RoomB.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha" })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({ title: "RoomA", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nRoomA 长任务\n\n- [x] 发送给 @Alpha"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({ title: "RoomB", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nRoomB 排队任务\n\n- [x] 发送给 @Alpha"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let releaseRoomA!: () => void;
    const gateRoomA = new Promise<void>((r) => {
      releaseRoomA = r;
    });
    const steeredPrompts: string[] = [];
    const executedPrompts: string[] = [];

    const codex = makeAdapter("codex", async (req) => {
      executedPrompts.push(req.prompt);
      req.onSteerReady?.({
        mode: "native",
        async steer(prompt) {
          steeredPrompts.push(prompt);
          return { mode: "native", accepted: true };
        },
      });
      await gateRoomA;
      return {
        threadId: "thr_alpha",
        turnId: "t_room_a",
        replyText: "RoomA 完成（已接收纠偏）",
        durationMs: 20,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );

    const pA = engine.processFile(roomA);
    await delay(10);
    const pB = engine.processFile(roomB);
    await delay(10);

    // RoomA is active; RoomB is queued in SessionScheduler
    expect(engine.getSchedulerSnapshot().runningCount).toBe(1);
    expect(engine.getSchedulerSnapshot().queuedCount).toBe(1);

    // Mid-turn steer via RoomA (or Alpha's DM) hits RoomA cleanly
    const steerRes = await engine.steerFile(alphaPath, "先查日志再改代码");
    expect(steerRes.ok).toBe(true);
    expect(steeredPrompts).toEqual(["先查日志再改代码"]);

    // Cancel RoomB while queued -> drops ONLY RoomB without aborting RoomA!
    expect(engine.cancelAllRunsForFile(roomB)).toBe(1);
    expect(engine.getSchedulerSnapshot().runningCount).toBe(1);
    expect(engine.getSchedulerSnapshot().queuedCount).toBe(0);

    releaseRoomA();
    await Promise.all([pA, pB]);

    expect(executedPrompts).toHaveLength(1);
    expect(await vault.read(roomA)).toContain("RoomA 完成（已接收纠偏）");
    expect(splitFrontmatter(await vault.read(roomB)).data.status).toBe("idle");
    expect(engine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("handles a 500-hop flat relay stress test cleanly with O(1) stack, exact order, zero duplicates, and clean mid-chain cancellation", async () => {
    const TOTAL_HOPS = 500;
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomPath = "Agent Post/Rooms/Marathon.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta" })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({ title: "Marathon", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 启动 500 跳长程压力测试\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const sequence: number[] = [];
    const seenChains = new Set<string>();
    const activeBySession = new Map<string, number>();
    let maxConcurrencyPerSession = 0;

    const recordRun = (session: string) => {
      const next = (activeBySession.get(session) ?? 0) + 1;
      activeBySession.set(session, next);
      maxConcurrencyPerSession = Math.max(maxConcurrencyPerSession, next);
    };
    const releaseRun = (session: string) => {
      activeBySession.set(session, (activeBySession.get(session) ?? 1) - 1);
    };

    const makeRelayMock = (
      provider: ProviderId,
      self: string,
      peer: string,
      threadId: string
    ) =>
      makeAdapter(provider, async () => {
        const key = `${provider}:${threadId}`;
        recordRun(key);
        const step = sequence.length + 1;
        sequence.push(step);
        releaseRun(key);
        const handoff =
          step < TOTAL_HOPS - 1 ? `\n\n@${peer} 继续第 ${step + 1} 跳` : "";
        return {
          threadId,
          turnId: `${provider}_step_${step}`,
          replyText: `${self} 完成第 ${step} 跳。${handoff}`,
          durationMs: 1,
          toolsUsed: [],
        };
      });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      {
        codex: makeRelayMock("codex", "Alpha", "Beta", "thr_alpha"),
        agy: makeRelayMock("agy", "Beta", "Alpha", "thr_beta"),
      },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 }),
      {
        onActiveRunsChange: (runs) => {
          for (const r of runs) seenChains.add(r.chainId);
        },
      }
    );

    await engine.processFile(roomPath);

    expect(sequence).toHaveLength(TOTAL_HOPS);
    expect(sequence[0]).toBe(1);
    expect(sequence[TOTAL_HOPS - 1]).toBe(TOTAL_HOPS);
    expect(new Set(sequence).size).toBe(TOTAL_HOPS);
    expect(seenChains.size).toBe(1);
    expect(maxConcurrencyPerSession).toBe(1);
    expect(engine.getActiveRuns()).toHaveLength(0);
    expect(engine.getSchedulerSnapshot()).toEqual({
      activeLanes: 0,
      runningCount: 0,
      queuedCount: 0,
      runningJobs: [],
      queuedJobs: [],
    });

    // Mid-chain cancellation check: cancel chain at hop 25 of a 500-hop run -> halts immediately & leaves queue clean
    const cancelRoom = "Agent Post/Rooms/CancelTest.md";
    await vault.create(
      cancelRoom,
      renderNewRoomDocument({ title: "CancelTest", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 启动可取消长链\n\n- [x] 发送给 @Alpha @Beta"
      )
    );
    let cancelSteps = 0;
    let capturedChainId = "";
    const cancelAdapter = (provider: ProviderId, peer: string, tid: string) =>
      makeAdapter(provider, async () => {
        cancelSteps++;
        if (cancelSteps === 25 && capturedChainId) {
          cancelEngine.cancelChain(capturedChainId);
        }
        return {
          threadId: tid,
          turnId: `c_${cancelSteps}`,
          replyText: `Step ${cancelSteps}\n\n@${peer} next ${cancelSteps + 1}`,
          durationMs: 1,
          toolsUsed: [],
        };
      });
    const cancelEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      {
        codex: cancelAdapter("codex", "Beta", "thr_alpha"),
        agy: cancelAdapter("agy", "Alpha", "thr_beta"),
      },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 }),
      {
        onActiveRunsChange: (runs) => {
          if (!capturedChainId && runs[0]?.chainId) {
            capturedChainId = runs[0].chainId;
          }
        },
      }
    );

    await cancelEngine.processFile(cancelRoom);
    expect(cancelSteps).toBe(25);
    expect(cancelEngine.getActiveRuns()).toHaveLength(0);
    expect(cancelEngine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("re-routes a queued job when its contact is rebound to another busy Session mid-wait (peak concurrency = 1)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomA = "Agent Post/Rooms/RoomA.md";
    const roomB = "Agent Post/Rooms/RoomB.md";
    const roomC = "Agent Post/Rooms/RoomC.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_old" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "codex", threadId: "thr_new" })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({ title: "RoomA", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nAlpha 旧会话任务 1\n\n- [x] 发送给 @Alpha"
      )
    );
    await vault.create(
      roomC,
      renderNewRoomDocument({ title: "RoomC", participants: ["Alpha"] }).replace(
        "\n\n- [ ] 发送给 @Alpha",
        "\n\nAlpha 排队中将重绑任务 2\n\n- [x] 发送给 @Alpha"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({ title: "RoomB", participants: ["Beta"] }).replace(
        "\n\n- [ ] 发送给 @Beta",
        "\n\nBeta 新会话长任务\n\n- [x] 发送给 @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    let releaseRoomA!: () => void;
    let releaseRoomB!: () => void;
    const gateRoomA = new Promise<void>((r) => {
      releaseRoomA = r;
    });
    const gateRoomB = new Promise<void>((r) => {
      releaseRoomB = r;
    });

    const activeByThread = new Map<string, number>();
    const peakByThread = new Map<string, number>();
    const log: string[] = [];

    const codex = makeAdapter("codex", async (req) => {
      const tid = req.threadId ?? "unbound";
      const cur = (activeByThread.get(tid) ?? 0) + 1;
      activeByThread.set(tid, cur);
      peakByThread.set(tid, Math.max(peakByThread.get(tid) ?? 0, cur));

      if (req.prompt.includes("Alpha 旧会话任务 1")) {
        log.push("roomA:start");
        await gateRoomA;
        log.push("roomA:end");
      } else if (req.prompt.includes("Beta 新会话长任务")) {
        log.push("roomB:start");
        await gateRoomB;
        log.push("roomB:end");
      } else {
        log.push(`roomC:run:${tid}`);
        await delay(10);
      }

      activeByThread.set(tid, (activeByThread.get(tid) ?? 1) - 1);
      return {
        threadId: tid,
        turnId: `t_${log.length}`,
        replyText: `done ${tid}`,
        durationMs: 10,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => DEFAULT_SETTINGS
    );

    const pA = engine.processFile(roomA);
    const pB = engine.processFile(roomB);
    await delay(10);
    // Queue RoomC behind RoomA on `thr_old`
    const pC = engine.processFile(roomC);
    await delay(10);

    // Rebind Alpha to Beta's currently busy `thr_new` while RoomC is waiting in queue!
    const reboundDoc = (await vault.read(alphaPath)).replace(
      "thread_id: thr_old",
      "thread_id: thr_new"
    );
    await vault.modify(alphaPath, reboundDoc);
    contacts.upsertFromDocument(alphaPath, reboundDoc);

    // Release RoomA while Beta (RoomB) is STILL running on `thr_new`!
    releaseRoomA();
    await delay(15);

    // RoomC MUST NOT have started yet because `thr_new` is busy with RoomB!
    expect(log.some((e) => e.startsWith("roomC:"))).toBe(false);
    expect(peakByThread.get("thr_new")).toBe(1);

    releaseRoomB();
    await Promise.all([pA, pB, pC]);

    expect(peakByThread.get("thr_new")).toBe(1);
    expect(log).toContain("roomC:run:thr_new");
    expect(log.indexOf("roomB:end")).toBeLessThan(log.indexOf("roomC:run:thr_new"));
    expect(engine.getSchedulerSnapshot().activeLanes).toBe(0);
  });

  it("keeps RelayEngine.whenIdle() pending across multi-hop relays and ignores late replies after cancelRun()", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomIdle = "Agent Post/Rooms/IdleChain.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_alpha" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_beta" })
    );
    await vault.create(
      roomIdle,
      renderNewRoomDocument({ title: "IdleChain", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 启动三步接力\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const events: string[] = [];
    let alphaStep = 0;

    const codex = makeAdapter("codex", async () => {
      alphaStep++;
      const n = alphaStep;
      events.push(`alpha:${n}:start`);
      await delay(15);
      events.push(`alpha:${n}:end`);
      return {
        threadId: "thr_alpha",
        turnId: `a_${n}`,
        replyText: n === 1 ? "Alpha 交接。\n\n@Beta 请处理" : "Alpha 最终收尾。",
        durationMs: 15,
        toolsUsed: [],
      };
    });

    const agy = makeAdapter("agy", async () => {
      events.push("beta:start");
      await delay(15);
      events.push("beta:end");
      return {
        threadId: "thr_beta",
        turnId: "b_1",
        replyText: "Beta 已完成。",
        durationMs: 15,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 })
    );

    const runPromise = engine.processFile(roomIdle);
    await delay(5);
    const idlePromise = engine.whenIdle().then(() => {
      events.push("whenIdle:resolved");
    });

    await Promise.all([runPromise, idlePromise]);

    // `whenIdle()` MUST resolve strictly AFTER Alpha(1), Beta, AND Alpha(2 auto-return) all complete!
    expect(events.indexOf("whenIdle:resolved")).toBe(events.length - 1);
    expect(events).toEqual([
      "alpha:1:start",
      "alpha:1:end",
      "beta:start",
      "beta:end",
      "alpha:2:start",
      "alpha:2:end",
      "whenIdle:resolved",
    ]);

    // --- Part 2: Adapter ignores AbortSignal and resolves late after `cancelRun()` ---
    const roomCancel = "Agent Post/Rooms/LateCancel.md";
    await vault.create(
      roomCancel,
      renderNewRoomDocument({ title: "LateCancel", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 测试取消后迟到结果\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    let releaseLateAdapter!: () => void;
    const lateGate = new Promise<void>((r) => {
      releaseLateAdapter = r;
    });
    let betaWokenAfterCancel = false;
    let activeReceiptKey = "";

    const lateCodex = makeAdapter("codex", async () => {
      // Deliberately ignores `req.signal` and returns a reply delegating to `@Beta`!
      await lateGate;
      return {
        threadId: "thr_alpha",
        turnId: "late_1",
        replyText: "迟到的回复\n\n@Beta 请继续",
        durationMs: 20,
        toolsUsed: [],
      };
    });
    const lateAgy = makeAdapter("agy", async () => {
      betaWokenAfterCancel = true;
      return {
        threadId: "thr_beta",
        turnId: "late_b",
        replyText: "不应被唤醒",
        durationMs: 5,
        toolsUsed: [],
      };
    });

    const cancelEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex: lateCodex, agy: lateAgy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 }),
      {
        onActiveRunsChange: (runs) => {
          if (!activeReceiptKey && runs[0]?.receiptKey) {
            activeReceiptKey = runs[0].receiptKey;
          }
        },
      }
    );

    const lateRun = cancelEngine.processFile(roomCancel);
    await delay(10);
    expect(activeReceiptKey).not.toBe("");
    expect(cancelEngine.cancelRun(activeReceiptKey)).toBe(true);
    releaseLateAdapter();
    await lateRun;
    await cancelEngine.whenIdle();

    expect(betaWokenAfterCancel).toBe(false);
    expect(await vault.read(roomCancel)).not.toContain("迟到的回复");
    expect(splitFrontmatter(await vault.read(roomCancel)).data.status).toBe("idle");
  });
});

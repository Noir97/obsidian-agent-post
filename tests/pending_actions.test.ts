import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  applyPendingActionDecision,
  findLatestPendingAction,
} from "../src/protocol/pendingAction";
import { findHiddenProtocolMetaRanges } from "../src/ui/editor/protocolMeta";
import { createActionBarField } from "../src/ui/editor/actionBar";
import { PersistedQueueState, QueueStore } from "../src/engine/queueStore";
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
  LocalDeviceConfig,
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

describe("Stage 4: Actionable waiting / needs_reconcile UX closure & cross-device idempotency", () => {
  it("handles max_hops waiting: writes actionable block, supports Continue Relay (approve) and End (dismiss)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomA = "Agent Post/Rooms/MaxHopsContinue.md";
    const roomB = "Agent Post/Rooms/MaxHopsEnd.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_b", hostId: "mac-A" })
    );
    await vault.create(
      roomA,
      renderNewRoomDocument({ title: "MaxHopsContinue", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 启动并触发接力上限\n\n- [x] 发送给 @Alpha @Beta"
      )
    );
    await vault.create(
      roomB,
      renderNewRoomDocument({ title: "MaxHopsEnd", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 启动后由用户结束\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let alphaCalls = 0;
    let betaCalls = 0;

    const codex = makeAdapter("codex", async (req) => {
      alphaCalls++;
      return {
        threadId: "thr_a",
        turnId: `a_${alphaCalls}`,
        replyText: req.prompt.includes("启动")
          ? "Alpha 第一跳完成。\n\n@Beta 请复审"
          : "Alpha 放行后最终收尾。",
        durationMs: 5,
        toolsUsed: [],
      };
    });
    const agy = makeAdapter("agy", async (req) => {
      betaCalls++;
      const isReturn = req.prompt.includes("Alpha 放行后最终收尾");
      return {
        threadId: "thr_b",
        turnId: `b_${betaCalls}`,
        replyText: isReturn
          ? "Beta 收到最终收尾，结束。"
          : "Beta 复审通过。\n\n@Alpha 请继续最终发版",
        durationMs: 5,
        toolsUsed: [],
      };
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({
        ...DEFAULT_SETTINGS,
        autoRelayEnabled: true,
        defaultAutoRelayMaxHops: 1, // Hop 1 (Alpha -> Beta) runs; Hop 2 (Beta -> Alpha) hits max_hops!
        defaultHostId: "mac-A",
      }),
      {},
      () => makeDevice("mac-A")
    );

    // 1. RoomA hits max_hops on Hop 2 -> writes actionable `reason=max_hops` block + `status: waiting`
    await engine.processFile(roomA);
    const docA = await vault.read(roomA);
    expect(splitFrontmatter(docA).data.status).toBe("waiting");
    const pendingA = findLatestPendingAction(docA);
    expect(pendingA).not.toBeNull();
    expect(pendingA?.reason).toBe("max_hops");
    expect(pendingA?.target).toBe("Alpha");
    // Hidden machine line is also recognized by Live Preview protocolMeta hider!
    expect(findHiddenProtocolMetaRanges(docA).some((r) => docA.slice(r.from, r.to).includes("ap:action="))).toBe(true);

    // User clicks "继续接力" (approve) -> Alpha runs and marks action `executed`!
    const approveRes = await engine.resolvePendingAction(roomA, pendingA!.actionId, "approve");
    expect(approveRes.applied).toBe(true);
    const docAAfter = await vault.read(roomA);
    expect(docAAfter).toContain("Alpha 放行后最终收尾。");
    expect(findLatestPendingAction(docAAfter)).toBeNull();
    expect(docAAfter).toContain("state=executed");

    // 2. RoomB hits max_hops -> user clicks "结束" (dismiss) -> status settles to `idle`, zero extra calls!
    const callsBeforeDismiss = alphaCalls;
    await engine.processFile(roomB);
    const pendingB = findLatestPendingAction(await vault.read(roomB));
    expect(pendingB?.reason).toBe("max_hops");
    const callsRightBeforeDismiss = alphaCalls;
    const dismissRes = await engine.resolvePendingAction(roomB, pendingB!.actionId, "dismiss");
    expect(dismissRes.applied).toBe(true);
    expect(alphaCalls).toBe(callsRightBeforeDismiss);
    expect(callsRightBeforeDismiss).toBeGreaterThan(callsBeforeDismiss);
    expect(splitFrontmatter(await vault.read(roomB)).data.status).toBe("idle");
    expect(findLatestPendingAction(await vault.read(roomB))).toBeNull();
  });

  it("handles manual_approval (autoRelayEnabled=false) with Mobile-to-Desktop idempotent approval & reject", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomPath = "Agent Post/Rooms/ManualGate.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_b", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({ title: "ManualGate", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 请评估\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let betaCalls = 0;

    const codex = makeAdapter("codex", async () => ({
      threadId: "thr_a",
      turnId: "a_1",
      replyText: "建议交给 Beta。\n\n@Beta 请核查权限配置",
      durationMs: 5,
      toolsUsed: [],
    }));
    const agy = makeAdapter("agy", async () => {
      betaCalls++;
      return {
        threadId: "thr_b",
        turnId: `b_${betaCalls}`,
        replyText: "Beta 已按人工放行完成核查。",
        durationMs: 5,
        toolsUsed: [],
      };
    });

    const settings = () => ({
      ...DEFAULT_SETTINGS,
      autoRelayEnabled: false, // Global auto-relay OFF!
      defaultHostId: "mac-A",
    });

    const desktopEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      settings,
      {},
      () => makeDevice("mac-A", "runner")
    );
    const mobileEngine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      settings,
      {},
      () => makeDevice("ios-1", "client")
    );

    await desktopEngine.processFile(roomPath);
    expect(betaCalls).toBe(0);
    const pending = findLatestPendingAction(await vault.read(roomPath));
    expect(pending?.reason).toBe("manual_approval");
    expect(pending?.target).toBe("Beta");
    expect(splitFrontmatter(await vault.read(roomPath)).data.status).toBe("waiting");

    // Simulate rapid 5x taps on iPhone Mobile client:
    // ONLY 1st tap applies (`state=approved`, `status=queued`), Mobile executes ZERO adapter calls!
    const tapResults = await Promise.all([
      mobileEngine.resolvePendingAction(roomPath, pending!.actionId, "approve"),
      mobileEngine.resolvePendingAction(roomPath, pending!.actionId, "approve"),
      mobileEngine.resolvePendingAction(roomPath, pending!.actionId, "approve"),
      mobileEngine.resolvePendingAction(roomPath, pending!.actionId, "approve"),
      mobileEngine.resolvePendingAction(roomPath, pending!.actionId, "approve"),
    ]);
    expect(tapResults.filter((r) => r.applied)).toHaveLength(1);
    expect(betaCalls).toBe(0);
    expect(splitFrontmatter(await vault.read(roomPath)).data.status).toBe("queued");

    // Desktop receives synced Markdown and scans 3 times -> Beta executes STRICTLY ONCE!
    await desktopEngine.processFile(roomPath);
    await desktopEngine.processFile(roomPath);
    await desktopEngine.processFile(roomPath);
    expect(betaCalls).toBe(1);
    expect(await vault.read(roomPath)).toContain("Beta 已按人工放行完成核查。");
    expect(await vault.read(roomPath)).toContain("state=executed");
  });

  it("handles needs_reconcile manual closure: Confirm Done (0 calls) vs Explicit Retry (1 exact call)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "codex", threadId: "thr_b", hostId: "mac-A" })
    );

    const queueStore = new QueueStore();
    await queueStore.upsertJob({
      jobId: "rk_rec_confirm",
      hostId: "mac-A",
      sourcePath: alphaPath,
      chainId: "c_rec_1",
      messageId: "m_rec_1",
      stage: "executing",
      invokedTargets: ["Alpha"],
      createdAt: Date.now() - 2000,
      updatedAt: Date.now() - 2000,
      trigger: {
        kind: "draft-gate",
        lineIndex: 5,
        rawLine: "- [x] 发送给 @Alpha",
        targets: ["Alpha"],
        prompt: "执行发布脚本",
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 0,
        receiptKey: "rk_rec_confirm",
        chainId: "c_rec_1",
        messageId: "m_rec_1",
      },
    });
    await queueStore.upsertJob({
      jobId: "rk_rec_retry",
      hostId: "mac-A",
      sourcePath: betaPath,
      chainId: "c_rec_2",
      messageId: "m_rec_2",
      stage: "executing",
      invokedTargets: ["Beta"],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      trigger: {
        kind: "draft-gate",
        lineIndex: 5,
        rawLine: "- [x] 发送给 @Beta",
        targets: ["Beta"],
        prompt: "重跑安全检查",
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 0,
        receiptKey: "rk_rec_retry",
        chainId: "c_rec_2",
        messageId: "m_rec_2",
      },
    });

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let alphaCalls = 0;
    let betaCalls = 0;
    const codex = makeAdapter("codex", async (req) => {
      if (req.threadId === "thr_a") alphaCalls++;
      else betaCalls++;
      return {
        threadId: req.threadId ?? "thr_b",
        turnId: "t_retry_1",
        replyText: "明确重试已执行完毕",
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

    const report = await engine.recoverPersistedQueue();
    expect(report.needsReconcile).toBe(2);
    expect(alphaCalls).toBe(0);
    expect(betaCalls).toBe(0);

    // 1. Alpha: user clicks "确认已完成" (confirm_done) -> 0 calls, queue job `done`, status `idle`
    const pendingAlpha = findLatestPendingAction(await vault.read(alphaPath));
    expect(pendingAlpha?.reason).toBe("needs_reconcile");
    const confirmRes = await engine.resolvePendingAction(
      alphaPath,
      pendingAlpha!.actionId,
      "confirm_done"
    );
    expect(confirmRes.applied).toBe(true);
    expect(alphaCalls).toBe(0);
    expect(queueStore.getJob("rk_rec_confirm")?.stage).toBe("done");
    expect(splitFrontmatter(await vault.read(alphaPath)).data.status).toBe("idle");

    // 2. Beta: user clicks "明确重试" (explicit_retry) -> executes ONCE cleanly
    const pendingBeta = findLatestPendingAction(await vault.read(betaPath));
    expect(pendingBeta?.reason).toBe("needs_reconcile");
    const retryRes = await engine.resolvePendingAction(
      betaPath,
      pendingBeta!.actionId,
      "explicit_retry"
    );
    expect(retryRes.applied).toBe(true);
    expect(betaCalls).toBe(1);
    expect(await vault.read(betaPath)).toContain("明确重试已执行完毕");

    // Repeating explicit_retry is strictly a no-op
    const retryAgain = await engine.resolvePendingAction(
      betaPath,
      pendingBeta!.actionId,
      "explicit_retry"
    );
    expect(retryAgain.applied).toBe(false);
    expect(betaCalls).toBe(1);
  });

  it("preserves O(1) CM6 ActionBar fast-path during CJK typing even with a pending action banner, and rebuilds when action state changes", () => {
    const doc = [
      "---",
      "type: agent-room",
      "participants:",
      "  - Alpha",
      "status: waiting",
      "---",
      "",
      "> [!warning] 已达接力上限（第 4/4 跳）· 待确认是否继续交给 @Alpha",
      "> 待执行请求：请继续",
      "%% ap:action=act_ime_test01 | reason=max_hops | state=pending | target=@Alpha | hop=5 | prompt=go %%",
      "",
      "---",
      "",
      "## @me",
      "",
      "",
      "",
      "- [ ] 发送给 @Alpha",
    ].join("\n");

    const field = createActionBarField({
      getActiveFilePath: () => "Agent Post/Rooms/Dev.md",
      getActiveRun: () => undefined,
      onTriggerSend: () => {},
      onCancelRun: () => {},
      onSwitchTarget: () => {},
    });

    const state0 = EditorState.create({ doc, extensions: [field] });
    const field0 = state0.field(field);
    expect(field0.gateLineFrom).not.toBeNull();
    expect(field0.pendingActionLineTo).not.toBeNull();

    // Simulate iOS CJK Pinyin typing strictly inside `## @me` draft area
    const draftInsertPos = doc.indexOf("## @me\n\n") + "## @me\n\n".length;
    const state1 = state0.update({
      changes: { from: draftInsertPos, to: draftInsertPos, insert: "nihao" },
    }).state;
    const state2 = state1.update({
      changes: { from: draftInsertPos, to: draftInsertPos + 5, insert: "你好" },
    }).state;

    // Fast-path mapped `gateLineFrom` accurately without altering `pendingActionLineTo`
    expect(state2.field(field).pendingActionLineTo).toBe(field0.pendingActionLineTo);
    expect(state2.field(field).gateLineFrom).toBe(field0.gateLineFrom! + 2);

    // When a remote sync transitions `state=pending` -> `state=dismissed`, action bar rebuilds & clears pendingActionLineTo!
    const dismissed = applyPendingActionDecision(
      state2.doc.toString(),
      "act_ime_test01",
      "dismiss"
    );
    expect(dismissed.applied).toBe(true);
    const state3 = state2.update({
      changes: { from: 0, to: state2.doc.length, insert: dismissed.updatedMarkdown },
    }).state;
    expect(state3.field(field).pendingActionLineTo).toBeNull();
  });

  it("Final Review P0 #1: failed human-approved action NEVER auto-retries across repeated file scans (at most 1 attempt)", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomPath = "Agent Post/Rooms/FailOnce.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_b", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({ title: "FailOnce", participants: ["Alpha", "Beta"] }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 请评估发布\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let betaAttempts = 0;

    const codex = makeAdapter("codex", async () => ({
      threadId: "thr_a",
      turnId: "a_1",
      replyText: "请交给 Beta 发布。\n\n@Beta 执行发布",
      durationMs: 5,
      toolsUsed: [],
    }));
    const agy = makeAdapter("agy", async () => {
      betaAttempts++;
      throw new Error("simulated timeout after side effect");
    });

    const settings = () => ({
      ...DEFAULT_SETTINGS,
      autoRelayEnabled: false,
      defaultHostId: "mac-A",
    });

    let persistedQueueRaw: string | null = null;
    const queuePersistence = {
      async load(): Promise<PersistedQueueState | null> {
        return persistedQueueRaw
          ? (JSON.parse(persistedQueueRaw) as PersistedQueueState)
          : null;
      },
      async save(state: PersistedQueueState): Promise<void> {
        persistedQueueRaw = JSON.stringify(state);
      },
    };
    const desktopQueue1 = new QueueStore(queuePersistence);
    await desktopQueue1.init();

    const desktop = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      settings,
      {},
      () => makeDevice("mac-A", "runner"),
      undefined,
      undefined,
      undefined,
      desktopQueue1
    );
    const mobile = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      settings,
      {},
      () => makeDevice("ios-1", "client")
    );

    await desktop.processFile(roomPath);
    const pending = findLatestPendingAction(await vault.read(roomPath));
    expect(pending?.reason).toBe("manual_approval");

    // Mobile approves once -> capture stale `state=approved` snapshot before Desktop executes
    expect((await mobile.resolvePendingAction(roomPath, pending!.actionId, "approve")).applied).toBe(true);
    const staleApprovedSnapshot = await vault.read(roomPath);
    expect(staleApprovedSnapshot).toContain("state=approved");

    // Desktop executes (fails) and scans 3 consecutive times -> Adapter MUST be called ONLY ONCE!
    await desktop.processFile(roomPath);
    await desktop.processFile(roomPath);
    await desktop.processFile(roomPath);

    expect(betaAttempts).toBe(1);
    const doc = await vault.read(roomPath);
    expect(doc).toContain("state=failed");
    expect(findLatestPendingAction(doc)).toBeNull();

    // Simulate delayed iCloud sync overwriting Markdown back to stale `state=approved`!
    await vault.modify(roomPath, staleApprovedSnapshot);
    await desktop.processFile(roomPath);
    expect(betaAttempts).toBe(1);
    expect(await vault.read(roomPath)).toContain("state=failed");

    // Simulate full plugin restart (fresh QueueStore from disk + empty ReceiptStore) + ANOTHER stale iCloud overwrite!
    await vault.modify(roomPath, staleApprovedSnapshot);
    const desktopQueue2 = new QueueStore(queuePersistence);
    await desktopQueue2.init();
    const restartedDesktop = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      settings,
      {},
      () => makeDevice("mac-A", "runner"),
      undefined,
      undefined,
      undefined,
      desktopQueue2
    );
    await restartedDesktop.recoverPersistedQueue();
    await restartedDesktop.processFile(roomPath);

    // Strictly AT MOST ONE execution attempt across stale iCloud回流 AND plugin restart!
    expect(betaAttempts).toBe(1);
    expect(await vault.read(roomPath)).toContain("state=failed");
  });

  it("Final Review P0 #2: recoverReplyCommittedJob writes actionable waiting block whenever recovery hits max_hops or manual_approval", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomPath = "Agent Post/Rooms/RecoverWaiting.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "agy", threadId: "thr_b", hostId: "mac-A" })
    );
    await vault.create(
      roomPath,
      `---\ntype: agent-room\nparticipants:\n  - Alpha\n  - Beta\nstatus: running\nnext_turn_seq: 2\nupdated: 2027-01-02 23:55\n---\n\n# RecoverWaiting\n\n### T001 · @Alpha · 2027-01-02 23:55\n%% ap:turn=a_001 | provider=codex | from=@Alpha %%\n\n写完了。\n\n@Beta 请复审\n\n---\n\n## @me\n\n\n\n- [ ] 发送给 @Alpha @Beta\n`
    );

    const queueStore = new QueueStore();
    await queueStore.upsertJob({
      jobId: "rk_rec_wait",
      hostId: "mac-A",
      sourcePath: roomPath,
      chainId: "c_rec_wait",
      messageId: "m_rec_wait",
      stage: "reply_committed",
      committedReplies: [
        {
          targetHandle: "Alpha",
          contactFilePath: alphaPath,
          replyText: "写完了。\n\n@Beta 请复审",
          assistantMessageId: "m_rec_wait_a",
        },
      ],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      trigger: {
        kind: "draft-gate",
        lineIndex: 5,
        rawLine: "- [x] 发送给 @Alpha @Beta",
        targets: ["Alpha"],
        prompt: "@Alpha 写代码",
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 2,
        receiptKey: "rk_rec_wait",
        chainId: "c_rec_wait",
        messageId: "m_rec_wait",
      },
    });

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const engine = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      {
        codex: makeAdapter("codex", async () => ({ threadId: "thr_a", replyText: "ok", durationMs: 1, toolsUsed: [] })),
        agy: makeAdapter("agy", async () => ({ threadId: "thr_b", replyText: "ok", durationMs: 1, toolsUsed: [] })),
      },
      () => ({
        ...DEFAULT_SETTINGS,
        autoRelayEnabled: true,
        defaultAutoRelayMaxHops: 2, // hop 2 -> 3 exceeds maxHops!
        defaultHostId: "mac-A",
      }),
      {},
      () => makeDevice("mac-A"),
      undefined,
      undefined,
      undefined,
      queueStore
    );

    await engine.recoverPersistedQueue();
    const doc = await vault.read(roomPath);
    expect(splitFrontmatter(doc).data.status).toBe("waiting");
    const pending = findLatestPendingAction(doc);
    expect(pending).not.toBeNull();
    expect(pending?.reason).toBe("max_hops");
    expect(pending?.target).toBe("Beta");
  });

  it("Final Review P1: Mobile confirm_done and explicit_retry both settle the owning Desktop QueueStore original needs_reconcile job", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    await vault.create(
      alphaPath,
      renderNewThreadDocument({ handle: "Alpha", provider: "codex", threadId: "thr_a", hostId: "mac-A" })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({ handle: "Beta", provider: "codex", threadId: "thr_b", hostId: "mac-A" })
    );

    const desktopQueue = new QueueStore();
    await desktopQueue.upsertJob({
      jobId: "rk_mob_confirm",
      hostId: "mac-A",
      sourcePath: alphaPath,
      chainId: "c_mc_1",
      messageId: "m_mc_1",
      stage: "executing",
      invokedTargets: ["Alpha"],
      createdAt: Date.now() - 2000,
      updatedAt: Date.now() - 2000,
      trigger: {
        kind: "draft-gate",
        lineIndex: 5,
        rawLine: "- [x] 发送给 @Alpha",
        targets: ["Alpha"],
        prompt: "任务 1",
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 0,
        receiptKey: "rk_mob_confirm",
        chainId: "c_mc_1",
        messageId: "m_mc_1",
      },
    });
    await desktopQueue.upsertJob({
      jobId: "rk_mob_retry",
      hostId: "mac-A",
      sourcePath: betaPath,
      chainId: "c_mr_2",
      messageId: "m_mr_2",
      stage: "executing",
      invokedTargets: ["Beta"],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      trigger: {
        kind: "draft-gate",
        lineIndex: 5,
        rawLine: "- [x] 发送给 @Beta",
        targets: ["Beta"],
        prompt: "任务 2",
        contextSnippet: "",
        currentHeading: "## @me",
        senderHandle: "@me",
        hop: 0,
        receiptKey: "rk_mob_retry",
        chainId: "c_mr_2",
        messageId: "m_mr_2",
      },
    });

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let betaRetryCalls = 0;
    const codex = makeAdapter("codex", async (req) => {
      if (req.threadId === "thr_b") betaRetryCalls++;
      return {
        threadId: req.threadId ?? "thr_b",
        turnId: "t_beta_retry_ok",
        replyText: "手机触发的重试已完成",
        durationMs: 5,
        toolsUsed: [],
      };
    });

    const desktop = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("mac-A", "runner"),
      undefined,
      undefined,
      undefined,
      desktopQueue
    );
    // Independent Mobile engine with its own empty QueueStore!
    const mobile = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex },
      () => ({ ...DEFAULT_SETTINGS, defaultHostId: "mac-A" }),
      {},
      () => makeDevice("ios-1", "client"),
      undefined,
      undefined,
      undefined,
      new QueueStore()
    );

    await desktop.recoverPersistedQueue();
    expect(desktopQueue.getJob("rk_mob_confirm")?.stage).toBe("needs_reconcile");
    expect(desktopQueue.getJob("rk_mob_retry")?.stage).toBe("needs_reconcile");

    // 1. Mobile confirms Alpha done -> synced to Desktop -> Desktop `processFile` settles `rk_mob_confirm` to `done`!
    const pAlpha = findLatestPendingAction(await vault.read(alphaPath));
    expect((await mobile.resolvePendingAction(alphaPath, pAlpha!.actionId, "confirm_done")).applied).toBe(true);
    expect(splitFrontmatter(await vault.read(alphaPath)).data.status).toBe("idle");
    await desktop.processFile(alphaPath);
    expect(desktopQueue.getJob("rk_mob_confirm")?.stage).toBe("done");

    // 2. Mobile triggers explicit_retry for Beta -> synced to Desktop -> Desktop runs once & settles `rk_mob_retry` to `done` with linkage!
    const pBeta = findLatestPendingAction(await vault.read(betaPath));
    expect((await mobile.resolvePendingAction(betaPath, pBeta!.actionId, "explicit_retry")).applied).toBe(true);
    expect(betaRetryCalls).toBe(0);
    await desktop.processFile(betaPath);
    expect(betaRetryCalls).toBe(1);
    const settledRetryOrig = desktopQueue.getJob("rk_mob_retry");
    expect(settledRetryOrig?.stage).toBe("done");
    expect(settledRetryOrig?.supersededByJobId).toBeTruthy();
  });
});

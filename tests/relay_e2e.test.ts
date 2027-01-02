import { describe, it, expect } from "vitest";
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
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { RelayEngine } from "../src/engine/relay";
import { ExternalSyncEngine } from "../src/engine/sync";
import {
  renderNewRoomDocument,
  renderNewThreadDocument,
} from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";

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
    if (this.files.has(clean)) return clean;
    for (const key of this.files.keys()) {
      const base = key.split("/").pop();
      if (base === clean) return key;
    }
    return null;
  }
  getActiveFilePath(): string | null {
    return this.activeFile;
  }
}

class MockAdapter implements AgentAdapter {
  calls: SendTurnRequest[] = [];
  externalThreads: ExternalThreadSummary[] = [];
  externalTurns = new Map<string, ExternalTurn[]>();

  constructor(
    public readonly id: ProviderId,
    private responder: (req: SendTurnRequest) => Partial<SendTurnResult> | string
  ) {}

  async detectRuntime(): Promise<RuntimeStatus> {
    return { provider: this.id, available: true, version: "mock-1.0" };
  }
  async listExternalThreads(): Promise<ExternalThreadSummary[]> {
    return this.externalThreads;
  }
  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string
  ): Promise<ExternalTurn[]> {
    const list = this.externalTurns.get(summary.externalId) ?? [];
    if (!afterTurnId) return list;
    const idx = list.findIndex((t) => t.id === afterTurnId);
    return idx === -1 ? list : list.slice(idx + 1);
  }
  async sendTurn(req: SendTurnRequest): Promise<SendTurnResult> {
    this.calls.push(req);
    const out = this.responder(req);
    if (typeof out === "string") {
      return {
        threadId: req.threadId || `${this.id}_thr_${this.calls.length}`,
        replyText: out,
        turnId: `${this.id}_turn_${this.calls.length}`,
        durationMs: 1200,
        toolsUsed: [],
      };
    }
    return {
      threadId: out.threadId ?? req.threadId ?? `${this.id}_thr_${this.calls.length}`,
      replyText: out.replyText ?? "OK",
      turnId: out.turnId ?? `${this.id}_turn_${this.calls.length}`,
      durationMs: out.durationMs ?? 1000,
      toolsUsed: out.toolsUsed ?? [],
      forkedFrom: out.forkedFrom,
    };
  }
}

describe("End-to-End Relay & Cross-Agent Workflows", () => {
  it("runs Thread draft confirmation, hydrates [[wikilinks]], and stays idempotent on re-scan", async () => {
    const vault = new MemoryVault();
    await vault.create("方法论/因果.md", "# 因果\n\n## LATE\n局部平均处理效应核心定义。");

    const threadPath = "Agent Post/Threads/认知导师.md";
    const threadDoc = renderNewThreadDocument({
      handle: "认知导师",
      provider: "codex",
      threadId: "codex_001",
      description: "每日认知拓展",
    })
      .replace("## @me\n\n\n", "## @me\n\n结合 [[方法论/因果#LATE]] 给我举个业务例子。\n\n")
      .replace("- [ ] 发送给 @认知导师", "- [x] 发送给 @认知导师");

    await vault.create(threadPath, threadDoc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const receipts = new ReceiptStore();
    const codex = new MockAdapter("codex", () => "LATE 在灰度实验里的含义是……");
    const agy = new MockAdapter("agy", () => "AGY reply");
    const relay = new RelayEngine(
      vault,
      contacts,
      receipts,
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    const count = await relay.processFile(threadPath);
    expect(count).toBe(1);
    expect(codex.calls).toHaveLength(1);
    expect(codex.calls[0].threadId).toBe("codex_001");
    expect(codex.calls[0].prompt).toContain("局部平均处理效应核心定义");

    const updated = await vault.read(threadPath);
    expect(updated).toContain("LATE 在灰度实验里的含义是……");
    expect(updated).toContain("- [ ] 发送给 @认知导师");
    // Not active file -> marked unread & pushed to Inbox
    expect(splitFrontmatter(updated).data.status).toBe("unread");
    expect(await vault.read(DEFAULT_SETTINGS.inboxPath)).toContain("@认知导师 已回复");

    // Re-scanning immediately does not duplicate calls
    expect(await relay.processFile(threadPath)).toBe(0);
    expect(codex.calls).toHaveLength(1);
  });

  it("handles in-note @handle mention -> appends to Agent's canonical Thread .md + embeds back into article", async () => {
    const vault = new MemoryVault();
    const mentorPath = "Agent Post/Threads/认知导师.md";
    await vault.create(
      mentorPath,
      renderNewThreadDocument({
        handle: "认知导师",
        provider: "codex",
        threadId: "codex_mentor_1",
      })
    );

    const articlePath = "每日认知拓展/008 LATE.md";
    await vault.create(
      articlePath,
      `# 第 008 期 LATE\n\n当放量比例从 10% 提到 30%，增量用户构成会变。\n\n- [x] @认知导师 帮我算个简化数字例子\n`
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex = new MockAdapter("codex", () => "假设新增 20% 用户的转化率是 5%……");
    const agy = new MockAdapter("agy", () => "");
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    expect(await relay.processFile(articlePath)).toBe(1);

    // 1. Canonical mentor thread received full Q&A turn
    const mentorAfter = await vault.read(mentorPath);
    expect(mentorAfter).toContain("帮我算个简化数字例子");
    expect(mentorAfter).toContain("假设新增 20% 用户的转化率是 5%……");
    expect(mentorAfter).toContain("来源：[[每日认知拓展/008 LATE]]");

    // 2. Source article got a clean native section transclusion embed!
    const articleAfter = await vault.read(articlePath);
    expect(articleAfter).toMatch(/!\[\[Agent Post\/Threads\/认知导师#T001 · @认知导师 · /);
    expect(articleAfter).toContain("ap:done=");
  });

  it("supports Human-Gated Cross-Agent Relay (Antigravity @架构师 -> - [ ] @审查官 -> Human ticks -> Codex replies & embeds back)", async () => {
    const vault = new MemoryVault();
    const archPath = "Agent Post/Threads/架构师.md";
    const revPath = "Agent Post/Threads/审查官.md";

    await vault.create(
      archPath,
      renderNewThreadDocument({
        handle: "架构师",
        provider: "agy",
        threadId: "agy_arch_1",
      })
        .replace("## @me\n\n\n", "## @me\n\n设计幂等锁，并向 @审查官 提审。\n\n")
        .replace("- [ ] 发送给 @架构师", "- [x] 发送给 @架构师")
    );
    await vault.create(
      revPath,
      renderNewThreadDocument({
        handle: "审查官",
        provider: "codex",
        threadId: "codex_rev_1",
      })
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const agy = new MockAdapter(
      "agy",
      () =>
        "三层幂等设计完毕。\n\n- [ ] @审查官 请审查三层幂等设计在 iCloud 离线冲突下的风险。"
    );
    const codex = new MockAdapter(
      "codex",
      () => "发现 1 个高风险边界：离线双端同时勾选同一复选框时需按内容哈希去重。"
    );
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: false })
    );
    await relay.processFile(archPath);
    expect(agy.calls).toHaveLength(1);
    expect(codex.calls).toHaveLength(0);
    const archAfterStep1 = await vault.read(archPath);
    expect(splitFrontmatter(archAfterStep1).data.status).toBe("waiting");
    expect(archAfterStep1).toContain("- [ ] @审查官 请审查三层幂等设计");

    // Step 2: Human reviews and ticks `- [x] @审查官 ...` -> Codex runs, archives in 审查官.md, embeds back into 架构师.md!
    await vault.modify(
      archPath,
      archAfterStep1.replace("- [ ] @审查官", "- [x] @审查官")
    );
    await relay.processFile(archPath);
    expect(codex.calls).toHaveLength(1);
    expect(codex.calls[0].prompt).toContain("Sender: @架构师");

    const revDoc = await vault.read(revPath);
    expect(revDoc).toContain("发现 1 个高风险边界");

    const archAfterStep2 = await vault.read(archPath);
    expect(archAfterStep2).toMatch(/!\[\[Agent Post\/Threads\/审查官#T001 · @审查官 · /);
    expect(archAfterStep2).toContain("- [ ] 将以上回复回传给 @架构师");
  });

  it("enforces max_hops cutoff in auto-bounded multi-agent Room to prevent infinite ping-pong", async () => {
    const vault = new MemoryVault();
    await vault.create(
      "Agent Post/Threads/甲.md",
      renderNewThreadDocument({ handle: "甲", provider: "agy", threadId: "a1" })
    );
    await vault.create(
      "Agent Post/Threads/乙.md",
      renderNewThreadDocument({ handle: "乙", provider: "codex", threadId: "b1" })
    );

    const roomPath = "Agent Post/Rooms/对抗评审.md";
    const roomDoc = renderNewRoomDocument({
      title: "对抗评审",
      participants: ["甲", "乙"],
    })
      .replace("## @me\n\n\n", "## @me\n\n开始讨论！\n\n")
      .replace("- [ ] 发送给 @甲 @乙", "- [x] 发送给 @甲");

    await vault.create(roomPath, roomDoc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const agy = new MockAdapter("agy", () => "甲观点。\n\n- [ ] @乙 请反驳甲。");
    const codex = new MockAdapter("codex", () => "乙反驳。\n\n- [ ] @甲 请继续回应乙。");

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 2 })
    );

    await relay.processFile(roomPath);

    // Hop 0: @甲 -> Hop 1: @乙 -> Hop 2: @甲 -> Hop 3 exceeds maxHops(2) so MUST stop!
    expect(agy.calls.length).toBe(2);
    expect(codex.calls.length).toBe(1);
    const finalRoom = await vault.read(roomPath);
    expect(splitFrontmatter(finalRoom).data.status).toBe("waiting");
  });

  it("syncs external thread turns without losing user draft and clears unread on Inbox checkoff", async () => {
    const vault = new MemoryVault();
    const threadPath = "Agent Post/Threads/认知导师.md";
    const doc = renderNewThreadDocument({
      handle: "认知导师",
      provider: "codex",
      threadId: "ext_999",
      lastSyncedTurn: "t1",
    }).replace("## @me\n\n\n", "## @me\n\n我先记半句草稿\n\n");
    await vault.create(threadPath, doc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex = new MockAdapter("codex", () => "");
    codex.externalThreads = [
      {
        provider: "codex",
        externalId: "ext_999",
        title: "每日认知拓展",
        preview: "",
        updatedAt: Date.now(),
      },
    ];
    codex.externalTurns.set("ext_999", [
      { id: "t1", role: "assistant", text: "旧消息" },
      { id: "t2", role: "assistant", text: "今早 8:30 的新文章！" },
    ]);

    const agy = new MockAdapter("agy", () => "");
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );
    const sync = new ExternalSyncEngine(
      vault,
      contacts,
      { codex, agy },
      relay,
      () => DEFAULT_SETTINGS
    );

    const synced = await sync.syncBoundThreads();
    expect(synced).toBe(1);

    const updated = await vault.read(threadPath);
    expect(updated).toContain("今早 8:30 的新文章！");
    expect(updated).toContain("我先记半句草稿");
    expect(splitFrontmatter(updated).data.status).toBe("unread");

    // User ticks the notification in Agent Inbox.md -> status clears back to idle!
    const inbox = await vault.read(DEFAULT_SETTINGS.inboxPath);
    await vault.modify(
      DEFAULT_SETTINGS.inboxPath,
      inbox.replace("- [ ] ", "- [x] ")
    );
    const cleared = await sync.syncReadReceiptsFromInbox();
    expect(cleared).toBe(1);
    expect(splitFrontmatter(await vault.read(threadPath)).data.status).toBe("idle");

    // Regression: when a NEW unread reply arrives above an older checked `- [x]` line
    // syncReadReceiptsFromInbox() MUST NOT clear the new `unread` status back to `idle`!
    await vault.process(threadPath, (doc) =>
      doc.replace("status: idle", "status: unread")
    );
    const oldInbox = await vault.read(DEFAULT_SETTINGS.inboxPath);
    await vault.modify(
      DEFAULT_SETTINGS.inboxPath,
      oldInbox.replace(
        "## 通知\n",
        "## 通知\n- [ ] 2027-01-01 16:27 · [[Agent Post/Threads/认知导师#T005|@认知导师 已回复]] ^msg-new1\n"
      )
    );
    const clearedAgain = await sync.syncReadReceiptsFromInbox();
    expect(clearedAgain).toBe(0);
    expect(splitFrontmatter(await vault.read(threadPath)).data.status).toBe("unread");
  });

  it("handles relay-back checkbox by hydrating the embedded peer reply back to the original agent", async () => {
    const vault = new MemoryVault();
    const archPath = "Agent Post/Threads/架构师.md";
    const revPath = "Agent Post/Threads/审查官.md";

    await vault.create(
      revPath,
      `---
type: agent-thread
handle: 审查官
provider: codex
thread_id: codex_rev_1
next_turn_seq: 2
status: idle
---

### T001 · @审查官 · 2026-12-31 00:10
%% ap:turn=a_001 | provider=codex | from=@审查官 %%

建议在 receipts.json 里按 (filePath, turnHash) 做双键去重。

---

## @me


- [ ] 发送给 @审查官
`
    );

    await vault.create(
      archPath,
      `---
type: agent-thread
handle: 架构师
provider: agy
thread_id: agy_arch_1
next_turn_seq: 2
status: idle
---

### T001 · @架构师 · 2026-12-31 00:08
%% ap:turn=a_001 | provider=agy | from=@架构师 %%

初版幂等设计如下。

- [x] @审查官 请审查 %% ap:done=prev123 %%

![[Agent Post/Threads/审查官#T001 · @审查官 · 2026-12-31 00:10]]
- [x] 将以上回复回传给 @架构师

---

## @me


- [ ] 发送给 @架构师
`
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex = new MockAdapter("codex", () => "");
    const agy = new MockAdapter("agy", () => "已采纳双键去重建议，更新方案如下。");
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    expect(await relay.processFile(archPath)).toBe(1);
    expect(agy.calls).toHaveLength(1);
    expect(agy.calls[0].prompt).toContain("按 (filePath, turnHash) 做双键去重");
    const archAfter = await vault.read(archPath);
    expect(archAfter).toContain("已采纳双键去重建议，更新方案如下。");
  });

  it("forks Antigravity desktop-app imported threads cleanly to CLI on first reply", async () => {
    const vault = new MemoryVault();
    const agyPath = "Agent Post/Threads/桌面导师.md";
    const doc = renderNewThreadDocument({
      handle: "桌面导师",
      provider: "agy",
      threadId: "desktop_app_orig_777",
      origin: "external",
      appSource: "desktop-app",
      initialHistory: [
        { id: "agy_step_0", role: "user", text: "之前在桌面端聊过 Project Atlas V5" },
        { id: "agy_step_1", role: "assistant", text: "记住了 Project Atlas V5 架构细节。" },
      ],
    })
      .replace("## @me\n\n\n", "## @me\n\n继续在 Obsidian 里追问 V5！\n\n")
      .replace("- [ ] 发送给 @桌面导师", "- [x] 发送给 @桌面导师");
    await vault.create(agyPath, doc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex = new MockAdapter("codex", () => "");
    const agy = new MockAdapter("agy", () => ({
      threadId: "cli_forked_888",
      replyText: "已承接 V5 上下文继续分析。",
    }));
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    expect(await relay.processFile(agyPath)).toBe(1);
    // Must start a fresh CLI conversation with forkSeedContext rather than passing desktop-app ID
    expect(agy.calls[0].threadId).toBeUndefined();
    expect(agy.calls[0].prompt).toContain("记住了 Project Atlas V5 架构细节");

    const fm = splitFrontmatter(await vault.read(agyPath)).data;
    expect(fm.thread_id).toBe("cli_forked_888");
    expect(fm.app_source).toBe("cli");
    expect(fm.forked_from).toBe("desktop_app_orig_777");
  });

  it("handles destination redirect (-> [[Note#Heading]]), global pause, and error isolation cleanly", async () => {
    const vault = new MemoryVault();
    await vault.create(
      "Agent Post/Threads/审查官.md",
      renderNewThreadDocument({ handle: "审查官", provider: "codex", threadId: "c1" })
    );
    await vault.create("方法论/清单.md", "# 清单\n\n## 待验证\n\n- 旧条目\n\n## 已完成\n");
    await vault.create(
      "阅读笔记.md",
      "一段论点。\n\n- [x] @审查官 总结成三条要点 -> [[方法论/清单#待验证]]\n"
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    let paused = true;
    const codex = new MockAdapter("codex", () => "1. 要点一\n2. 要点二\n3. 要点三");
    const agy = new MockAdapter("agy", () => {
      throw new Error("simulated network timeout");
    });

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => ({ ...DEFAULT_SETTINGS, paused })
    );

    // Paused -> processes nothing
    expect(await relay.processFile("阅读笔记.md")).toBe(0);
    expect(codex.calls).toHaveLength(0);

    // Unpause -> dispatches and embeds into target heading section
    paused = false;
    expect(await relay.processFile("阅读笔记.md")).toBe(1);
    const checklist = await vault.read("方法论/清单.md");
    const embedIdx = checklist.indexOf("![[Agent Post/Threads/审查官#T001");
    const doneIdx = checklist.indexOf("## 已完成");
    expect(embedIdx).toBeGreaterThan(0);
    expect(embedIdx).toBeLessThan(doneIdx);

    // Adapter failure -> records warning callout and marks thread status error without corrupting content
    const brokenPath = "Agent Post/Threads/故障测试.md";
    await vault.create(
      brokenPath,
      renderNewThreadDocument({ handle: "故障测试", provider: "agy", threadId: "a_err" })
        .replace("## @me\n\n\n", "## @me\n\n触发报错测试\n\n")
        .replace("- [ ] 发送给 @故障测试", "- [x] 发送给 @故障测试")
    );
    contacts.upsertFromDocument(brokenPath, await vault.read(brokenPath));
    expect(await relay.processFile(brokenPath)).toBe(0);
    const brokenAfter = await vault.read(brokenPath);
    expect(splitFrontmatter(brokenAfter).data.status).toBe("error");
    expect(brokenAfter).toContain("simulated network timeout");
  });

  it("extracts Obsidian ![[image.png]] and Markdown ![](img.jpg) attachments and forwards them to adapters", async () => {
    const vault = new MemoryVault();
    await vault.create("Pasted image 20261231105022.png", "binary-png");
    await vault.create("assets/diagram.jpg", "binary-jpg");

    const threadPath = "Agent Post/Threads/视觉助手.md";
    const doc = renderNewThreadDocument({
      handle: "视觉助手",
      provider: "agy",
      threadId: "agy_vis_1",
    })
      .replace(
        "## @me\n\n\n",
        "## @me\n\n![[Pasted image 20261231105022.png]]\n![架构图](assets/diagram.jpg)\n看看这两张图\n\n"
      )
      .replace("- [ ] 发送给 @视觉助手", "- [x] 发送给 @视觉助手");
    await vault.create(threadPath, doc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const codex = new MockAdapter("codex", () => "");
    const agy = new MockAdapter("agy", () => "两张图我都看到了。");
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );

    expect(await relay.processFile(threadPath)).toBe(1);
    expect(agy.calls).toHaveLength(1);
    expect(agy.calls[0].images).toHaveLength(2);
    expect(agy.calls[0].images?.[0]).toMatchObject({
      filePath: "Pasted image 20261231105022.png",
      absPath: "/mock-vault/Pasted image 20261231105022.png",
      mimeType: "image/png",
    });
    expect(agy.calls[0].images?.[1]).toMatchObject({
      filePath: "assets/diagram.jpg",
      mimeType: "image/jpeg",
    });

    const updated = await vault.read(threadPath);
    expect(updated).toContain("🖼 Pasted image 20261231105022.png");
  });

  it("supports native Markdown `---` + `## @me` mid-turn steering (with pasted images & [[wikilinks]]), preserves chronological order, and blocks external sync mid-run", async () => {
    const vault = new MemoryVault();
    await vault.create("约束.md", "# 约束\n\n保持改动小于 50 行。");
    await vault.create("steer-shot.png", "binary-png");

    const threadPath = "Agent Post/Threads/架构师.md";
    const doc = renderNewThreadDocument({
      handle: "架构师",
      provider: "codex",
      threadId: "codex_steer_1",
    })
      .replace("## @me\n\n\n", "## @me\n\n帮我重构整个模块\n\n")
      .replace("- [ ] 发送给 @架构师", "- [x] 发送给 @架构师");
    await vault.create(threadPath, doc);

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const receivedSteers: Array<{ prompt: string; imageCount: number }> = [];
    let releaseTurn!: () => void;
    const gate = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const codex: AgentAdapter = {
      id: "codex",
      detectRuntime: async () => ({ provider: "codex", available: true }),
      listExternalThreads: async () => [
        {
          provider: "codex",
          externalId: "codex_steer_1",
          title: "架构师",
          preview: "",
          updatedAt: Date.now(),
        },
      ],
      fetchExternalTurns: async () => [
        {
          id: "ext_mid_1",
          role: "user",
          text: "外部半截消息不应在运行中插入",
        },
      ],
      sendTurn: async (req) => {
        req.onSteerReady?.({
          mode: "native",
          steer: async (steerPrompt, images) => {
            receivedSteers.push({
              prompt: steerPrompt,
              imageCount: images?.length ?? 0,
            });
            releaseTurn();
            return { mode: "native", accepted: true };
          },
        });
        await gate;
        return {
          threadId: "codex_steer_1",
          replyText: "已按截图与中途纠偏把改动控制在 50 行以内。",
          turnId: "turn_steered_1",
          durationMs: 1500,
          toolsUsed: [],
        };
      },
    };
    const agy = new MockAdapter("agy", () => "");
    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { codex, agy },
      () => DEFAULT_SETTINGS
    );
    const syncEngine = new ExternalSyncEngine(
      vault,
      contacts,
      { codex, agy },
      relay,
      () => DEFAULT_SETTINGS
    );

    // 1. Start Turn 1: user turn is committed immediately & fresh `---` + `## @me` opens right below
    const runPromise = relay.processFile(threadPath);
    await new Promise((r) => setTimeout(r, 25));

    const midDoc = await vault.read(threadPath);
    expect(midDoc).toContain("### T001 · @me · ");
    expect(midDoc).toContain("帮我重构整个模块");
    expect(midDoc).toContain("---\n\n## @me\n\n\n\n- [ ] 发送给 @架构师");
    expect(splitFrontmatter(midDoc).data.status).toBe("running");

    // 2. External sync must NOT inject partial turns while this file is actively running
    expect(await syncEngine.syncBoundThreads()).toBe(0);

    // 3. User composes a mid-turn Steer (with pasted screenshot + [[wikilink]]) in the fresh `## @me` and checks `[x]`
    const steeredDraft = midDoc
      .replace(
        "## @me\n\n\n",
        "## @me\n\n![[steer-shot.png]]\n先别大改，参考 [[约束]] 最小改动\n\n"
      )
      .replace("- [ ] 发送给 @架构师", "- [x] 发送给 @架构师");
    await vault.modify(threadPath, steeredDraft);

    expect(await relay.processFile(threadPath)).toBe(1);
    expect(receivedSteers).toHaveLength(1);
    expect(receivedSteers[0].prompt).toContain("保持改动小于 50 行");
    expect(receivedSteers[0].imageCount).toBe(1);

    // 4. Wait for Turn 1 reply to finish and verify strict chronological order:
    //    T001 @me -> T001 @me · 原生纠偏 -> T001 @架构师 -> fresh `---` + `## @me`
    expect(await runPromise).toBe(1);
    const finalDoc = await vault.read(threadPath);
    expect(finalDoc).not.toContain("外部半截消息不应在运行中插入");

    const idxUser = finalDoc.indexOf("帮我重构整个模块");
    const idxSteer = finalDoc.indexOf("先别大改，参考 [[约束]] 最小改动");
    const idxReply = finalDoc.indexOf("已按截图与中途纠偏把改动控制在 50 行以内。");
    const idxFreshDraft = finalDoc.lastIndexOf("## @me");

    expect(idxUser).toBeGreaterThan(-1);
    expect(idxSteer).toBeGreaterThan(idxUser);
    expect(idxReply).toBeGreaterThan(idxSteer);
    expect(idxFreshDraft).toBeGreaterThan(idxReply);
    expect(finalDoc).toContain("- [ ] 发送给 @架构师");
  });
});

describe("0.8.1 bounded collaboration", () => {
  async function fixture() {
    const vault = new MemoryVault();
    for (const handle of ["Alpha", "Beta", "Outside"]) {
      await vault.create(handle + ".md", renderNewThreadDocument({
        handle, provider: "codex", threadId: handle,
      }));
    }
    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    return { vault, contacts };
  }

  it("returns a complete answer once, without traces, self-embeds or manual approval", async () => {
    const { vault, contacts } = await fixture();
    const body = "A".repeat(19000) + "\n## Findings\nFINAL-42";
    const adapter = new MockAdapter("codex", (req) => {
      if (req.threadId === "Beta") return "> [!note]- 执行轨迹\n> - secret-tool\n\n" + body;
      return req.prompt.includes("FINAL-42") ? "resolved!" : "- [ ] @Beta please review";
    });
    const relay = new RelayEngine(vault, contacts, new ReceiptStore(), { codex: adapter }, () => DEFAULT_SETTINGS);
    await vault.process("Alpha.md", (s) => s.replace("- [ ] 发送给", "go\n- [x] 发送给"));
    await relay.processFile("Alpha.md");
    expect(adapter.calls.map(r => r.threadId)).toEqual(["Alpha", "Beta", "Alpha"]);
    expect(adapter.calls[2].prompt).toContain(body);
    expect(adapter.calls[2].prompt).not.toContain("secret-tool");
    const result = await vault.read("Alpha.md");
    expect(result).toContain("resolved!");
    expect(result).not.toContain("回传给");
    expect(result).not.toContain("![[Alpha#");
    expect(result).not.toContain("ap:running=");
    expect(await relay.processFile("Alpha.md")).toBe(0);
  });

  it("starts both Room members before either finishes, preserves the draft, and limits handoff to peers", async () => {
    const { vault, contacts } = await fixture();
    const room = renderNewRoomDocument({ title: "Dev", participants: ["Alpha", "Beta"] });
    await vault.create("Dev.md", room.replace("- [ ] 发送给", "start\n- [x] 发送给"));
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const adapter = new MockAdapter("codex", () => "");
    adapter.sendTurn = async (req) => {
      const n = calls.push(req.threadId!);
      if (n <= 2) await gate;
      const replyText = n === 1
        ? "Alpha work\n@Beta，review my work\n@Outside ignore\n> @Beta quote\n```\n@Beta example\n```"
        : n === 2 ? "Beta work" : n === 3 ? "Beta verdict" : "Alpha final";
      return { threadId: req.threadId!, replyText, durationMs: 100, toolsUsed: [] };
    };
    const relay = new RelayEngine(vault, contacts, new ReceiptStore(), { codex: adapter }, () => DEFAULT_SETTINGS);
    const pending = relay.processFile("Dev.md");
    await new Promise(r => setTimeout(r, 10));
    expect(relay.getActiveRuns()).toHaveLength(2);
    await vault.process("Dev.md", (s) => s.replace("## @me\n", "## @me\nmy next draft\n"));
    release();
    await pending;
    expect(calls).toEqual(["Alpha", "Beta", "Beta", "Alpha"]);
    const doc = await vault.read("Dev.md");
    for (const text of ["Alpha work", "Beta work", "Beta verdict", "Alpha final", "my next draft"]) {
      expect(doc).toContain(text);
    }
    expect(await relay.processFile("Dev.md")).toBe(0);
  });

  it("keeps the end of a referenced agent turn, excludes the next turn and respects ordinary note budgets", async () => {
    const { hydrateWikilinks } = await import("../src/engine/contextHydrator");
    const { vault } = await fixture();
    await vault.create("notes.md", "ordinary text");
    await vault.create("agent.md", [
      "---", "type: agent-thread", "---", "### T123 · @A", "%% ap:turn=123 %%", "",
      "> [!note]- Execution trace", "> - secret-tool", "", "Conclusion", "## Details",
      "x".repeat(20000), "last sentence", "### T124 · @B", "other turn",
    ].join("\n"));
    const refs = await hydrateWikilinks(vault, "[[notes]] ![[agent#T123 · @A]]", "user.md", 5, 10);
    expect(refs[0].truncated).toBe(true);
    expect(refs[1].content).toMatch(/^Conclusion[\s\S]*last sentence$/);
    expect(refs[1].truncated).toBe(false);
  });
});

import { describe, it, expect } from "vitest";
import {
  splitFrontmatter,
  updateFrontmatter,
} from "../src/protocol/frontmatter";
import {
  extractHeadingSection,
  extractPendingRelayRequests,
  extractWikilinks,
  findDraftZone,
  scanTriggers,
  validateHandle,
} from "../src/protocol/markdown";
import {
  appendExternalTurns,
  appendToDraftZone,
  appendTurnPair,
  embedIntoDestination,
  extractCheckedInboxTargets,
  findNearestTurnHeading,
  formatQuotedSelectionSnippet,
  prependInboxNotice,
  renderInitialInbox,
  renderNewThreadDocument,
  syncRoomRenamedHandle,
  syncStaleDraftGateHandle,
  updateRoomParticipants,
} from "../src/protocol/formatter";
import { renderAgentHubBase } from "../src/protocol/bases";
import { buildAgentEnvelope } from "../src/protocol/envelope";

describe("Frontmatter parser & updater", () => {
  it("preserves user custom properties while updating status & thread_id", () => {
    const doc = `---
type: agent-thread
handle: 认知导师
aliases: [zpd, 老师]
provider: codex
thread_id: ""
custom_note: "keep: this # value"
status: idle
---

正文内容`;

    const updated = updateFrontmatter(doc, {
      thread_id: "01a2a090-1234",
      status: "unread",
      next_turn_seq: 2,
    });

    const parsed = splitFrontmatter(updated);
    expect(parsed.data.handle).toBe("认知导师");
    expect(parsed.data.aliases).toEqual(["zpd", "老师"]);
    expect(parsed.data.custom_note).toBe("keep: this # value");
    expect(parsed.data.thread_id).toBe("01a2a090-1234");
    expect(parsed.data.status).toBe("unread");
    expect(parsed.data.next_turn_seq).toBe(2);
    expect(parsed.body.trim()).toBe("正文内容");
  });
});

describe("Checkbox gate & inline mention parser", () => {
  const known = new Set(["认知导师", "架构师", "审查官", "codex", "agy"]);

  it("NEVER triggers when bottom checkbox is unchecked (draft safety)", () => {
    const doc = renderNewThreadDocument({
      handle: "认知导师",
      provider: "codex",
      threadId: "thr_1",
    }).replace("## @me\n\n\n", "## @me\n\n我还没写完这段草稿，千万别发出去！\n\n");

    const draft = findDraftZone(doc);
    expect(draft).not.toBeNull();
    expect(draft!.checked).toBe(false);
    expect(draft!.draftText).toContain("千万别发出去");

    const triggers = scanTriggers(doc, {
      filePath: "Agent Post/Threads/认知导师.md",
      autoTriggerHiddenComments: true,
      knownHandles: known,
    });
    expect(triggers).toHaveLength(0);
  });

  it("triggers cleanly once bottom checkbox is checked, including multi-target & destination", () => {
    const doc = `---
type: agent-thread
handle: 架构师
provider: agy
---

---

## @me

结合 [[方法论/因果推断]] 请两位一起评审这个方案。

- [x] 发送给 @架构师 @审查官 -> [[方法论/架构结论#评审]]
`;
    const triggers = scanTriggers(doc, {
      filePath: "Agent Post/Threads/架构师.md",
      autoTriggerHiddenComments: true,
      knownHandles: known,
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0].kind).toBe("draft-gate");
    expect(triggers[0].targets).toEqual(["架构师", "审查官"]);
    expect(triggers[0].destination).toBe("方法论/架构结论#评审");
    expect(triggers[0].prompt).toContain("结合 [[方法论/因果推断]]");
  });

  it("scopes draft-gate receiptKey to the current turn slot so repeating '我试试' / 'OK' in later turns never collides", () => {
    const turn2 = `---
type: agent-thread
handle: AgentPostCoder
provider: agy
next_turn_seq: 2
---

### T001 · @AgentPostCoder · 2027-01-01 10:00
%% ap:turn=agy_1 | provider=agy | from=@AgentPostCoder %%

Done.

---

## @me

我试试

- [x] 发送给 @AgentPostCoder
`;
    const turn63 = `---
type: agent-thread
handle: AgentPostCoder
provider: agy
next_turn_seq: 63
---

### T062 · @AgentPostCoder · 2027-01-01 21:34
%% ap:turn=agy_62 | provider=agy | from=@AgentPostCoder %%

Done again.

---

## @me

我试试

- [x] 发送给 @AgentPostCoder
`;
    const opts = {
      filePath: "Agent Post/Threads/AgentPostCoder.md",
      autoTriggerHiddenComments: true,
      knownHandles: new Set(["agentpostcoder"]),
    };
    const [r2a] = scanTriggers(turn2, opts);
    const [r2b] = scanTriggers(turn2, opts);
    const [r63] = scanTriggers(turn63, opts);

    // Same turn scanned twice -> identical key (idempotent!)
    expect(r2a.receiptKey).toBe(r2b.receiptKey);
    // Same text ("我试试") in a later turn -> distinct key (never silently dropped!)
    expect(r63.receiptKey).not.toBe(r2a.receiptKey);
  });

  it("ignores code fences, blockquotes, and already-processed lines", () => {
    const doc = `---
tags: [study]
---

# 信号检测理论

> - [x] @认知导师 引用里的不要触发

\`\`\`markdown
- [x] @codex 代码块里的不要触发
%% @agy 代码块隐藏批注也不要触发 %%
\`\`\`

- [x] @认知导师 这条已经处理过 %% ap:done=abc123 %%

正文段落：什么是 d-prime？

- [x] @认知导师 用模型评测的例子解释 d-prime
这段话我存疑。 %% @审查官 帮我找一个反例 -> [[反例库#统计]] %%
`;

    const triggers = scanTriggers(doc, {
      filePath: "每日认知拓展/007.md",
      autoTriggerHiddenComments: true,
      knownHandles: known,
    });
    expect(triggers).toHaveLength(2);
    expect(triggers[0].kind).toBe("inline-checkbox");
    expect(triggers[0].targets).toEqual(["认知导师"]);
    expect(triggers[0].contextSnippet).toContain("d-prime");
    expect(triggers[1].kind).toBe("hidden-comment");
    expect(triggers[1].targets).toEqual(["审查官"]);
    expect(triggers[1].destination).toBe("反例库#统计");
  });

  it("detects agent-emitted unchecked cross-agent relay lines", () => {
    const reply = `我完成了并发锁设计。

\`\`\`markdown
- [ ] @审查官 代码示例里的不应算
\`\`\`

- [ ] @审查官 请审查 T011 的 iCloud 幂等边界条件。`;

    const relays = extractPendingRelayRequests(reply, known);
    expect(relays).toHaveLength(1);
    expect(relays[0].targets).toEqual(["审查官"]);
    expect(relays[0].prompt).toContain("iCloud 幂等边界条件");
  });

  it("falls back to thread's current handle when user renames handle and checks stale bottom box", () => {
    const renamedDoc = `---
type: agent-thread
handle: AgentPostCoder
provider: agy
thread_id: 3516e9e9
---

---

## @me

测试改名后的发送

- [x] 发送给 @ObsidianAgent交互插
`;
    const knownAfterRename = new Set(["agentpostcoder", "codex", "agy"]);
    const triggers = scanTriggers(renamedDoc, {
      filePath: "Agent Post/Threads/AgentPostCoder.md",
      autoTriggerHiddenComments: true,
      knownHandles: knownAfterRename,
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0].targets).toEqual(["AgentPostCoder"]);

    // Also auto-syncs unchecked stale draft gate line, while preserving intentional cross-agent switch
    const uncheckedStale = renamedDoc.replace("- [x]", "- [ ]");
    expect(syncStaleDraftGateHandle(uncheckedStale, knownAfterRename)).toContain(
      "- [ ] 发送给 @AgentPostCoder"
    );
    const intentionalCrossAgent = uncheckedStale.replace(
      "@ObsidianAgent交互插",
      "@codex"
    );
    expect(
      syncStaleDraftGateHandle(intentionalCrossAgent, knownAfterRename)
    ).toContain("- [ ] 发送给 @codex");
  });
});

describe("Append-Only formatter preserves history highlights & unfinished drafts", () => {
  it("appends turn pair without modifying user highlights in earlier turns", () => {
    const initial = `---
type: agent-thread
handle: 认知导师
provider: codex
thread_id: thr_001
next_turn_seq: 2
status: idle
---

### T001 · @me · 2026-12-30 08:00
%% ap:turn=u_001 | from=@me %%

什么是碰撞偏差？

### T001 · @认知导师 · 2026-12-30 08:01
%% ap:turn=a_001 | provider=codex | from=@认知导师 %%

这是==我手动高亮的核心结论==，千万不能被覆盖！

---

## @me

继续问第二轮

- [x] 发送给 @认知导师
`;

    const { updatedMarkdown, assistantHeading } = appendTurnPair({
      markdown: initial,
      userPrompt: "继续问第二轮",
      senderHandle: "@me",
      replyHandle: "认知导师",
      provider: "codex",
      replyText: "第二轮回复内容",
      durationMs: 3200,
      hydratedLinks: ["方法论/因果.md"],
      replaceDraftZone: true,
      timestamp: "2026-12-30 09:00",
    });

    expect(updatedMarkdown).toContain("这是==我手动高亮的核心结论==，千万不能被覆盖！");
    expect(assistantHeading).toBe("T002 · @认知导师 · 2026-12-30 09:00");
    expect(updatedMarkdown).toContain("### T002 · @认知导师 · 2026-12-30 09:00");
    expect(updatedMarkdown).toContain("第二轮回复内容");
    expect(updatedMarkdown).toContain("- [ ] 发送给 @认知导师");
    expect(splitFrontmatter(updatedMarkdown).data.next_turn_seq).toBe(3);
  });

  it("inserts external synced turns strictly BEFORE an unfinished bottom user draft", () => {
    const doc = renderNewThreadDocument({
      handle: "认知导师",
      provider: "codex",
      threadId: "thr_001",
    }).replace("## @me\n\n\n", "## @me\n\n这是我写了一半的草稿……\n\n");

    const { updatedMarkdown, appendedCount } = appendExternalTurns(
      doc,
      [
        {
          id: "codex_line_99",
          role: "assistant",
          text: "今日第 009 期文章已发布。",
          timestamp: "2026-12-31 08:30",
        },
      ],
      "认知导师",
      "codex",
      true
    );

    expect(appendedCount).toBe(1);
    const articleIdx = updatedMarkdown.indexOf("今日第 009 期文章已发布。");
    const draftIdx = updatedMarkdown.indexOf("这是我写了一半的草稿……");
    expect(articleIdx).toBeGreaterThan(0);
    expect(draftIdx).toBeGreaterThan(articleIdx);
    expect(splitFrontmatter(updatedMarkdown).data.status).toBe("unread");

    // Re-running with same turn ID is strictly idempotent
    const second = appendExternalTurns(
      updatedMarkdown,
      [
        {
          id: "codex_line_99",
          role: "assistant",
          text: "今日第 009 期文章已发布。",
        },
      ],
      "认知导师",
      "codex",
      true
    );
    expect(second.appendedCount).toBe(0);

    // Repeated external syncs must not accumulate trailing blank lines at EOF
    const third = appendExternalTurns(
      updatedMarkdown,
      [
        {
          id: "codex_line_100",
          role: "assistant",
          text: "今日第 010 期文章已发布。",
          timestamp: "2026-12-31 09:00",
        },
      ],
      "认知导师",
      "codex",
      true
    );
    expect(third.appendedCount).toBe(1);
    expect(third.updatedMarkdown.endsWith("- [ ] 发送给 @认知导师\n")).toBe(true);
    expect(third.updatedMarkdown.endsWith("\n\n")).toBe(false);
  });

  it("extracts wikilinks, heading sections, embeds into destination, and parses inbox read receipts", () => {
    const refs = extractWikilinks(
      "参考 [[方法论/因果推断#LATE|局部效应]] 和 ![[笔记B]]，忽略 `[[代码里的]]`"
    );
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      path: "方法论/因果推断",
      heading: "LATE",
      alias: "局部效应",
      isEmbed: false,
    });

    const note = `# 总览\n\n## 第一节\n内容A\n\n## 第二节\n内容B\n\n### 子节\n子内容\n\n## 第三节\n内容C`;
    const sec = extractHeadingSection(note, "第二节");
    expect(sec).toContain("内容B");
    expect(sec).toContain("子内容");
    expect(sec).not.toContain("内容C");

    const embedded = embedIntoDestination(
      note,
      "![[Agent Post/Threads/认知导师#T001 · @认知导师 · 2026-12-31 00:10]]",
      "第二节"
    );
    expect(embedded.indexOf("![[Agent Post/Threads/认知导师#")).toBeLessThan(
      embedded.indexOf("## 第三节")
    );

    let inbox = renderInitialInbox("Agent Post/Agent Hub.base");
    inbox = prependInboxNotice(inbox, {
      uid: "u1",
      title: "@认知导师 已回复",
      targetPath: "Agent Post/Threads/认知导师.md",
      targetHeading: "T001 · @认知导师 · 2026-12-31 00:10",
    });
    // Idempotent duplicate check
    const inboxDup = prependInboxNotice(inbox, {
      uid: "u1",
      title: "@认知导师 已回复",
      targetPath: "Agent Post/Threads/认知导师.md",
    });
    expect(inboxDup).toBe(inbox);

    const checkedInbox = inbox.replace("- [ ] ", "- [x] ");
    expect(extractCheckedInboxTargets(checkedInbox)).toEqual([
      "Agent Post/Threads/认知导师.md",
    ]);
  });

  it("generates valid Obsidian Bases YAML with properly quoted formulas and filters", () => {
    const base = renderAgentHubBase();
    expect(base).toContain("filters:");
    expect(base).toContain("formulas:");
    expect(base).toContain("views:");
    expect(base).toContain("通讯录 (Contacts)");
    expect(base).toContain("未读与待处理 (Active)");
    expect(base).not.toContain('""');
  });

  it("includes Vault artifact delivery guidance in the agent envelope", () => {
    const env = buildAgentEnvelope({
      userPrompt: "生成一份对比报告和图表",
      senderHandle: "@me",
      targetHandle: "BarginHunter",
      sourcePath: "Agent Post/Threads/BarginHunter.md",
      hydratedNotes: [],
      contactsRoster: [],
      isInlineMention: false,
      artifactsDir: "Agent Post/Artifacts/BarginHunter",
    });
    expect(env).toContain("Agent Post/Artifacts/BarginHunter/");
    expect(env).toContain("[[Agent Post/Artifacts/BarginHunter/filename]]");
    expect(env).toContain("![[Agent Post/Artifacts/BarginHunter/filename]]");
  });

  it("finds nearest turn heading and formats quoted selections into bottom ## @me cleanly", () => {
    const doc = [
      "---",
      "type: agent-thread",
      "handle: GoldMiner",
      "provider: codex",
      "---",
      "",
      "### T012 · @GoldMiner · 2026-12-31 14:00",
      "%% ap:turn=a_012 | provider=codex | from=@GoldMiner %%",
      "",
      "方案一：套利窗口在美盘开盘前 15 分钟最明显。",
      "方案二：滑点控制在 5bps 以内。",
      "",
      "---",
      "",
      "## @me",
      "",
      "",
      "- [ ] 发送给 @GoldMiner",
      "",
    ].join("\n");

    const turn = findNearestTurnHeading(doc, 10);
    expect(turn).toEqual({
      heading: "T012 · @GoldMiner · 2026-12-31 14:00",
      turnCode: "T012",
    });

    const sameDocQuote = formatQuotedSelectionSnippet({
      selection: "方案二：滑点控制在 5bps 以内。",
      sourcePath: "Agent Post/Threads/GoldMiner.md",
      turnHeading: turn,
      sameDocument: true,
    });
    expect(sameDocQuote).toBe("> **引用 T012**：\n> 方案二：滑点控制在 5bps 以内。");

    const crossAgentQuote = formatQuotedSelectionSnippet({
      selection: "方案二：滑点控制在 5bps 以内。",
      sourcePath: "Agent Post/Threads/GoldMiner.md",
      turnHeading: turn,
      sameDocument: false,
    });
    expect(crossAgentQuote).toContain(
      "来自 [[Agent Post/Threads/GoldMiner#T012 · @GoldMiner · 2026-12-31 14:00|GoldMiner · T012]]："
    );

    const updated = appendToDraftZone(doc, sameDocQuote, "@GoldMiner");
    expect(updated).toContain(
      "## @me\n\n> **引用 T012**：\n> 方案二：滑点控制在 5bps 以内。\n\n\n\n- [ ] 发送给 @GoldMiner"
    );
  });

  it("supports @handles with internal spaces in draft gates, inline mentions, relays, and validates illegal chars", () => {
    const knownWithSpaces = new Set(["pa eval", "pa coder", "codex"]);

    const threadDoc = `---
type: agent-thread
handle: PA Eval
provider: agy
---

---

## @me

看看今天的漏斗数据

- [x] 发送给 @PA Eval
`;
    const draft = findDraftZone(threadDoc);
    expect(draft).not.toBeNull();
    expect(draft!.targets).toEqual(["PA Eval"]);
    expect(draft!.checked).toBe(true);

    const threadTriggers = scanTriggers(threadDoc, {
      filePath: "Agent Post/Threads/PA Eval.md",
      autoTriggerHiddenComments: true,
      knownHandles: knownWithSpaces,
    });
    expect(threadTriggers).toHaveLength(1);
    expect(threadTriggers[0].targets).toEqual(["PA Eval"]);

    const roomDoc = `---
type: agent-room
participants: [PA Eval, PA Coder]
relay_allow: [PA Eval, PA Coder]
---

# PA Dev Room

- [x] @PA Eval @PA Coder 一起核对漏斗口径 -> [[结论#PA]]
%% @PA Coder 顺手查下 MR %%

---

## @me

请各自补充意见

- [x] 发送给 @PA Eval @PA Coder
`;
    const roomTriggers = scanTriggers(roomDoc, {
      filePath: "Agent Post/Rooms/PA Dev Room.md",
      autoTriggerHiddenComments: true,
      knownHandles: knownWithSpaces,
    });
    expect(roomTriggers).toHaveLength(3);
    expect(roomTriggers[0].kind).toBe("draft-gate");
    expect(roomTriggers[0].targets).toEqual(["PA Eval", "PA Coder"]);
    expect(roomTriggers[1].kind).toBe("inline-checkbox");
    expect(roomTriggers[1].targets).toEqual(["PA Eval", "PA Coder"]);
    expect(roomTriggers[1].destination).toBe("结论#PA");
    expect(roomTriggers[2].kind).toBe("hidden-comment");
    expect(roomTriggers[2].targets).toEqual(["PA Coder"]);

    const relays = extractPendingRelayRequests(
      "我分析完了：\n- [ ] @PA Coder 请把这条策略合入分支",
      knownWithSpaces
    );
    expect(relays).toHaveLength(1);
    expect(relays[0].targets).toEqual(["PA Coder"]);
    expect(relays[0].prompt).toBe("请把这条策略合入分支");

    expect(validateHandle("PA Eval").ok).toBe(true);
    expect(validateHandle("PA   Eval").normalized).toBe("PA Eval");
    expect(validateHandle("PA#Eval").ok).toBe(false);
    expect(validateHandle("PA/Eval").ok).toBe(false);
    expect(validateHandle("PA@Eval").ok).toBe(false);
  });

  it("cascades renamed handles into Room files and supports updating Room participants", () => {
    const roomDoc = `---
type: agent-room
participants: [PAEval, PACoder]
status: idle
relay_mode: auto-bounded
max_hops: 4
relay_allow: [PAEval, PACoder]
next_turn_seq: 1
updated: "2026-12-31 16:15"
tags: [agent-room]
---

# PA Dev Room

---

## @me


- [ ] 发送给 @PAEval @PACoder
`;

    let updated = syncRoomRenamedHandle(roomDoc, "PAEval", "PA Eval");
    updated = syncRoomRenamedHandle(updated, "PACoder", "PA Coder");
    const parsed = splitFrontmatter(updated);
    expect(parsed.data.participants).toEqual(["PA Eval", "PA Coder"]);
    expect(parsed.data.relay_allow).toEqual(["PA Eval", "PA Coder"]);
    expect(updated).toContain("- [ ] 发送给 @PA Eval @PA Coder");

    const withNewMember = updateRoomParticipants(
      updated,
      ["PA Eval", "PA Coder", "AgentPostCoder"],
      "human-gated",
      "2026-12-31 16:30"
    );
    const parsed2 = splitFrontmatter(withNewMember);
    expect(parsed2.data.participants).toEqual([
      "PA Eval",
      "PA Coder",
      "AgentPostCoder",
    ]);
    expect(parsed2.data.relay_allow).toEqual([
      "PA Eval",
      "PA Coder",
      "AgentPostCoder",
    ]);
    expect(parsed2.data.relay_mode).toBe("human-gated");
    expect(withNewMember).toContain(
      "- [ ] 发送给 @PA Eval @PA Coder @AgentPostCoder"
    );
  });
});

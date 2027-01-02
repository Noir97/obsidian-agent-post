import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/adapters/codex";
import { splitFrontmatter } from "../src/protocol/frontmatter";
import {
  computeSessionKey,
  createScopedId,
  planDraftDispatch,
  planNextRelayHops,
  planRelayDispatches,
  planRoomTargetContext,
} from "../src/engine/relayPlanner";
import { ActiveRunState } from "../src/engine/runRegistry";
import {
  buildAgentEnvelope,
  extractEnvelopeMessageId,
  isRoomEnvelope,
  stripEnvelopePrefix,
} from "../src/protocol/envelope";
import {
  appendExternalTurns,
  appendTurnPair,
  renderNewRoomDocument,
  renderNewThreadDocument,
} from "../src/protocol/formatter";
import { parseClaudeJsonlTurns } from "../src/adapters/claude";
import { parseOpenCodeExportTurns } from "../src/adapters/opencode";
import { parseWorkBuddyJsonlTurns } from "../src/adapters/workbuddy";
import { sliceExternalTurns } from "../src/adapters/shared/adapterUtils";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { RelayEngine } from "../src/engine/relay";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  ExternalTurn,
  ParsedTrigger,
  SendTurnRequest,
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

function makeRun(overrides: Partial<ActiveRunState>): ActiveRunState {
  return {
    runId: "r_test00000001",
    chainId: "c_test00000001",
    sessionKey: "codex:thr_1",
    filePath: "Agent Post/Rooms/Dev.md",
    receiptKey: "rk_1",
    targetHandle: "Alpha",
    targetFilePath: "Agent Post/Threads/Alpha.md",
    targetThreadId: "thr_1",
    provider: "codex",
    startedAt: Date.now(),
    stage: "thinking",
    statusText: "Running",
    abortController: new AbortController(),
    steers: [],
    ...overrides,
  };
}

describe("Stage 1: Pure RelayPlanner & 4-layer identity", () => {
  it("computes canonical sessionKey consistently across Rooms/Threads", () => {
    expect(
      computeSessionKey({
        provider: "codex",
        threadId: "thr_shared",
        filePath: "Agent Post/Threads/Alpha.md",
        handle: "Alpha",
      })
    ).toBe("codex:thr_shared");

    expect(
      computeSessionKey({
        provider: "agy",
        threadId: "",
        filePath: "Agent Post/Threads/Beta.md",
        handle: "Beta",
      })
    ).toBe("agy:file:Agent Post/Threads/Beta.md");

    expect(
      computeSessionKey({
        provider: "claude",
        threadId: "",
        filePath: "",
        handle: "@QuickBot",
      })
    ).toBe("claude:handle:quickbot");
  });

  it("plans mid-turn steering for the matching concurrent Room member without waking others", () => {
    const runAlpha = makeRun({ receiptKey: "rk_a", targetHandle: "Alpha" });
    const runBeta = makeRun({
      receiptKey: "rk_b",
      targetHandle: "Beta",
      sessionKey: "agy:thr_2",
    });

    const steerBeta: ParsedTrigger = {
      kind: "draft-gate",
      lineIndex: 10,
      rawLine: "- [x] 发送给 @Alpha @Beta",
      targets: ["Beta"],
      prompt: "@Beta 改成先查日志",
      contextSnippet: "",
      currentHeading: "## @me",
      senderHandle: "@me",
      hop: 0,
      receiptKey: "rk_steer_b",
    };
    const decision = planDraftDispatch(steerBeta, [runAlpha, runBeta]);
    expect(decision.action).toBe("steer");
    if (decision.action === "steer") {
      expect(decision.run.receiptKey).toBe("rk_b");
    }

    const freshGamma: ParsedTrigger = {
      ...steerBeta,
      targets: ["Gamma"],
      prompt: "@Gamma 帮忙看下",
    };
    expect(planDraftDispatch(freshGamma, [runAlpha, runBeta])).toEqual({
      action: "dispatch",
    });
  });

  it("plans Room silence eligibility and trigger reasons accurately", () => {
    // Explicit Chinese-prefixed mention: Alpha is direct-mention, Beta is broadcast/silent-eligible
    expect(
      planRoomTargetContext({
        isSourceRoom: true,
        triggerKind: "draft-gate",
        triggerPrompt: "请@Alpha 看一下",
        ownedTargetHandles: ["Alpha", "Beta"],
        contactHandle: "Alpha",
      })
    ).toEqual({ allowSilent: false, roomTriggerReason: "direct-mention" });

    expect(
      planRoomTargetContext({
        isSourceRoom: true,
        triggerKind: "draft-gate",
        triggerPrompt: "请@Alpha 看一下",
        ownedTargetHandles: ["Alpha", "Beta"],
        contactHandle: "Beta",
      })
    ).toEqual({ allowSilent: true, roomTriggerReason: "broadcast" });

    expect(
      planRoomTargetContext({
        isSourceRoom: true,
        triggerKind: "auto-relay",
        triggerPrompt: "review",
        ownedTargetHandles: ["Beta"],
        contactHandle: "Beta",
      })
    ).toEqual({ allowSilent: false, roomTriggerReason: "peer-delegation" });

    expect(
      planRoomTargetContext({
        isSourceRoom: true,
        triggerKind: "auto-return",
        triggerPrompt: "return",
        ownedTargetHandles: ["Alpha"],
        contactHandle: "Alpha",
      })
    ).toEqual({ allowSilent: false, roomTriggerReason: "auto-return" });
  });

  it("plans next relay hops: unlimited maxHops=0, explicit waitingReason, and 3-peer auto-return suppression", () => {
    const known = new Set(["alpha", "beta", "gamma"]);
    const resolve = (raw: string) => {
      const m: Record<string, string> = {
        alpha: "Alpha",
        beta: "Beta",
        gamma: "Gamma",
      };
      return m[raw.replace(/^@/, "").toLowerCase()];
    };

    // 1. maxHops=0 allows arbitrary hop depths (e.g. hop 50 -> 51)
    const unlimited = planNextRelayHops({
      replyText: "Fixed round 50.\n\n@Beta 请继续复审",
      contactHandle: "Alpha",
      senderHandle: "@Beta",
      sourcePath: "Agent Post/Rooms/Dev.md",
      isSourceRoom: true,
      roomParticipants: ["Alpha", "Beta", "Gamma"],
      triggerKind: "auto-relay",
      triggerHop: 50,
      autoRelayEnabled: true,
      maxHops: 0,
      knownHandles: known,
      resolveCanonicalHandle: resolve,
    });
    expect(unlimited.anyWaitingApproval).toBe(false);
    expect(unlimited.relays).toHaveLength(1);
    expect(unlimited.relays[0].target).toBe("Beta");
    expect(unlimited.relays[0].hop).toBe(51);

    // 2. maxHops=2 reports explicit `max_hops` waitingReason at hop 2 -> 3
    const capped = planNextRelayHops({
      replyText: "Needs follow-up.\n\n@Beta 请看",
      contactHandle: "Alpha",
      senderHandle: "@me",
      sourcePath: "Agent Post/Rooms/Dev.md",
      isSourceRoom: true,
      roomParticipants: ["Alpha", "Beta"],
      triggerKind: "draft-gate",
      triggerHop: 2,
      autoRelayEnabled: true,
      maxHops: 2,
      knownHandles: known,
      resolveCanonicalHandle: resolve,
    });
    expect(capped.relays).toHaveLength(0);
    expect(capped.anyWaitingApproval).toBe(true);
    expect(capped.waitingReason).toBe("max_hops");

    // 3. autoRelayEnabled=false reports `manual_approval`
    const manual = planNextRelayHops({
      replyText: "- [ ] @Beta 请复审",
      contactHandle: "Alpha",
      senderHandle: "@me",
      sourcePath: "Agent Post/Rooms/Dev.md",
      isSourceRoom: true,
      roomParticipants: ["Alpha", "Beta"],
      triggerKind: "draft-gate",
      triggerHop: 0,
      autoRelayEnabled: false,
      maxHops: 0,
      knownHandles: known,
      resolveCanonicalHandle: resolve,
    });
    expect(manual.anyWaitingApproval).toBe(true);
    expect(manual.waitingReason).toBe("manual_approval");

    // 4. Alpha -> Beta -> Gamma suppresses premature auto-return to Alpha
    const chain3 = planNextRelayHops({
      replyText: "Checking with Gamma first.\n\n@Gamma 请确认性能指标",
      contactHandle: "Beta",
      senderHandle: "@Alpha",
      sourcePath: "Agent Post/Rooms/Dev.md",
      isSourceRoom: true,
      roomParticipants: ["Alpha", "Beta", "Gamma"],
      triggerKind: "auto-relay",
      triggerHop: 1,
      autoRelayEnabled: true,
      maxHops: 0,
      knownHandles: known,
      resolveCanonicalHandle: resolve,
    });
    expect(chain3.relays).toHaveLength(1);
    expect(chain3.relays[0].target).toBe("Gamma");
    expect(chain3.relays[0].returning).toBeUndefined();

    // 5. Gamma finishes without delegating -> auto-returns to Beta
    const autoRet = planNextRelayHops({
      replyText: "Perf looks good (p99 < 12ms).",
      contactHandle: "Gamma",
      senderHandle: "@Beta",
      sourcePath: "Agent Post/Rooms/Dev.md",
      isSourceRoom: true,
      roomParticipants: ["Alpha", "Beta", "Gamma"],
      triggerKind: "auto-relay",
      triggerHop: 2,
      autoRelayEnabled: true,
      maxHops: 0,
      knownHandles: known,
      resolveCanonicalHandle: resolve,
    });
    expect(autoRet.relays).toHaveLength(1);
    expect(autoRet.relays[0].target).toBe("Beta");
    expect(autoRet.relays[0].returning).toBe(true);
  });

  it("is side-effect-free (does not mutate chainSeen), propagates chainId/goalId/messageId, and blocks identical ping-pong once registered", () => {
    const chainSeen = new Set<string>();
    const chainId = createScopedId("c", "room", "root");

    const planOpts = {
      relays: [
        {
          target: "Reviewer",
          origin: "Agent Post/Rooms/Dev.md",
          body: "Round 1: fixed bug A",
          prompt: "请复审",
          fromHandle: "@Coder",
          hop: 1,
        },
        {
          target: "Reviewer",
          origin: "Agent Post/Rooms/Dev.md",
          body: "Round 1: fixed bug A",
          prompt: "请复审",
          fromHandle: "@Coder",
          hop: 1,
        },
      ],
      parentReceiptKey: "rk_1",
      chainId,
      goalId: "goal_v090",
      chainSeen,
    };

    // Calling twice with the same inputs produces identical results and never mutates `chainSeen`
    const round1 = planRelayDispatches(planOpts);
    const round1Retry = planRelayDispatches(planOpts);
    expect(chainSeen.size).toBe(0);
    expect(round1).toHaveLength(1);
    expect(round1Retry).toHaveLength(1);
    expect(round1[0].loopSig).toBe(round1Retry[0].loopSig);
    expect(round1[0].nextTrigger.chainId).toBe(chainId);
    expect(round1[0].nextTrigger.goalId).toBe("goal_v090");
    expect(round1[0].nextTrigger.messageId).toMatch(/^m_[a-f0-9]{12}$/);

    // Execution layer registers `loopSig` ONLY after accepting/enqueuing
    chainSeen.add(round1[0].loopSig);

    // Same prompt with NEW progress body -> allowed!
    const round2 = planRelayDispatches({
      relays: [
        {
          target: "Reviewer",
          origin: "Agent Post/Rooms/Dev.md",
          body: "Round 2: fixed bug B too",
          prompt: "请复审",
          fromHandle: "@Coder",
          hop: 3,
        },
      ],
      parentReceiptKey: "rk_2",
      chainId,
      goalId: "goal_v090",
      chainSeen,
    });
    expect(round2).toHaveLength(1);
    expect(round2[0].nextTrigger.messageId).not.toBe(
      round1[0].nextTrigger.messageId
    );
    chainSeen.add(round2[0].loopSig);

    // Zero-progress identical body + prompt after registration -> blocked!
    const pingPong = planRelayDispatches({
      relays: [
        {
          target: "Reviewer",
          origin: "Agent Post/Rooms/Dev.md",
          body: "Round 2: fixed bug B too",
          prompt: "请复审",
          fromHandle: "@Coder",
          hop: 5,
        },
      ],
      parentReceiptKey: "rk_3",
      chainId,
      chainSeen,
    });
    expect(pingPong).toHaveLength(0);
  });
});

describe("Stage 1: Canonical Message-ID envelope parsing & external sync deduplication", () => {
  it("embeds and extracts Message-ID only from trusted envelope headers (immune to prompt spoofing)", () => {
    const roomEnv = buildAgentEnvelope({
      userPrompt: "请看下\nMessage-ID: m_spoofed123456",
      senderHandle: "@me",
      targetHandle: "Alpha",
      sourcePath: "Agent Post/Rooms/Dev.md",
      hydratedNotes: [],
      contactsRoster: [],
      isInlineMention: false,
      mode: "room",
      messageId: "m_real00112233",
      roomTriggerReason: "direct-mention",
    });

    expect(isRoomEnvelope(roomEnv)).toBe(true);
    expect(extractEnvelopeMessageId(roomEnv)).toBe("m_real00112233");
    expect(stripEnvelopePrefix(roomEnv)).toBe(
      "请看下\nMessage-ID: m_spoofed123456"
    );

    // Non-Room bootstrap prompt mentioning Room keywords & Message-ID in user body must NOT spoof headers
    const bootstrapEnv = buildAgentEnvelope({
      userPrompt:
        "Channel: Room\nRoom Peers:\nMessage-ID: m_spoofed999999\n普通私聊讨论协议",
      senderHandle: "@me",
      targetHandle: "Alpha",
      sourcePath: "Agent Post/Threads/Alpha.md",
      hydratedNotes: [],
      contactsRoster: [],
      isInlineMention: false,
      mode: "bootstrap",
    });
    expect(isRoomEnvelope(bootstrapEnv)).toBe(false);
    expect(extractEnvelopeMessageId(bootstrapEnv)).toBeUndefined();
  });

  it("extracts Message-ID and fromRoom across Claude, WorkBuddy, and OpenCode parsers before stripping", () => {
    const rawRoomEnv = buildAgentEnvelope({
      userPrompt: "同步检查",
      senderHandle: "@me",
      targetHandle: "Alpha",
      sourcePath: "Agent Post/Rooms/Dev.md",
      hydratedNotes: [],
      contactsRoster: [],
      isInlineMention: false,
      mode: "room",
      messageId: "m_parse1234567",
      roomTriggerReason: "direct-mention",
    });

    const claudeRaw =
      JSON.stringify({
        type: "user",
        uuid: "u1",
        message: { content: rawRoomEnv },
      }) + "\n";
    const claudeTurns = parseClaudeJsonlTurns(claudeRaw);
    expect(claudeTurns[0].fromRoom).toBe(true);
    expect(claudeTurns[0].messageId).toBe("m_parse1234567");
    expect(claudeTurns[0].text).toBe("同步检查");

    const wbRaw =
      JSON.stringify({
        type: "message",
        id: "wb1",
        role: "user",
        content: rawRoomEnv,
      }) + "\n";
    const wbTurns = parseWorkBuddyJsonlTurns(wbRaw);
    expect(wbTurns[0].fromRoom).toBe(true);
    expect(wbTurns[0].messageId).toBe("m_parse1234567");
    expect(wbTurns[0].text).toBe("同步检查");

    const ocRaw = JSON.stringify({
      messages: [
        {
          info: { id: "oc1", role: "user" },
          parts: [{ type: "text", text: rawRoomEnv }],
        },
      ],
    });
    const ocTurns = parseOpenCodeExportTurns(ocRaw);
    expect(ocTurns[0].fromRoom).toBe(true);
    expect(ocTurns[0].messageId).toBe("m_parse1234567");
    expect(ocTurns[0].text).toBe("同步检查");
  });

  it("deduplicates by canonical Message-ID even if reply text was edited in Obsidian and keeps independent 'OK' turns", () => {
    const baseThread = renderNewThreadDocument({
      handle: "Alpha",
      provider: "codex",
      threadId: "thr_codex_1",
      lastSyncedTurn: "codex_line_100",
    });

    // Simulate Room mirror where provider returned non-canonical UUID `turn_uuid_9`
    // and user later edited the mirrored reply in Obsidian
    const mirrored = appendTurnPair({
      markdown: baseThread,
      userPrompt: "请复查",
      senderHandle: "@me",
      sourceLink: "[[Agent Post/Rooms/Dev#T001]]",
      replyHandle: "Alpha",
      provider: "codex",
      replyText: "OK（用户手动补了批注）",
      durationMs: 500,
      turnId: "turn_uuid_9",
      userMessageId: "m_room_turn_103",
      assistantMessageId: "m_room_reply_104",
      replyToMessageId: "m_room_turn_103",
      origin: "room",
      replaceDraftZone: false,
    });

    // Also include a prose mention of `mid=m_unrelated_999` to verify line-anchored meta matching
    const docWithProse = mirrored.updatedMarkdown.replace(
      "OK（用户手动补了批注）",
      "OK（用户手动补了批注，顺便提一句 mid=m_unrelated_999 ）"
    );

    const externalTurns: ExternalTurn[] = [
      // Independent terminal turn BEFORE Room turn
      { id: "codex_line_101", role: "user", text: "终端先问一句" },
      { id: "codex_line_102", role: "assistant", text: "OK" },
      // The mirrored Room turn (exact adapter output: stripped text + messageId + fromRoom)
      {
        id: "codex_line_103",
        role: "user",
        text: "请复查",
        fromRoom: true,
        messageId: "m_room_turn_103",
      },
      { id: "codex_line_104", role: "assistant", text: "OK" },
      // Independent terminal turn AFTER Room turn with identical short prompt & reply!
      { id: "codex_line_105", role: "user", text: "请复查" },
      { id: "codex_line_106", role: "assistant", text: "OK" },
      // Unrelated Room turn whose mid only appeared in prose — MUST NOT be falsely suppressed!
      {
        id: "codex_line_107",
        role: "user",
        text: "新的群聊消息",
        fromRoom: true,
        messageId: "m_unrelated_999",
      },
      { id: "codex_line_108", role: "assistant", text: "收到" },
    ];

    const synced = appendExternalTurns(
      docWithProse,
      externalTurns,
      "Alpha",
      "codex",
      true
    );

    // 101/102 + 105/106 + 107/108 = 6 appended; 103/104 deduplicated by mid/reply_to!
    expect(synced.appendedCount).toBe(6);
    expect(synced.lastTurnId).toBe("codex_line_108");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_101");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_102");
    expect(synced.updatedMarkdown).not.toContain("ap:turn=codex_line_103");
    expect(synced.updatedMarkdown).not.toContain("ap:turn=codex_line_104");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_105");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_106");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_107");
    expect(synced.updatedMarkdown).toContain("mid=m_unrelated_999");

    // Re-running with the same external turns is 100% idempotent
    const rescan = appendExternalTurns(
      synced.updatedMarkdown,
      externalTurns,
      "Alpha",
      "codex",
      true
    );
    expect(rescan.appendedCount).toBe(0);
  });

  it("never swallows a distinct canonical Message-ID via text echo and never collides on ap:turn prefix substrings", () => {
    const baseThread = renderNewThreadDocument({
      handle: "Alpha",
      provider: "codex",
      threadId: "thr_codex_2",
      lastSyncedTurn: "codex_line_100",
    });

    // Existing mirrored Room turn with `m_111111111111` ("check" -> "OK")
    const mirrored = appendTurnPair({
      markdown: baseThread,
      userPrompt: "check",
      senderHandle: "@me",
      sourceLink: "[[Agent Post/Rooms/Dev#T001]]",
      replyHandle: "Alpha",
      provider: "codex",
      replyText: "OK",
      durationMs: 120,
      turnId: "turn_uuid_1",
      userMessageId: "m_111111111111",
      assistantMessageId: "m_222222222222",
      replyToMessageId: "m_111111111111",
      origin: "room",
      replaceDraftZone: false,
    });

    // Existing external turn `codex_line_1020` (longer prefix of `codex_line_102`)
    const with1020 = appendExternalTurns(
      mirrored.updatedMarkdown,
      [{ id: "codex_line_1020", role: "assistant", text: "existing 1020" }],
      "Alpha",
      "codex",
      false
    ).updatedMarkdown;

    // Incoming distinct Room turn `m_333333333333` with identical text ("check" -> "OK")
    // AND an incoming turn whose ID `codex_line_102` is a prefix of `codex_line_1020`!
    const synced = appendExternalTurns(
      with1020,
      [
        {
          id: "codex_line_101",
          role: "user",
          text: "check",
          fromRoom: true,
          messageId: "m_333333333333",
        },
        {
          id: "codex_line_102",
          role: "assistant",
          text: "OK",
          fromRoom: true,
          replyToMessageId: "m_333333333333",
        },
      ],
      "Alpha",
      "codex",
      true
    );

    expect(synced.appendedCount).toBe(2);
    expect(synced.lastTurnId).toBe("codex_line_102");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_101");
    expect(synced.updatedMarkdown).toContain("mid=m_333333333333");
    expect(synced.updatedMarkdown).toContain("ap:turn=codex_line_102");
    expect(synced.updatedMarkdown).toContain("reply_to=m_333333333333");
  });

  it("deduplicates an edited mirrored Room reply across sync page boundaries (limit=1) via adapter replyToMessageId", () => {
    const rawRoomEnv = buildAgentEnvelope({
      userPrompt: "检查部署",
      senderHandle: "@me",
      targetHandle: "Alpha",
      sourcePath: "Agent Post/Rooms/Dev.md",
      hydratedNotes: [],
      contactsRoster: [],
      isInlineMention: false,
      mode: "room",
      messageId: "m_crosspage_01",
      roomTriggerReason: "direct-mention",
    });

    // Real adapter parser (Claude JSONL) links assistant reply to user's Message-ID & fromRoom BEFORE pagination
    const allParsed = parseClaudeJsonlTurns(
      [
        JSON.stringify({
          type: "user",
          uuid: "u_prev",
          message: { content: "earlier" },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u_room",
          message: { content: rawRoomEnv },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a_room",
          message: { content: "原始回复" },
        }),
      ].join("\n")
    );
    expect(allParsed[2].replyToMessageId).toBe("m_crosspage_01");
    expect(allParsed[2].fromRoom).toBe(true);

    const baseThread = renderNewThreadDocument({
      handle: "Alpha",
      provider: "claude",
      threadId: "thr_claude_1",
      lastSyncedTurn: "claude_u_prev",
    });

    // Mirrored in Obsidian, then user edited the reply text so text matching cannot succeed
    const mirroredEdited = appendTurnPair({
      markdown: baseThread,
      userPrompt: "检查部署",
      senderHandle: "@me",
      sourceLink: "[[Agent Post/Rooms/Dev#T001]]",
      replyHandle: "Alpha",
      provider: "claude",
      replyText: "原始回复（已被用户在 Obsidian 手动润色）",
      durationMs: 200,
      turnId: "provider_local_uuid",
      userMessageId: "m_crosspage_01",
      assistantMessageId: "m_crosspage_reply_01",
      replyToMessageId: "m_crosspage_01",
      origin: "room",
      replaceDraftZone: false,
    }).updatedMarkdown;

    // Page 1 (limit=1): receives ONLY the user turn
    const page1Turns = sliceExternalTurns(allParsed, "claude_u_prev", 1);
    expect(page1Turns).toHaveLength(1);
    expect(page1Turns[0].role).toBe("user");
    const afterPage1 = appendExternalTurns(
      mirroredEdited,
      page1Turns,
      "Alpha",
      "claude",
      true
    );
    expect(afterPage1.appendedCount).toBe(0);
    expect(afterPage1.lastTurnId).toBe("claude_u_room");

    // Page 2 (limit=1): receives ONLY the assistant turn — must still deduplicate via replyToMessageId!
    const page2Turns = sliceExternalTurns(allParsed, afterPage1.lastTurnId, 1);
    expect(page2Turns).toHaveLength(1);
    expect(page2Turns[0].role).toBe("assistant");
    const afterPage2 = appendExternalTurns(
      afterPage1.updatedMarkdown,
      page2Turns,
      "Alpha",
      "claude",
      true
    );
    expect(afterPage2.appendedCount).toBe(0);
    expect(afterPage2.lastTurnId).toBe("claude_a_room");
    expect(afterPage2.updatedMarkdown).not.toContain("ap:turn=claude_a_room");
  });

  it("preserves Codex multi-assistant commentary + final_answer (same-page & cross-page) and never strands cross-page [AP_SILENT] user turns", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-codex-stage1-"));
    try {
      const codex = new CodexAdapter(() => "");

      const multiEnv = buildAgentEnvelope({
        userPrompt: "排查多步回复",
        senderHandle: "@me",
        targetHandle: "Alpha",
        sourcePath: "Agent Post/Rooms/Dev.md",
        hydratedNotes: [],
        contactsRoster: [],
        isInlineMention: false,
        mode: "room",
        messageId: "m_codex_multi_01",
        roomTriggerReason: "direct-mention",
      });
      const multiLog = path.join(tmpDir, "multi.jsonl");
      fs.writeFileSync(
        multiLog,
        [
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "anchor" }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: multiEnv }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "进度：正在检查日志 commentary" }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "最终结论 final_answer" }],
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      const summary = {
        provider: "codex" as const,
        externalId: "thr_codex_multi",
        title: "multi",
        preview: "",
        updatedAt: Date.now(),
        rolloutPath: multiLog,
      };

      // 1. Same-page sync (limit=10): user + commentary + final_answer ALL appended
      const baseDoc = renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_codex_multi",
        lastSyncedTurn: "codex_line_0",
      });
      const samePageTurns = await codex.fetchExternalTurns(summary, "codex_line_0", 10);
      expect(samePageTurns).toHaveLength(3);
      const samePageRes = appendExternalTurns(baseDoc, samePageTurns, "Alpha", "codex", true);
      expect(samePageRes.appendedCount).toBe(3);
      expect(samePageRes.updatedMarkdown).toContain("进度：正在检查日志 commentary");
      expect(samePageRes.updatedMarkdown).toContain("最终结论 final_answer");
      expect(
        appendExternalTurns(samePageRes.updatedMarkdown, samePageTurns, "Alpha", "codex", true)
          .appendedCount
      ).toBe(0);

      // 2. Cross-page sync (limit=1 per page): user -> commentary -> final_answer MUST NOT drop final_answer!
      let doc = baseDoc;
      let cursor: string | undefined = "codex_line_0";
      let totalAppended = 0;
      for (let step = 0; step < 4; step++) {
        const page = await codex.fetchExternalTurns(summary, cursor, 1);
        if (page.length === 0) break;
        const res = appendExternalTurns(doc, page, "Alpha", "codex", true);
        doc = res.updatedMarkdown;
        cursor = res.lastTurnId;
        totalAppended += res.appendedCount;
      }
      expect(totalAppended).toBe(3);
      expect(doc).toContain("排查多步回复");
      expect(doc).toContain("进度：正在检查日志 commentary");
      expect(doc).toContain("最终结论 final_answer");

      // 3. Cross-page [AP_SILENT] Room pair with limit=1: NEVER strands the broadcast prompt or triggers unread!
      const silentEnv = buildAgentEnvelope({
        userPrompt: "大家看看这个无关话题",
        senderHandle: "@me",
        targetHandle: "Alpha",
        sourcePath: "Agent Post/Rooms/Dev.md",
        hydratedNotes: [],
        contactsRoster: [],
        isInlineMention: false,
        mode: "room",
        messageId: "m_codex_silent_01",
        roomTriggerReason: "broadcast",
        allowSilent: true,
      });
      const silentLog = path.join(tmpDir, "silent.jsonl");
      fs.writeFileSync(
        silentLog,
        [
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "anchor" }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: silentEnv }],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "[AP_SILENT]" }],
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      const silentSummary = {
        ...summary,
        externalId: "thr_codex_silent",
        rolloutPath: silentLog,
      };
      const silentPage1 = await codex.fetchExternalTurns(silentSummary, "codex_line_0", 1);
      expect(silentPage1).toHaveLength(1);
      expect(silentPage1[0].silentRoomPair).toBe(true);
      const silentRes1 = appendExternalTurns(baseDoc, silentPage1, "Alpha", "codex", true);
      expect(silentRes1.appendedCount).toBe(0);
      expect(silentRes1.lastTurnId).toBe("codex_line_1");
      expect(silentRes1.updatedMarkdown).not.toContain("大家看看这个无关话题");
      expect(splitFrontmatter(silentRes1.updatedMarkdown).data.status).toBe("idle");

      const silentPage2 = await codex.fetchExternalTurns(
        silentSummary,
        silentRes1.lastTurnId,
        1
      );
      expect(silentPage2).toHaveLength(1);
      const silentRes2 = appendExternalTurns(
        silentRes1.updatedMarkdown,
        silentPage2,
        "Alpha",
        "codex",
        true
      );
      expect(silentRes2.appendedCount).toBe(0);
      expect(silentRes2.lastTurnId).toBe("codex_line_2");
      expect(splitFrontmatter(silentRes2.updatedMarkdown).data.status).toBe("idle");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires Message-ID, runId, chainId, and sessionKey end-to-end across a Room relay chain", async () => {
    const vault = new MemoryVault();
    const alphaPath = "Agent Post/Threads/Alpha.md";
    const betaPath = "Agent Post/Threads/Beta.md";
    const roomPath = "Agent Post/Rooms/Dev.md";

    await vault.create(
      alphaPath,
      renderNewThreadDocument({
        handle: "Alpha",
        provider: "codex",
        threadId: "thr_alpha",
      })
    );
    await vault.create(
      betaPath,
      renderNewThreadDocument({
        handle: "Beta",
        provider: "agy",
        threadId: "thr_beta",
      })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({
        title: "Dev",
        participants: ["Alpha", "Beta"],
      }).replace(
        "\n\n- [ ] 发送给 @Alpha @Beta",
        "\n\n@Alpha 请做 Stage 1\n\n- [x] 发送给 @Alpha @Beta"
      )
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);
    const receipts = new ReceiptStore();

    const observedRunStates: Array<{
      handle: string;
      runId: string;
      chainId: string;
      sessionKey: string;
    }> = [];
    const capturedPrompts: Array<{ provider: string; prompt: string }> = [];

    const makeAdapter = (provider: "codex" | "agy"): AgentAdapter => ({
      id: provider,
      async detectRuntime() {
        return { provider, available: true, version: "mock-1.0" };
      },
      async listExternalThreads() {
        return [];
      },
      async fetchExternalTurns() {
        return [];
      },
      async sendTurn(params: SendTurnRequest) {
        capturedPrompts.push({ provider, prompt: params.prompt });
        if (provider === "codex" && capturedPrompts.length === 1) {
          return {
            threadId: "thr_alpha",
            turnId: "turn_alpha_1",
            replyText: "Stage 1 改完了。\n\n@Beta 请复审",
            durationMs: 100,
            toolsUsed: [],
          };
        }
        return {
          threadId: provider === "codex" ? "thr_alpha" : "thr_beta",
          turnId: `${provider}_turn_${capturedPrompts.length}`,
          replyText: provider === "agy" ? "复审通过！" : "收到，准备收尾。",
          durationMs: 100,
          toolsUsed: [],
        };
      },
    });

    const engine = new RelayEngine(
      vault,
      contacts,
      receipts,
      { codex: makeAdapter("codex"), agy: makeAdapter("agy") },
      () => ({ ...DEFAULT_SETTINGS, autoRelayEnabled: true, defaultAutoRelayMaxHops: 0 }),
      {
        onActiveRunsChange: (runs) => {
          for (const r of runs) {
            if (!observedRunStates.some((x) => x.runId === r.runId)) {
              observedRunStates.push({
                handle: r.targetHandle,
                runId: r.runId,
                chainId: r.chainId,
                sessionKey: r.sessionKey,
              });
            }
          }
        },
      }
    );

    await engine.processFile(roomPath);

    // 3 hops: Alpha (draft) -> Beta (auto-relay) -> Alpha (auto-return)
    expect(observedRunStates).toHaveLength(3);
    const uniqueChains = new Set(observedRunStates.map((r) => r.chainId));
    expect(uniqueChains.size).toBe(1);
    expect(observedRunStates[0].sessionKey).toBe("codex:thr_alpha");
    expect(observedRunStates[1].sessionKey).toBe("agy:thr_beta");
    expect(observedRunStates[2].sessionKey).toBe("codex:thr_alpha");

    // Every Room envelope carried a valid Message-ID
    const extractedMids = capturedPrompts.map((p) =>
      extractEnvelopeMessageId(p.prompt)
    );
    expect(extractedMids.every((m) => Boolean(m && /^m_[a-f0-9]{12}$/.test(m)))).toBe(
      true
    );

    // Room and mirrored Threads recorded mid= and reply_to=
    const roomDoc = await vault.read(roomPath);
    const alphaDoc = await vault.read(alphaPath);
    const betaDoc = await vault.read(betaPath);
    expect(roomDoc).toContain(`mid=${extractedMids[0]}`);
    expect(alphaDoc).toContain(`mid=${extractedMids[0]}`);
    expect(alphaDoc).toContain(`reply_to=${extractedMids[0]}`);
    expect(betaDoc).toContain(`mid=${extractedMids[1]}`);
    expect(betaDoc).toContain(`reply_to=${extractedMids[1]}`);
  });
});

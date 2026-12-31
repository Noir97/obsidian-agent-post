import { describe, it, expect } from "vitest";
import {
  detectClaudeJsonlRunningState,
  parseClaudeJsonlTurns,
  sniffImageMime,
} from "../src/adapters/claude";
import { parseWorkBuddyJsonlTurns } from "../src/adapters/workbuddy";
import { resolveThreadBadgeSpec } from "../src/ui/fileExplorerBadges";
import { renderAgentHubBase } from "../src/protocol/bases";

describe("Claude Code & WorkBuddy adapters parsing & UI badges", () => {
  it("parses Claude Code JSONL turns while skipping sidechains, meta, and command tags", () => {
    const jsonl = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        isSidechain: false,
        timestamp: "2026-12-31T10:00:00Z",
        message: { role: "user", content: "帮我检查这个函数的边界条件" },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u_side",
        isSidechain: true,
        message: { role: "user", content: "Subagent internal prompt" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        isSidechain: false,
        timestamp: "2026-12-31T10:00:05Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal..." },
            { type: "text", text: "已检查完毕，空数组时会有越界风险。" },
          ],
        },
      }),
    ].join("\n");

    const turns = parseClaudeJsonlTurns(jsonl);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      id: "claude_u1",
      role: "user",
      text: "帮我检查这个函数的边界条件",
    });
    expect(turns[1]).toMatchObject({
      id: "claude_a1",
      role: "assistant",
      text: "已检查完毕，空数组时会有越界风险。",
    });
  });

  it("detects Claude Code external running state from JSONL tail", () => {
    const activeTail = [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }],
        },
      }),
    ].join("\n");

    const running = detectClaudeJsonlRunningState(activeTail, 5000);
    expect(running?.stage).toBe("tool");
    expect(running?.statusText).toContain("Bash");

    const idleTail = [
      activeTail,
      JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 3200 }),
    ].join("\n");
    expect(detectClaudeJsonlRunningState(idleTail, 5000)).toBeNull();
  });

  it("parses WorkBuddy JSONL turns and unwraps <user_query> while stripping <system-reminder>", () => {
    const jsonl = [
      JSON.stringify({
        id: "m1",
        type: "message",
        role: "user",
        timestamp: 1797925326467,
        content: [
          {
            type: "input_text",
            text: '<system-reminder data-role="user-context">OS: darwin</system-reminder>',
          },
          {
            type: "input_text",
            text: "<user_query>总结一下今天的核心进展</user_query>",
          },
        ],
      }),
      JSON.stringify({
        id: "m2",
        type: "message",
        role: "assistant",
        timestamp: 1797925344336,
        content: [{ type: "output_text", text: "今天主要完成了 3 项推进。" }],
      }),
    ].join("\n");

    const turns = parseWorkBuddyJsonlTurns(jsonl);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      id: "wb_m1",
      role: "user",
      text: "总结一下今天的核心进展",
    });
    expect(turns[1]).toMatchObject({
      id: "wb_m2",
      role: "assistant",
      text: "今天主要完成了 3 项推进。",
    });
  });

  it("sniffs PNG/JPEG/GIF/WEBP magic bytes and renders Claude/WorkBuddy badges & Hub base", () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");

    const claudeBadge = resolveThreadBadgeSpec({
      docType: "agent-thread",
      status: "idle",
      provider: "claude",
      handle: "CC",
    });
    expect(claudeBadge.badgeText).toBe("CLAUDE");

    const wbBadge = resolveThreadBadgeSpec({
      docType: "agent-thread",
      status: "idle",
      provider: "workbuddy",
      handle: "WB",
    });
    expect(wbBadge.badgeText).toBe("WB");

    const base = renderAgentHubBase();
    expect(base).toContain("Claude Code");
    expect(base).toContain("WorkBuddy");
  });
});

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CodexAdapter } from "../src/adapters/codex";
import { AgyAdapter } from "../src/adapters/agy";

describe("Read-only external session discovery & transcript parsing on disk", () => {
  it("parses Codex rollout JSONL cleanly with deterministic incremental turn cursors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-codex-rollout-"));
    const rolloutPath = path.join(tmpDir, "rollout-test.jsonl");
    const lines = [
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-30T01:00:00Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context>ignore me</environment_context>" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-30T01:01:00Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "第一轮用户提问" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-30T01:02:00Z",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "第一轮 Codex 回答" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-30T02:00:00Z",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "第二轮定时任务产出" }],
        },
      }),
    ];
    fs.writeFileSync(rolloutPath, lines.join("\n") + "\n", "utf8");

    const codex = new CodexAdapter(() => "");
    const summary = {
      provider: "codex" as const,
      externalId: "thr_test",
      title: "Test",
      preview: "",
      updatedAt: Date.now(),
      rolloutPath,
    };

    const all = await codex.fetchExternalTurns(summary);
    expect(all).toHaveLength(3);
    expect(all[0].text).toBe("第一轮用户提问");
    expect(all[1].text).toBe("第一轮 Codex 回答");

    // Incremental cursor fetch
    const delta = await codex.fetchExternalTurns(summary, all[1].id);
    expect(delta).toHaveLength(1);
    expect(delta[0].text).toBe("第二轮定时任务产出");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses Antigravity transcript.jsonl cleanly and strips <USER_REQUEST> metadata wrappers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-agy-transcript-"));
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-30T08:00:00Z",
        content: "<USER_REQUEST>\n帮我设计 Obsidian 插件\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T08:00:10Z",
        content: "这是 Antigravity 的架构回复。",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T08:00:20Z",
        content: "补充第二轮回复。",
      }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");

    const agy = new AgyAdapter(() => "");
    const summary = {
      provider: "agy" as const,
      externalId: "conv_test",
      title: "Test AGY",
      preview: "",
      updatedAt: Date.now(),
      appSource: "desktop-app" as const,
      transcriptPath,
    };

    const all = await agy.fetchExternalTurns(summary);
    expect(all).toHaveLength(3);
    expect(all[0].text).toBe("帮我设计 Obsidian 插件");
    expect(all[1].text).toBe("这是 Antigravity 的架构回复。");

    const delta = await agy.fetchExternalTurns(summary, "agy_step_1");
    expect(delta).toHaveLength(1);
    expect(delta[0].text).toBe("补充第二轮回复。");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

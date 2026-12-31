import { describe, expect, it } from "vitest";
import { detectCodexRolloutRunningState } from "../src/adapters/codex";
import { detectAgyTranscriptRunningState } from "../src/adapters/agy";

describe("External running state detection", () => {
  it("detects actively running Codex rollout (reasoning / tool call / commentary) vs idle task_complete", () => {
    const runningTail = [
      JSON.stringify({
        type: "response_item",
        payload: { type: "custom_tool_call" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "reasoning" },
      }),
    ].join("\n");

    const detected = detectCodexRolloutRunningState(runningTail, 2000);
    expect(detected).not.toBeNull();
    expect(detected?.stage).toBe("thinking");

    const idleTail = [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", phase: "final_answer" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete" },
      }),
    ].join("\n");
    expect(detectCodexRolloutRunningState(idleTail, 2000)).toBeNull();

    // Stale >10min file is always idle even without task_complete
    expect(detectCodexRolloutRunningState(runningTail, 15 * 60 * 1000)).toBeNull();
  });

  it("detects actively running Antigravity transcript (pending tool call / user input) vs idle final reply", () => {
    const runningTail = [
      JSON.stringify({ type: "GENERIC", status: "DONE" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command" }],
      }),
    ].join("\n");
    const detected = detectAgyTranscriptRunningState(runningTail, 1500);
    expect(detected).not.toBeNull();
    expect(detected?.stage).toBe("tool");

    const idleTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      }),
    ].join("\n");
    expect(detectAgyTranscriptRunningState(idleTail, 1500)).toBeNull();
  });
});

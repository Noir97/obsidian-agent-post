import { describe, expect, it } from "vitest";
import {
  buildFolderBadgePills,
  resolveThreadBadgeSpec,
} from "../src/ui/fileExplorerBadges";

describe("File Explorer status badges", () => {
  it("prioritizes live activeRun over frontmatter idle status", () => {
    const spec = resolveThreadBadgeSpec({
      docType: "agent-thread",
      status: "idle",
      provider: "agy",
      handle: "penpal",
      activeRun: { stage: "tool", statusText: "正在读取文件..." },
    });
    expect(spec.effectiveStatus).toBe("running");
    expect(spec.badgeText).toBe("运行中");
    expect(spec.badgeVariant).toBe("running");
    expect(spec.tooltip).toContain("@penpal");
    expect(spec.tooltip).toContain("正在读取文件...");
  });

  it("renders provider tags for idle threads and rooms", () => {
    const codexIdle = resolveThreadBadgeSpec({
      docType: "agent-thread",
      status: "idle",
      provider: "codex",
      handle: "miner",
      description: "探索可行的套利策略",
    });
    expect(codexIdle.badgeText).toBe("CODEX");
    expect(codexIdle.badgeVariant).toBe("provider");

    const roomIdle = resolveThreadBadgeSpec({
      docType: "agent-room",
      status: "idle",
      handle: "架构评审",
    });
    expect(roomIdle.badgeText).toBe("ROOM");
    expect(roomIdle.badgeVariant).toBe("provider");
  });

  it("maps attention statuses (unread, waiting, error, draft) cleanly", () => {
    expect(
      resolveThreadBadgeSpec({
        docType: "agent-thread",
        status: "unread",
        provider: "codex",
        handle: "doc",
      }).badgeText
    ).toBe("未读");

    expect(
      resolveThreadBadgeSpec({
        docType: "agent-thread",
        status: "waiting",
        provider: "agy",
        handle: "arch",
      }).badgeText
    ).toBe("待放行");

    expect(
      resolveThreadBadgeSpec({
        docType: "agent-thread",
        status: "error",
        provider: "codex",
        handle: "ops",
      }).badgeText
    ).toBe("异常");

    expect(
      resolveThreadBadgeSpec({
        docType: "agent-thread",
        status: "draft",
        provider: "agy",
        handle: "newbie",
      }).badgeText
    ).toBe("草稿");
  });

  it("aggregates parent folder rollup pills only for active attention states", () => {
    const calm = buildFolderBadgePills({
      running: 0,
      unread: 0,
      waiting: 0,
      error: 0,
      total: 5,
    });
    expect(calm.pills).toHaveLength(0);

    const active = buildFolderBadgePills({
      running: 1,
      unread: 2,
      waiting: 1,
      error: 0,
      total: 5,
    });
    expect(active.pills.map((p) => `${p.kind}:${p.count}`)).toEqual([
      "running:1",
      "unread:2",
      "waiting:1",
    ]);
    expect(active.tooltip).toContain("1 运行中");
    expect(active.tooltip).toContain("2 未读");
    expect(active.tooltip).toContain("1 待放行");
  });
});

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/protocol/sha256";
import { hashReceipt } from "../src/protocol/markdown";
import {
  createDefaultLocalDeviceConfig,
  evaluateHostOwnership,
  getPlatformLabel,
  loadLocalDeviceConfig,
} from "../src/registry/device";
import {
  classifyExternalUpdateScrollAction,
  computeTurnCollapsePlan,
  findHiddenProtocolMetaRanges,
} from "../src/ui/threadWidget";
import {
  detectObsidianLocale,
  registerObsidianLanguageProvider,
} from "../src/i18n";

describe("v0.5.0 Mobile Client Dual-Mode Compatibility", () => {
  it("pure-JS sha256Hex matches Node crypto.createHash('sha256') byte-for-byte", () => {
    const samples = [
      "",
      "abc",
      "hello world",
      "中文测试 🚀 @AgentPostCoder 跨端同步",
      JSON.stringify(["Agent Post/Threads/AgentPostCoder.md", "draft-gate", "你好", ["AgentPostCoder"]]),
      "a".repeat(200),
    ];
    for (const s of samples) {
      const expected = createHash("sha256").update(s, "utf8").digest("hex");
      expect(sha256Hex(s)).toBe(expected);
    }
    const parts = ["note.md", "inline", "question", ["PA Coder"]];
    const expectedReceipt = createHash("sha256")
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 20);
    expect(hashReceipt(...parts)).toBe(expectedReceipt);
  });

  it("forces client-only role on Mobile devices and routes execution to desktop host", () => {
    const iosCfg = createDefaultLocalDeviceConfig(undefined, {
      isMobile: true,
      isIos: true,
    });
    expect(iosCfg.role).toBe("client");
    expect(iosCfg.hostId).toMatch(/^ios-[0-9a-f]{8}$/);
    expect(getPlatformLabel({ isMobile: true, isIos: true })).toBe("iOS");
    expect(getPlatformLabel({ isMobile: true, isAndroid: true })).toBe("Android");

    const decision = evaluateHostOwnership({
      device: iosCfg,
      defaultHostId: "mac-12345678",
      knownHosts: {
        "mac-12345678": {
          hostId: "mac-12345678",
          hostName: "MacBook-Pro",
          platform: "macOS",
          lastSeenAt: Date.now(),
        },
      },
      targetHostId: "mac-12345678",
    });
    expect(decision).toEqual({
      action: "skip",
      reason: "client-only",
      ownerLabel: "MacBook-Pro",
    });
  });

  it("loads compiled main.js in a zero-Node Mobile WebView sandbox (Platform.isMobile=true) without touching any Node builtin", async () => {
    const bundlePath = path.resolve(__dirname, "../main.js");
    expect(fs.existsSync(bundlePath)).toBe(true);
    const code = fs.readFileSync(bundlePath, "utf8");

    const forbiddenNodeCalls: string[] = [];

    class MockPlugin {
      app: unknown;
      constructor(app: unknown) {
        this.app = app;
      }
      async loadData() {
        return { settings: { defaultHostId: "mac-aaaa1111" } };
      }
      async saveData() {}
      addSettingTab() {}
      registerEditorSuggest() {}
      registerEditorExtension() {}
      addStatusBarItem() {
        return {
          addClass() {},
          onClickEvent() {},
          setText() {},
        };
      }
      addRibbonIcon() {}
      addCommand() {}
      registerDomEvent() {}
      registerEvent() {}
      registerInterval() {}
    }

    const mockObsidian = {
      Platform: { isMobile: true, isIosApp: true, isAndroidApp: false },
      getLanguage: () => "en",
      editorLivePreviewField: { __mock: true },
      Plugin: MockPlugin,
      PluginSettingTab: class {},
      Modal: class {},
      FuzzySuggestModal: class {},
      EditorSuggest: class {},
      FileSystemAdapter: class {},
      MarkdownView: class {},
      TFile: class {},
      Setting: class {},
      Notice: class {},
    };

    const mockCm = {
      Decoration: { none: {}, widget: () => ({}), line: () => ({}), replace: () => ({}) },
      EditorView: { decorations: { from: () => ({}) } },
      ViewPlugin: { fromClass: () => ({}) },
      WidgetType: class {},
      keymap: { of: () => ({}) },
      Prec: { highest: (x: unknown) => x },
      RangeSetBuilder: class {
        add() {}
        finish() {
          return {};
        }
      },
      StateEffect: { define: () => ({ of: () => ({}) }) },
      StateField: { define: () => ({}) },
    };

    const sandboxRequire = (mod: string) => {
      if (mod === "obsidian") return mockObsidian;
      if (mod === "@codemirror/view" || mod === "@codemirror/state") return mockCm;
      forbiddenNodeCalls.push(mod);
      throw new Error(`Node builtin "${mod}" is unavailable on Obsidian Mobile!`);
    };

    const modObj: { exports: Record<string, unknown> } = { exports: {} };
    const ctx = vm.createContext({
      module: modObj,
      exports: modObj.exports,
      require: sandboxRequire,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Uint8Array,
      Uint32Array,
      DataView,
      TextEncoder,
      crypto: globalThis.crypto,
      window: {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        localStorage: {
          getItem: () => null,
          setItem: () => {},
        },
        navigator: { language: "zh-CN" },
      },
      document: {
        createElement: () => ({ classList: { add() {}, remove() {} } }),
      },
    });

    vm.runInContext(code, ctx, { filename: "main.js" });

    const PluginCtor = modObj.exports.default as new (app: unknown) => {
      isMobileClient: boolean;
      deviceConfig: { role: string; hostId: string };
      onload: () => Promise<void>;
      onunload: () => void;
    };
    expect(typeof PluginCtor).toBe("function");

    let layoutReadyCb: (() => Promise<void> | void) | null = null;
    const files = new Map<string, string>();
    const mockApp = {
      vault: {
        adapter: {},
        getName: () => "MobileTestVault",
        getAbstractFileByPath: (p: string) => (files.has(p) ? { path: p, extension: "md" } : null),
        getMarkdownFiles: () => [],
        createFolder: async () => {},
        create: async (p: string, c: string) => {
          files.set(p, c);
        },
        read: async (f: { path: string }) => files.get(f.path) ?? "",
        modify: async (f: { path: string }, c: string) => {
          files.set(f.path, c);
        },
        process: async (f: { path: string }, fn: (d: string) => string) => {
          const next = fn(files.get(f.path) ?? "");
          files.set(f.path, next);
          return next;
        },
        on: () => ({}),
      },
      workspace: {
        onLayoutReady: (cb: () => Promise<void> | void) => {
          layoutReadyCb = cb;
        },
        getLeavesOfType: () => [],
        getActiveFile: () => null,
        getActiveViewOfType: () => null,
        on: () => ({}),
      },
      metadataCache: {
        on: () => ({}),
        getFileCache: () => null,
      },
    };

    const plugin = new PluginCtor(mockApp);
    expect(plugin.isMobileClient).toBe(true);
    await plugin.onload();
    if (layoutReadyCb) {
      await (layoutReadyCb as () => Promise<void> | void)();
    }
    expect(plugin.deviceConfig.role).toBe("client");
    expect(plugin.deviceConfig.hostId).toMatch(/^ios-[0-9a-f]{8}$/);
    plugin.onunload();

    // ZERO Node builtin requires were ever invoked during bundle load, onload(), onLayoutReady(), or onunload()!
    expect(forbiddenNodeCalls).toEqual([]);
  });

  it("classifies external/iCloud sync updates to prevent snap-to-top while never fighting user edits", () => {
    // 1. User typing/deleting -> never interfere
    expect(
      classifyExternalUpdateScrollAction({
        isAgentDoc: true,
        docChanged: true,
        isUserEdit: true,
        wasNearBottom: true,
        wasCursorNearBottom: true,
        prevScrollTop: 1200,
      })
    ).toBe("noop");

    // 2. External/iCloud sync update while user was at the bottom waiting for reply -> pin to bottom
    expect(
      classifyExternalUpdateScrollAction({
        isAgentDoc: true,
        docChanged: true,
        isUserEdit: false,
        wasNearBottom: true,
        wasCursorNearBottom: false,
        prevScrollTop: 2400,
      })
    ).toBe("pin-bottom");

    // 3. External/iCloud sync update while user was reading middle history -> restore scrollTop
    expect(
      classifyExternalUpdateScrollAction({
        isAgentDoc: true,
        docChanged: true,
        isUserEdit: false,
        wasNearBottom: false,
        wasCursorNearBottom: false,
        prevScrollTop: 900,
      })
    ).toBe("restore-scroll");

    // 4. Normal non-Agent note -> noop
    expect(
      classifyExternalUpdateScrollAction({
        isAgentDoc: false,
        docChanged: true,
        isUserEdit: false,
        wasNearBottom: true,
        wasCursorNearBottom: true,
        prevScrollTop: 900,
      })
    ).toBe("noop");
  });

  it("hides machine-only %% ap:... %% metadata lines & inline receipts while preserving user %% @handle %% comments", () => {
    const sample = [
      "### T056 · @me · 2027-01-01 16:31",
      "%% ap:turn=u_056 | from=@me | done=b04dfb3d84e3c3e0a7b2 %%",
      "",
      "Hello world",
      "%% @Reviewer please check this paragraph %%",
      "- [x] @Reviewer review this %% ap:done=1234abcd %%",
      "### T056 · @AgentPostCoder · 2027-01-01 16:34",
      "%% ap:turn=agy_step_1188 | provider=agy | from=@AgentPostCoder %%",
    ].join("\n");

    const ranges = findHiddenProtocolMetaRanges(sample);
    expect(ranges.map((r) => r.kind)).toEqual(["line", "inline", "line"]);

    // CRITICAL CM6 INVARIANT: no hidden meta range may ever span a newline `\n`
    // (cross-newline Decoration.replace merges adjacent .cm-line nodes and corrupts Live Preview)
    for (const r of ranges) {
      expect(sample.slice(r.from, r.to)).not.toContain("\n");
    }

    // Applying the hidden ranges strips all ap:... metadata cleanly while keeping user comments intact
    let visible = sample;
    for (const r of [...ranges].sort((a, b) => b.from - a.from)) {
      visible = visible.slice(0, r.from) + visible.slice(r.to);
    }
    expect(visible).not.toContain("ap:turn=");
    expect(visible).not.toContain("ap:done=");
    expect(visible).toContain("%% @Reviewer please check this paragraph %%");
    expect(visible).toContain("- [x] @Reviewer review this");
    expect(visible).toContain("### T056 · @me · 2027-01-01 16:31");
    expect(visible).toContain("Hello world");
  });

  it("prefers Obsidian getLanguage() so English Obsidian on a Chinese OS resolves to 'en'", () => {
    registerObsidianLanguageProvider(() => "en");
    expect(detectObsidianLocale()).toBe("en");
    registerObsidianLanguageProvider(() => "zh-CN");
    expect(detectObsidianLocale()).toBe("zh");
    registerObsidianLanguageProvider(() => null);
  });

  it("never overwrites saved Desktop runner role in localStorage when loading in Mobile mode", () => {
    const store = new Map<string, string>();
    store.set(
      "agent-post:device-config:v1",
      JSON.stringify({
        hostId: "mac-6a4c5afc",
        hostName: "My-MacBook",
        role: "runner",
        codexPath: "",
        agyPath: "",
        claudePath: "",
        workbuddyPath: "",
        opencodePath: "",
        dshPath: "",
        acpCommand: "",
      })
    );
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      const mobileCfg = loadLocalDeviceConfig(undefined, {
        isMobile: true,
        isIos: true,
      });
      expect(mobileCfg.role).toBe("client");
      // Persisted Desktop runner role in localStorage MUST stay "runner"!
      const persisted = JSON.parse(
        store.get("agent-post:device-config:v1") ?? "{}"
      );
      expect(persisted.role).toBe("runner");
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it("computes older-turn collapse plan grouping user+agent headings by turn number", () => {
    const turns = Array.from({ length: 10 }, (_, idx) => {
      const code = `T${String(idx + 1).padStart(3, "0")}`;
      return [
        `### ${code} · @me · 2027-01-01 21:0${idx}`,
        `%% ap:turn=u_${idx + 1} %%`,
        "",
        `Question ${idx + 1}`,
        "",
        `### ${code} · @Architect · 2027-01-01 21:0${idx}`,
        `%% ap:turn=a_${idx + 1} %%`,
        "",
        `Answer ${idx + 1}`,
      ].join("\n");
    }).join("\n\n");

    const doc = `---\ntype: agent-thread\nhandle: Architect\n---\n\n# @Architect\n\n${turns}\n\n---\n\n## @me\n\n\n\n- [ ] 发送给 @Architect\n`;

    const plan = computeTurnCollapsePlan(doc, 6);
    expect(plan).not.toBeNull();
    expect(plan!.totalTurnCount).toBe(10);
    expect(plan!.hiddenTurnCount).toBe(4);
    expect(plan!.firstTurnCode).toBe("T001");
    expect(plan!.lastHiddenTurnCode).toBe("T004");
    expect(doc.slice(plan!.from, plan!.from + 8)).toBe("### T001");
    expect(doc.slice(plan!.to + 1, plan!.to + 9)).toBe("### T005");

    // Keeping >= total turns or 0 disables collapse cleanly
    expect(computeTurnCollapsePlan(doc, 10)).toBeNull();
    expect(computeTurnCollapsePlan(doc, 0)).toBeNull();
  });

  it("identifies Room-mirrored and external-synced turns for Live Preview folding on agent-thread docs only", async () => {
    const { computeSyncedTurnCollapseRanges } = await import(
      "../src/ui/editor/turnCollapse"
    );
    const threadDoc = [
      "---",
      "type: agent-thread",
      "handle: Architect",
      "---",
      "",
      "### T001 · @me · 2027-01-02 22:00",
      "%% ap:turn=u_001 | from=@me %%",
      "",
      "Direct DM question",
      "",
      "### T001 · @Architect · 2027-01-02 22:01",
      "%% ap:turn=a_001 | provider=codex | from=@Architect %%",
      "",
      "Direct DM reply",
      "",
      "### T002 · @me · 2027-01-02 22:10",
      "%% ap:turn=u_002 | from=@me | origin=room %%",
      "",
      "> 来源：[[Agent Post/Rooms/Agent Post Dev#T003 · @Architect · 2027-01-02 22:10]]",
      "",
      "Room question",
      "",
      "### T002 · @Architect · 2027-01-02 22:10",
      "%% ap:turn=turn_r2 | provider=codex | from=@Architect | origin=room %%",
      "",
      "Room reply",
      "",
      "### T003 · @Architect · 2027-01-02 22:15",
      "%% ap:turn=codex_line_99 | from=@Architect | provider=codex | origin=external %%",
      "",
      "External terminal reply",
      "",
      "---",
      "",
      "## @me",
      "",
      "- [ ] 发送给 @Architect",
    ].join("\n");

    const ranges = computeSyncedTurnCollapseRanges(threadDoc);
    expect(ranges.map((r) => ({ code: r.code, origin: r.origin, sourceLabel: r.sourceLabel }))).toEqual([
      { code: "T002", origin: "room", sourceLabel: "Agent Post Dev" },
      { code: "T003", origin: "external", sourceLabel: undefined },
    ]);
    expect(threadDoc.slice(ranges[0].from, ranges[0].to)).toContain("Room reply");
    expect(threadDoc.slice(ranges[0].from, ranges[0].to)).not.toContain("External terminal reply");
    expect(threadDoc.slice(ranges[1].from, ranges[1].to)).toContain("External terminal reply");
    expect(threadDoc.slice(ranges[1].from, ranges[1].to)).not.toContain("## @me");

    // Room documents themselves must NOT collapse their own turns
    const roomDoc = threadDoc.replace("type: agent-thread", "type: agent-room");
    expect(computeSyncedTurnCollapseRanges(roomDoc)).toEqual([]);
  });
});

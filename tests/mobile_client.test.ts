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
} from "../src/registry/device";
import { classifyExternalUpdateScrollAction } from "../src/ui/threadWidget";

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
      Decoration: { none: {}, widget: () => ({}) },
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
});

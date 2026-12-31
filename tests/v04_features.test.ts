import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { WarmJsonRpcPool } from "../src/adapters/rpcPool";
import { isTransientAgyExecutorError } from "../src/adapters/agy";
import { querySqliteJson, expandHome } from "../src/adapters/base";
import { ALL_I18N_KEYS, EN_DICT_KEYS, setUiLocalePreference, t } from "../src/i18n";

describe("v0.4.0 features: warm RPC pool, AGY cold-start guard, SQLite fallback, and i18n", () => {
  it("reuses warm idle workers, isolates concurrent acquires, and disposes cleanly", async () => {
    const pool = new WarmJsonRpcPool(60_000, 2);
    const nodeBin = process.execPath;
    // Tiny echo-on-stdin script so the worker stays alive cleanly until killed
    const script = "process.stdin.on('data', d => process.stdout.write(d));";

    let initCalls = 0;
    const first = await pool.acquire({
      poolKey: "k1",
      command: nodeBin,
      args: ["-e", script],
      cwd: os.tmpdir(),
      env: process.env,
      initialize: async () => {
        initCalls++;
      },
    });
    expect(first.reused).toBe(false);
    expect(initCalls).toBe(1);

    // Concurrent acquire while first is still checked out must spawn a separate worker
    const second = await pool.acquire({
      poolKey: "k1",
      command: nodeBin,
      args: ["-e", script],
      cwd: os.tmpdir(),
      env: process.env,
      initialize: async () => {
        initCalls++;
      },
    });
    expect(second.reused).toBe(false);
    expect(second.worker).not.toBe(first.worker);
    expect(initCalls).toBe(2);

    // Release first -> next acquire reuses it with ZERO re-initialization
    pool.release(first.worker);
    expect(pool.getIdleCount("k1")).toBe(1);

    const third = await pool.acquire({
      poolKey: "k1",
      command: nodeBin,
      args: ["-e", script],
      cwd: os.tmpdir(),
      env: process.env,
      initialize: async () => {
        initCalls++;
      },
    });
    expect(third.reused).toBe(true);
    expect(third.worker).toBe(first.worker);
    expect(initCalls).toBe(2);

    pool.release(third.worker);
    pool.discard(second.worker);
    pool.disposeAll();
    expect(pool.getIdleCount()).toBe(0);
  });

  it("detects Antigravity cold-start MODEL_PLACEHOLDER executor errors without false positives", () => {
    expect(
      isTransientAgyExecutorError(
        "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found"
      )
    ).toBe(true);
    expect(
      isTransientAgyExecutorError(
        "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M999: model not found"
      )
    ).toBe(true);
    expect(isTransientAgyExecutorError("正常回复：已经帮你检查完毕。")).toBe(false);
    expect(isTransientAgyExecutorError("")).toBe(false);
  });

  it("queries SQLite read-only via Python stdlib fallback when sqlite3 CLI is unavailable", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-sqlite-fallback-"));
    const dbPath = path.join(tmpDir, "test.db");
    try {
      execFileSync("python3", [
        "-c",
        "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE items (id TEXT, title TEXT)'); c.execute(\"INSERT INTO items VALUES ('s1', 'Hello World')\"); c.commit(); c.close()",
        dbPath,
      ]);

      const rows = await querySqliteJson<{ id: string; title: string }>(
        dbPath,
        "SELECT id, title FROM items;",
        5000,
        { forcePythonFallback: true }
      );
      expect(rows).toEqual([{ id: "s1", title: "Hello World" }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(expandHome("~\\foo")).toBe(path.join(os.homedir(), "foo"));
  });

  it("maintains full zh/en i18n key parity and interpolates parameters cleanly", () => {
    expect(EN_DICT_KEYS.sort()).toEqual([...ALL_I18N_KEYS].sort());
    setUiLocalePreference("en");
    expect(t("bar.send")).toBe("Send ⌘↵");
    expect(t("bar.sendRemote", { host: "Office-Mac" })).toBe("Dispatch to Office-Mac ⌘↵");
    setUiLocalePreference("zh");
    expect(t("bar.send")).toBe("确认发送 ⌘↵");
    expect(t("bar.sendRemote", { host: "Office-Mac" })).toBe("投递给 Office-Mac ⌘↵");
    setUiLocalePreference("auto");
  });
});

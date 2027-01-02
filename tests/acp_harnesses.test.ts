import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { WarmJsonRpcPool } from "../src/adapters/rpcPool";
import { parseCommandLine, runAcpTurn } from "../src/adapters/shared/acpRunner";
import {
  parseOpenCodeExportTurns,
  parseOpenCodeSessionList,
} from "../src/adapters/opencode";
import { CustomAcpAdapter } from "../src/adapters/acp";
import { RelayEngine } from "../src/engine/relay";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import {
  renderNewRoomDocument,
  renderNewThreadDocument,
} from "../src/protocol/formatter";
import { splitFrontmatter } from "../src/protocol/frontmatter";
import {
  AgentAdapter,
  DEFAULT_SETTINGS,
  SendTurnRequest,
  VaultBridge,
  VaultFileStat,
} from "../src/types";

class MemVault implements VaultBridge {
  files = new Map<string, string>();
  getVaultRootPath(): string {
    return "/tmp/mock-vault";
  }
  getActiveFilePath(): string | null {
    return null;
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(p);
  }
  async read(p: string): Promise<string> {
    const v = this.files.get(p);
    if (v === undefined) throw new Error(`Missing: ${p}`);
    return v;
  }
  async create(p: string, c: string): Promise<void> {
    this.files.set(p, c);
  }
  async modify(p: string, c: string): Promise<void> {
    this.files.set(p, c);
  }
  async process(p: string, fn: (d: string) => string): Promise<string> {
    const next = fn(await this.read(p));
    this.files.set(p, next);
    return next;
  }
  async ensureFolder(): Promise<void> {}
  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    return Array.from(this.files.keys())
      .filter((k) => k.endsWith(".md"))
      .map((p) => ({ path: p, mtime: Date.now(), size: this.files.get(p)?.length ?? 0 }));
  }
  async resolveLinkPath(link: string): Promise<string | null> {
    return this.files.has(link) ? link : null;
  }
  async stat(p: string): Promise<VaultFileStat | null> {
    return this.files.has(p) ? { path: p, mtime: Date.now(), size: 100 } : null;
  }
  getResourceAbsPath(p: string): string | null {
    return p;
  }
}

describe("ACP Harnesses (OpenCode, dsh, Custom ACP) & Room AGY cross-app auto-fork", () => {
  it("parses shell-style Custom ACP command lines with quotes and escapes cleanly", () => {
    expect(parseCommandLine("goose acp")).toEqual({ bin: "goose", args: ["acp"] });
    expect(parseCommandLine('"/opt/My Agent/bin/agent" --acp --stdio')).toEqual({
      bin: "/opt/My Agent/bin/agent",
      args: ["--acp", "--stdio"],
    });
    expect(parseCommandLine("npx -y '@deepseek-ai/dsh' --profile acp")).toEqual({
      bin: "npx",
      args: ["-y", "@deepseek-ai/dsh", "--profile", "acp"],
    });
    expect(parseCommandLine("   ")).toBeNull();
  });

  it("runs full ACP v1 stdio lifecycle, falls back from session/resume to session/load while suppressing replay chunks, and reuses warm worker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-acp-mock-"));
    const scriptPath = path.join(tmpDir, "mock-acp.mjs");
    fs.writeFileSync(
      scriptPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let sessionCounter = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    sessionCounter++;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_mock_" + sessionCounter } });
  } else if (msg.method === "session/resume") {
    // Force fallback to session/load
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: session/resume" } });
  } else if (msg.method === "session/load") {
    // Emit historical replay chunk during session/load that MUST NOT leak into the next reply
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_HISTORY_REPLAY" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/prompt") {
    // Trigger a permission request first
    send({
      jsonrpc: "2.0",
      id: "perm_1",
      method: "session/request_permission",
      params: { options: [{ optionId: "allow_1", kind: "allow_once" }] },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", title: "read_file" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_42",
          content: { type: "text", text: "Hello from mock ACP (" + msg.params.sessionId + ")" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8"
    );

    const pool = new WarmJsonRpcPool(60_000, 2);
    try {
      // Turn 1: session/new
      const res1 = await runAcpTurn({
        pool,
        providerLabel: "MockACP",
        bin: process.execPath,
        args: [scriptPath],
        request: {
          prompt: "First turn",
          cwd: tmpDir,
          vaultPath: tmpDir,
          permissionMode: "full",
        },
        normalizeTurnId: (id) => `acp_${id}`,
      });
      expect(res1.threadId).toBe("ses_mock_1");
      expect(res1.replyText).toBe("Hello from mock ACP (ses_mock_1)");
      expect(res1.turnId).toBe("acp_msg_42");
      expect(res1.toolsUsed).toEqual(["read_file"]);
      expect(pool.getIdleCount()).toBe(1);

      // Turn 2: session/resume -> -32601 -> session/load (reusing warm worker & suppressing replay!)
      const res2 = await runAcpTurn({
        pool,
        providerLabel: "MockACP",
        bin: process.execPath,
        args: [scriptPath],
        request: {
          threadId: "ses_mock_1",
          prompt: "Second turn",
          cwd: tmpDir,
          vaultPath: tmpDir,
          permissionMode: "full",
        },
      });
      expect(res2.threadId).toBe("ses_mock_1");
      expect(res2.replyText).toBe("Hello from mock ACP (ses_mock_1)");
      expect(res2.replyText).not.toContain("STALE_HISTORY_REPLAY");
      expect(pool.getIdleCount()).toBe(1);

      // Also verify CustomAcpAdapter end-to-end with the same mock server
      const custom = new CustomAcpAdapter(() => `"${process.execPath}" "${scriptPath}"`);
      const rt = await custom.detectRuntime();
      expect(rt.available).toBe(true);
      const res3 = await custom.sendTurn({
        prompt: "Via custom adapter",
        cwd: tmpDir,
        vaultPath: tmpDir,
        permissionMode: "full",
      });
      expect(res3.replyText).toContain("Hello from mock ACP");
      custom.dispose();
    } finally {
      pool.disposeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses OpenCode session list and export JSON cleanly while filtering sub-agents", () => {
    const listJson = JSON.stringify([
      { id: "ses_1", title: "Build Obsidian Plugin", updated: 1735700000, directory: "/repo" },
      { id: "ses_child", title: "Subagent", parentID: "ses_1", updated: 1735700100 },
    ]);
    const list = parseOpenCodeSessionList(listJson, 20);
    expect(list).toHaveLength(1);
    expect(list[0].externalId).toBe("ses_1");
    expect(list[0].provider).toBe("opencode");

    const exportJson = JSON.stringify({
      messages: [
        { info: { id: "m1", role: "user", time: { created: 1735700000 } }, parts: [{ type: "text", text: "Hi OpenCode" }] },
        { info: { id: "m2", role: "assistant", time: { created: 1735700005 } }, parts: [{ type: "text", text: "Hello from OpenCode" }] },
      ],
    });
    const turns = parseOpenCodeExportTurns(exportJson);
    expect(turns).toHaveLength(2);
    expect(turns[0].id).toBe("opencode_m1");
    expect(turns[1].text).toBe("Hello from OpenCode");
    const v2 = parseOpenCodeExportTurns(JSON.stringify({ messages: [
      { id: "a", type: "user", text: "Hi" },
      { id: "b", type: "assistant", content: [{ type: "text", text: "Hello" }] },
      { id: "c", type: "idle", outcome: "succeeded" },
    ] }));
    expect(v2.map((t) => [t.id, t.text])).toEqual([["opencode_a", "Hi"], ["opencode_b", "Hello"]]);
  });

  it("auto-forks a mislabeled Antigravity Desktop App thread called from a Room and updates its canonical Thread file", async () => {
    const vault = new MemVault();
    const threadPath = "Agent Post/Threads/Example Agent.md";
    const roomPath = "Agent Post/Rooms/Example Room.md";

    await vault.create(
      threadPath,
      renderNewThreadDocument({
        handle: "Example Agent",
        provider: "agy",
        threadId: "example-desktop-old",
        appSource: "cli", // Mislabeled as cli despite belonging to antigravity desktop app!
      })
    );
    await vault.create(
      roomPath,
      renderNewRoomDocument({
        title: "Example Room",
        participants: ["Example Agent"],
      })
        .replace("## @me\n\n\n", "## @me\n\n讨论示例方案\n\n")
        .replace("- [ ] 发送给 @Example Agent", "- [x] 发送给 @Example Agent")
    );

    const contacts = new ContactsRegistry();
    await contacts.rebuildFromVault(vault);

    const seenReqs: SendTurnRequest[] = [];
    const agy: AgentAdapter = {
      id: "agy",
      detectRuntime: async () => ({ provider: "agy", available: true }),
      listExternalThreads: async () => [],
      fetchExternalTurns: async () => [],
      sendTurn: async (req) => {
        seenReqs.push(req);
        if (req.threadId === "example-desktop-old") {
          throw new Error(
            'Session not found: example-desktop-old belongs to another app (app data dir "antigravity") and cannot be loaded or resumed here'
          );
        }
        return {
          threadId: "new-cli-session-999",
          replyText: "已自动续建 CLI 会话并完成事件方案分析。",
          durationMs: 120,
          toolsUsed: [],
          syncCursor: "agy_step_10",
        };
      },
    };

    const relay = new RelayEngine(
      vault,
      contacts,
      new ReceiptStore(),
      { agy },
      () => DEFAULT_SETTINGS
    );

    expect(await relay.processFile(roomPath)).toBe(1);
    expect(seenReqs).toHaveLength(2);
    expect(seenReqs[0].threadId).toBe("example-desktop-old");
    expect(seenReqs[1].threadId).toBeUndefined();

    const updatedRoom = await vault.read(roomPath);
    expect(updatedRoom).toContain("已自动续建 CLI 会话并完成事件方案分析。");
    expect(updatedRoom).not.toContain("Agent 执行失败");

    // Canonical Example Agent.md must now be updated to the new CLI session + forked_from!
    const updatedThread = splitFrontmatter(await vault.read(threadPath)).data;
    expect(updatedThread.thread_id).toBe("new-cli-session-999");
    expect(updatedThread.forked_from).toBe("example-desktop-old");
    expect(updatedThread.app_source).toBe("cli");
  });
});

it("ACP automatically grants full mode only for the current session and denies restricted requests", async () => {
  const pool = new WarmJsonRpcPool();
  const server = `
    const send = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
    let promptId;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const m = JSON.parse(line);
      if (m.method === "session/prompt") {
        promptId = m.id;
        send({id:"perm-7", method:"session/request_permission", params:{
          sessionId: m.params.prompt[0].text,
          toolCall:{toolCallId:"call-1",kind:"edit",title:"Edit example"},
          options:[
            {kind:"allow_always",optionId:"persist"},
            {kind:"reject_once",optionId:"no"},
            {kind:"allow_once",optionId:"yes"}
          ]
        }});
      } else if (!m.method) {
        send({method:"session/update",params:{sessionId:"active",update:{
          sessionUpdate:"agent_message_chunk",content:{type:"text",text:line}
        }}});
        send({id:promptId,result:{stopReason:"end_turn"}});
      } else send({id:m.id,result:{protocolVersion:1,sessionId:"active"}});
    });
  `;
  const run = async (prompt: string, permissionMode: SendTurnRequest["permissionMode"]) => {
    const res = await runAcpTurn({
      pool, bin: process.execPath, args: ["-e", server], providerLabel: "Antigravity",
      request: { cwd: os.tmpdir(), vaultPath: os.tmpdir(), prompt, permissionMode },
    });
    return JSON.parse(res.replyText) as unknown;
  };
  const expected = (optionId: string) => ({
    jsonrpc: "2.0", id: "perm-7", result: { outcome: { outcome: "selected", optionId } },
  });
  try {
    expect(await run("active", "workspace-read")).toEqual(expected("no"));
    expect(await run("active", "read-only")).toEqual(expected("no"));
    expect(await run("other", "full")).toEqual(expected("no"));
    expect(await run("active", "full")).toEqual(expected("yes"));
  } finally {
    pool.disposeAll();
  }
});

it("starts AGY ACP with automatic permission and the Vault directory for both full-mode routes", async () => {
  const { AgyAdapter } = await import("../src/adapters/agy");
  const agy = new AgyAdapter(() => "");
  try {
    const base = { cwd: os.tmpdir(), vaultPath: os.tmpdir(), prompt: "test" };
    for (const permissionMode of [DEFAULT_SETTINGS.defaultThreadPermission, DEFAULT_SETTINGS.inlineMentionPermission]) {
      expect(agy["buildAcpArgs"]({ ...base, permissionMode })).toEqual([
        "acp", "--stdio", "--dangerously-skip-permissions", "--add-dir", base.vaultPath,
      ]);
    }
    expect(agy["buildAcpArgs"]({ ...base, permissionMode: "read-only" }))
      .not.toContain("--dangerously-skip-permissions");
  } finally {
    agy.dispose();
  }
});

it("reports explicit permission-denied diagnostics when ACP rejects a tool and ends turn empty", async () => {
  const pool = new WarmJsonRpcPool(5000, 1);
  const server = `
    const send = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
    let promptId;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const m = JSON.parse(line);
      if (m.method === "session/prompt") {
        promptId = m.id;
        send({id:"p1", method:"session/request_permission", params:{
          sessionId:"s1",
          toolCall:{toolCallId:"t1",kind:"execute",title:"Read repo file"},
          options:[{kind:"reject_once",optionId:"no"},{kind:"allow_once",optionId:"yes"}]
        }});
      } else if (!m.method) {
        send({id:promptId,result:{stopReason:"end_turn"}});
      } else send({id:m.id,result:{protocolVersion:1,sessionId:"s1"}});
    });
  `;
  try {
    await expect(
      runAcpTurn({
        pool,
        bin: process.execPath,
        args: ["-e", server],
        providerLabel: "Antigravity",
        request: {
          cwd: os.tmpdir(),
          vaultPath: os.tmpdir(),
          prompt: "read file",
          permissionMode: "workspace-read",
        },
      })
    ).rejects.toThrow(/权限被当前模式.*workspace-read.*Read repo file/);
  } finally {
    pool.disposeAll();
  }
});

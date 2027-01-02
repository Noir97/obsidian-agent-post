import * as os from "os";
import {
  AgentAdapter,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";
import { hydrateLoginShellPath, resolveExecutable } from "./base";
import { WarmJsonRpcPool } from "./rpcPool";
import { listAcpSessions, parseCommandLine, runAcpTurn } from "./shared/acpRunner";

/**
 * Generic Custom ACP (`Agent Client Protocol` v1 over stdio) adapter.
 * Lets users plug in ANY ACP-compatible local agent CLI without code changes —
 * e.g. `goose acp`, `kimi acp`, `gemini --acp`, `qwen --acp`, or internal harnesses.
 */
export class CustomAcpAdapter implements AgentAdapter {
  readonly id = "acp" as const;
  private acpPool = new WarmJsonRpcPool(5 * 60 * 1000, 2);

  constructor(private getCommandOverride: () => string) {}

  dispose(): void {
    this.acpPool.disposeAll();
  }

  private resolveCommand(): { bin: string; args: string[]; raw: string } | null {
    const raw = this.getCommandOverride().trim();
    if (!raw) return null;
    const parsed = parseCommandLine(raw);
    if (!parsed) return null;
    const resolved = resolveExecutable(parsed.bin, parsed.bin);
    if (!resolved) return null;
    return { bin: resolved, args: parsed.args, raw };
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const raw = this.getCommandOverride().trim();
    if (!raw) {
      return {
        provider: "acp",
        available: false,
        error: "未配置自定义 ACP 命令（可在设置中填入如 `goose acp`、`kimi acp`、`gemini --acp`）。",
      };
    }
    const resolved = this.resolveCommand();
    if (!resolved) {
      const parsed = parseCommandLine(raw);
      return {
        provider: "acp",
        available: false,
        error: `未在 PATH 或磁盘中找到可执行文件：${parsed?.bin ?? raw}`,
      };
    }
    return {
      provider: "acp",
      available: true,
      executablePath: resolved.bin,
      version: "ACP v1",
      authHint: `Custom ACP (${resolved.raw})`,
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    await hydrateLoginShellPath();
    const cmd = this.resolveCommand();
    if (!cmd) return [];
    return listAcpSessions({
      pool: this.acpPool,
      provider: "acp",
      bin: cmd.bin,
      args: cmd.args,
      cwd: os.homedir(),
      limit,
      timeoutMs: 5000,
    });
  }

  readonly supportsHistory = false;

  async fetchExternalTurns(
    _summary: ExternalThreadSummary,
    _afterTurnId?: string,
    _limit = 40
  ): Promise<ExternalTurn[]> {
    return [];
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    return (await this.listExternalThreads(1000)).some((t) => t.externalId === threadId);
  }

  async detectExternalRun(_threadId: string): Promise<ExternalRunInfo | null> {
    return null;
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    await hydrateLoginShellPath();
    const cmd = this.resolveCommand();
    if (!cmd) {
      throw new Error(
        "未配置或找不到自定义 ACP 命令，请在设置中填写有效的 ACP 启动命令（例如 `goose acp` 或 `gemini --acp`）。"
      );
    }

    return runAcpTurn({
      pool: this.acpPool,
      providerLabel: "Custom ACP",
      bin: cmd.bin,
      args: cmd.args,
      request,
      resumeStrategy: "auto",
      normalizeTurnId: (rawId) =>
        rawId.startsWith("acp_") ? rawId : `acp_${rawId}`,
    });
  }
}

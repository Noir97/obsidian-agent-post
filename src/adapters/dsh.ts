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
import {
  hydrateLoginShellPath,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import { WarmJsonRpcPool } from "./rpcPool";
import { listAcpSessions, runAcpTurn } from "./shared/acpRunner";

/**
 * DeepSeek Harness (`dsh` / `@deepseek-ai/dsh`) adapter powered by native `dsh --profile acp`
 * (ACP v1 over stdio) via the shared warm ACP runner.
 */
export class DshAdapter implements AgentAdapter {
  readonly id = "dsh" as const;
  private acpPool = new WarmJsonRpcPool(5 * 60 * 1000, 2);

  constructor(private getExecutableOverride: () => string) {}

  dispose(): void {
    this.acpPool.disposeAll();
  }

  private resolveBin(): string | null {
    const override = this.getExecutableOverride().trim();
    if (override) return resolveExecutable("dsh", override);
    return resolveExecutable("dsh-agent-post") ?? resolveExecutable("dsh");
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) {
      return {
        provider: "dsh",
        available: false,
        error: "未找到 dsh CLI，请安装 @deepseek-ai/dsh 或在设置中指定路径。",
      };
    }

    const ver = await runQuickCommand(bin, ["--version"], 6000);
    const verOut = ver.stdout.trim();
    if (ver.exitCode === 0 && !verOut) {
      return {
        provider: "dsh",
        available: false,
        executablePath: bin,
        error:
          "检测到 dsh 但未输出版本：@deepseek-ai/dsh 需要 Node.js >= 24.22.3（支持 import.meta.main），请升级 Node 后重试。",
      };
    }
    return {
      provider: "dsh",
      available: ver.exitCode === 0,
      executablePath: bin,
      version: verOut || ver.stderr.trim() || "dsh",
      authHint: "ACP JSON-RPC 2.0 (dsh --profile acp)",
      error:
        ver.exitCode === 0
          ? undefined
          : ver.stderr.trim() || "dsh --version 执行失败",
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    await hydrateLoginShellPath();
    const bin = this.resolveBin();
    if (!bin) return [];
    const rt = await this.detectRuntime();
    if (!rt.available) return [];
    return listAcpSessions({
      pool: this.acpPool,
      provider: "dsh",
      bin,
      args: ["--profile", "acp"],
      cwd: os.homedir(),
      limit,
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
    const bin = this.resolveBin();
    if (!bin) {
      throw new Error("未找到 dsh CLI，请检查设置中的路径配置。");
    }

    return runAcpTurn({
      pool: this.acpPool,
      providerLabel: "DeepSeek Harness (dsh)",
      bin,
      args: ["--profile", "acp"],
      request,
      resolveSessionCwd: true,
      resumeStrategy: "resume",
      closeAfterTurn: true,
      configModelValue: (model) => {
        const slash = model.indexOf("/");
        return JSON.stringify(slash > 0
          ? [model.slice(0, slash), model.slice(slash + 1)]
          : ["deepseek-official", model]);
      },
      normalizeTurnId: (rawId) => (rawId.startsWith("dsh_") ? rawId : `dsh_${rawId}`),
    });
  }
}

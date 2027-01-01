import {
  AgentAdapter,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  ProviderId,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";

/**
 * Zero-Node stub adapter used on Obsidian Mobile (iOS / Android).
 * Mobile runs strictly as a lightweight sync client and never executes local CLIs.
 */
export class NoopMobileAdapter implements AgentAdapter {
  constructor(public readonly id: ProviderId) {}

  async detectRuntime(): Promise<RuntimeStatus> {
    return {
      provider: this.id,
      available: false,
      error: "Mobile Client mode (executed on Desktop runner host via sync)",
    };
  }

  async listExternalThreads(_limit?: number): Promise<ExternalThreadSummary[]> {
    return [];
  }

  async fetchExternalTurns(
    _summary: ExternalThreadSummary,
    _afterTurnId?: string,
    _limit?: number
  ): Promise<ExternalTurn[]> {
    return [];
  }

  async hasLocalThread(_threadId: string): Promise<boolean> {
    return false;
  }

  async detectExternalRun(_threadId: string): Promise<ExternalRunInfo | null> {
    return null;
  }

  async sendTurn(_request: SendTurnRequest): Promise<SendTurnResult> {
    throw new Error(
      "移动端处于轻客户端模式，不执行本地 CLI；请勾选发送等待桌面主执行机同步执行。"
    );
  }
}

export function createMobileNoopAdapters(): Record<ProviderId, AgentAdapter> {
  return {
    codex: new NoopMobileAdapter("codex"),
    agy: new NoopMobileAdapter("agy"),
    claude: new NoopMobileAdapter("claude"),
    workbuddy: new NoopMobileAdapter("workbuddy"),
  };
}

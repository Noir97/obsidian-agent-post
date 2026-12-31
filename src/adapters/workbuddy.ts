import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentAdapter,
  ExternalRunInfo,
  ExternalThreadSummary,
  ExternalTurn,
  ImageAttachment,
  RuntimeStatus,
  SendTurnRequest,
  SendTurnResult,
} from "../types";
import {
  buildAugmentedPath,
  hydrateLoginShellPath,
  needsWindowsShell,
  querySqliteJson,
  resolveExecutable,
  runQuickCommand,
} from "./base";
import { encodeImageBlock } from "./claude";
import { formatTimestamp } from "../protocol/formatter";

interface WorkBuddySessionRow {
  id: string;
  title?: string;
  custom_title?: string;
  cwd?: string;
  status?: string;
  updated_at?: number;
  model?: string;
}

interface WorkBuddySessionMeta {
  sessionId: string;
  jsonlPath?: string;
  cwd?: string;
}

interface WorkBuddyLaunchSpec {
  command: string;
  prefixArgs: string[];
  displayPath: string;
  isBundledWorkBuddy: boolean;
}

/**
 * WorkBuddy / CodeBuddy (`workbuddy`) adapter.
 *
 * Automatically resolves either:
 * 1. User-configured binary override / standalone `codebuddy` (`cbc`) on PATH, OR
 * 2. WorkBuddy Desktop's bundled CLI at `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`
 *    paired with WorkBuddy's bundled Node runtime and `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1` + `CODEBUDDY_CONFIG_DIR=~/.workbuddy`.
 *
 * Uses headless NDJSON streaming (`-p --input-format stream-json --output-format stream-json -y`),
 * reads historical sessions from `~/.workbuddy/workbuddy.db` + `~/.workbuddy/projects/*\/*.jsonl`,
 * and supports cross-directory `--resume`, image input, and mid-turn Steering.
 */
export class WorkBuddyAdapter implements AgentAdapter {
  readonly id = "workbuddy" as const;
  private sessionCache = new Map<string, WorkBuddySessionMeta>();

  constructor(
    private getExecutableOverride: () => string,
    private getExtraEnv?: () => Record<string, string>
  ) {}

  private workbuddyHome(): string {
    return (
      process.env.WORKBUDDY_CONFIG_DIR ||
      path.join(os.homedir(), ".workbuddy")
    );
  }

  private resolveLaunchSpec(): WorkBuddyLaunchSpec | null {
    const override = this.getExecutableOverride().trim();
    if (override) {
      const resolved = resolveExecutable(override, override);
      if (resolved) {
        const isBundled = resolved.includes("WorkBuddy.app");
        if (isBundled) {
          const nodeBin = this.resolveBundledNode();
          return {
            command: nodeBin,
            prefixArgs: [resolved],
            displayPath: resolved,
            isBundledWorkBuddy: true,
          };
        }
        return {
          command: resolved,
          prefixArgs: [],
          displayPath: resolved,
          isBundledWorkBuddy: false,
        };
      }
    }

    // Prefer standalone `codebuddy` / `cbc` if installed globally
    const standalone =
      resolveExecutable("codebuddy", "") || resolveExecutable("cbc", "");
    if (standalone) {
      return {
        command: standalone,
        prefixArgs: [],
        displayPath: standalone,
        isBundledWorkBuddy: false,
      };
    }

    // Auto-detect WorkBuddy.app / Windows WorkBuddy bundled CodeBuddy CLI
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const appCandidates =
      process.platform === "win32"
        ? [
            path.join(
              localAppData,
              "Programs",
              "WorkBuddy",
              "resources",
              "app.asar.unpacked",
              "cli",
              "bin",
              "codebuddy"
            ),
            path.join(
              programFiles,
              "WorkBuddy",
              "resources",
              "app.asar.unpacked",
              "cli",
              "bin",
              "codebuddy"
            ),
          ]
        : [
            "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
            path.join(
              os.homedir(),
              "Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy"
            ),
          ];
    for (const cliPath of appCandidates) {
      if (fs.existsSync(cliPath)) {
        const nodeBin = this.resolveBundledNode();
        return {
          command: nodeBin,
          prefixArgs: [cliPath],
          displayPath: cliPath,
          isBundledWorkBuddy: true,
        };
      }
    }

    return null;
  }

  private resolveBundledNode(): string {
    const versionsDir = path.join(
      this.workbuddyHome(),
      "binaries",
      "node",
      "versions"
    );
    if (fs.existsSync(versionsDir)) {
      try {
        const entries = fs
          .readdirSync(versionsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith("."))
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const v of entries) {
          const candidates =
            process.platform === "win32"
              ? [
                  path.join(versionsDir, v, "node.exe"),
                  path.join(versionsDir, v, "bin", "node.exe"),
                ]
              : [path.join(versionsDir, v, "bin", "node")];
          for (const candidate of candidates) {
            if (fs.existsSync(candidate)) return candidate;
          }
        }
      } catch {
        // fall back to PATH node
      }
    }
    return resolveExecutable("node", "") || "node";
  }

  private buildEnv(spec: WorkBuddyLaunchSpec): NodeJS.ProcessEnv {
    const wbHome = this.workbuddyHome();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
    };
    if (spec.isBundledWorkBuddy) {
      env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = "1";
      env.CODEBUDDY_CONFIG_DIR = wbHome;
      env.WORKBUDDY_CONFIG_DIR = wbHome;
    }
    if (this.getExtraEnv) {
      Object.assign(env, this.getExtraEnv());
    }
    return env;
  }

  async detectRuntime(): Promise<RuntimeStatus> {
    await hydrateLoginShellPath();
    const spec = this.resolveLaunchSpec();
    if (!spec) {
      return {
        provider: "workbuddy",
        available: false,
        error:
          "未找到 WorkBuddy.app 内置 CLI 或 codebuddy，请在设置中指定路径或安装 WorkBuddy / CodeBuddy CLI。",
      };
    }

    const ver = await runQuickCommand(
      spec.command,
      [...spec.prefixArgs, "--version"],
      8000
    );

    const wbHome = this.workbuddyHome();
    const hasApiKey = Boolean(process.env.CODEBUDDY_API_KEY);
    const hasCustomModels = hasConfiguredCustomModels(
      path.join(wbHome, "models.json")
    );
    const hasDesktopAuth = fs.existsSync(
      path.join(wbHome, "auth", "workbuddy-desktop.info")
    );

    const authHint = hasApiKey
      ? "CODEBUDDY_API_KEY (stream-json)"
      : hasCustomModels
        ? "~/.workbuddy/models.json 自定义模型 (stream-json)"
        : hasDesktopAuth
          ? `${spec.isBundledWorkBuddy ? "WorkBuddy.app 内置 CLI" : "CodeBuddy CLI"}（独立调用需 CODEBUDDY_API_KEY、/login 或 models.json）`
          : "需配置 CODEBUDDY_API_KEY、/login 或 ~/.workbuddy/models.json";

    return {
      provider: "workbuddy",
      available: ver.exitCode === 0,
      executablePath: spec.displayPath,
      version: ver.stdout.trim() || ver.stderr.trim() || "workbuddy",
      authHint,
      error:
        ver.exitCode === 0
          ? undefined
          : ver.stderr.trim() || "workbuddy --version 执行失败",
    };
  }

  async listExternalThreads(limit = 80): Promise<ExternalThreadSummary[]> {
    const safeLimit = Math.max(1, Math.min(300, limit));
    const jsonlIndex = this.buildProjectJsonlIndex();
    const seen = new Set<string>();
    const results: ExternalThreadSummary[] = [];

    // 1. Query ~/.workbuddy/workbuddy.db sessions table
    const dbPath = path.join(this.workbuddyHome(), "workbuddy.db");
    if (fs.existsSync(dbPath)) {
      const rows = await querySqliteJson<WorkBuddySessionRow>(
        dbPath,
        `SELECT id, title, custom_title, cwd, status, updated_at, model
         FROM sessions
         WHERE deleted_at IS NULL
           AND COALESCE(is_background_automation, 0) = 0
         ORDER BY updated_at DESC
         LIMIT ${safeLimit};`
      );
      for (const r of rows) {
        if (!r.id || seen.has(r.id)) continue;
        seen.add(r.id);
        const jsonlPath = jsonlIndex.get(r.id);
        this.sessionCache.set(r.id, {
          sessionId: r.id,
          jsonlPath,
          cwd: r.cwd || undefined,
        });
        const rawTitle = (r.custom_title || r.title || "").trim();
        if (!rawTitle) continue;
        const cleanTitle = stripEnvelopePrefix(rawTitle).replace(/\s+/g, " ");
        const updatedAt =
          typeof r.updated_at === "number"
            ? r.updated_at > 1e12
              ? r.updated_at
              : r.updated_at * 1000
            : Date.now();
        results.push({
          provider: "workbuddy",
          externalId: r.id,
          title: cleanTitle.slice(0, 80),
          preview: cleanTitle.slice(0, 140),
          updatedAt,
          transcriptPath: jsonlPath,
        });
      }
    }

    // 2. Include any CLI-created JSONL sessions not yet in workbuddy.db
    for (const [sid, jsonlPath] of jsonlIndex.entries()) {
      if (seen.has(sid) || results.length >= safeLimit) continue;
      seen.add(sid);
      try {
        const st = fs.statSync(jsonlPath);
        if (st.size < 20) continue;
        const info = inspectWorkBuddyJsonlSummary(jsonlPath, st.size);
        this.sessionCache.set(sid, {
          sessionId: sid,
          jsonlPath,
          cwd: info.cwd,
        });
        const cleanTitle = stripEnvelopePrefix(info.title || info.firstUser || "")
          .replace(/\s+/g, " ")
          .trim();
        if (!cleanTitle) continue;
        results.push({
          provider: "workbuddy",
          externalId: sid,
          title: cleanTitle.slice(0, 80),
          preview: cleanTitle.slice(0, 140),
          updatedAt: st.mtimeMs,
          transcriptPath: jsonlPath,
        });
      } catch {
        continue;
      }
    }

    return results
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, safeLimit);
  }

  async fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit = 40
  ): Promise<ExternalTurn[]> {
    const jsonlPath =
      (summary.transcriptPath && fs.existsSync(summary.transcriptPath)
        ? summary.transcriptPath
        : this.findSessionMeta(summary.externalId)?.jsonlPath) || "";
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return [];

    const raw = fs.readFileSync(jsonlPath, "utf8");
    const allTurns = parseWorkBuddyJsonlTurns(raw);

    if (afterTurnId) {
      const idx = allTurns.findIndex((t) => t.id === afterTurnId);
      if (idx !== -1) {
        return allTurns.slice(idx + 1, idx + 1 + limit);
      }
    }

    return allTurns.slice(-limit);
  }

  async hasLocalThread(threadId: string): Promise<boolean> {
    if (!threadId) return false;
    const meta = this.findSessionMeta(threadId);
    if (meta?.jsonlPath && fs.existsSync(meta.jsonlPath)) return true;
    const dbPath = path.join(this.workbuddyHome(), "workbuddy.db");
    if (!fs.existsSync(dbPath)) return false;
    const safeId = threadId.replace(/'/g, "''");
    const rows = await querySqliteJson<{ id?: string }>(
      dbPath,
      `SELECT id FROM sessions WHERE id = '${safeId}' AND deleted_at IS NULL LIMIT 1;`
    );
    return rows.length > 0;
  }

  async detectExternalRun(threadId: string): Promise<ExternalRunInfo | null> {
    if (!threadId) return null;
    const dbPath = path.join(this.workbuddyHome(), "workbuddy.db");
    if (fs.existsSync(dbPath)) {
      const safeId = threadId.replace(/'/g, "''");
      const rows = await querySqliteJson<{ status?: string; updated_at?: number }>(
        dbPath,
        `SELECT status, updated_at FROM sessions WHERE id = '${safeId}' AND deleted_at IS NULL LIMIT 1;`
      );
      const row = rows[0];
      const st = String(row?.status ?? "").toLowerCase();
      if (st === "running" || st === "in_progress" || st === "streaming") {
        const ts =
          typeof row?.updated_at === "number"
            ? row.updated_at > 1e12
              ? row.updated_at
              : row.updated_at * 1000
            : Date.now();
        if (Date.now() - ts < 10 * 60 * 1000) {
          return {
            provider: "workbuddy",
            threadId,
            stage: "thinking",
            statusText: "WorkBuddy 外部运行中...",
            lastActivityAt: ts,
          };
        }
      }
    }
    return null;
  }

  async sendTurn(request: SendTurnRequest): Promise<SendTurnResult> {
    await hydrateLoginShellPath();
    const spec = this.resolveLaunchSpec();
    if (!spec) {
      throw new Error("未找到 WorkBuddy / CodeBuddy CLI，请检查设置中的路径配置。");
    }

    const startedAt = Date.now();
    let activeSessionId = request.threadId?.trim() || "";
    let currentPrompt = request.prompt;
    let currentImages = request.images ?? [];
    const allToolsUsed: string[] = [];

    const state: {
      steerPending: { prompt: string; images?: ImageAttachment[] } | null;
      currentChild: ReturnType<typeof spawn> | null;
      steerInterrupting: boolean;
      userAborted: boolean;
    } = {
      steerPending: null,
      currentChild: null,
      steerInterrupting: false,
      userAborted: false,
    };

    const onOuterAbort = () => {
      state.userAborted = true;
      if (state.currentChild && !state.currentChild.killed) {
        try {
          state.currentChild.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    };
    if (request.signal) {
      if (request.signal.aborted) {
        throw new Error("任务已被用户中止");
      }
      request.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    request.onSteerReady?.({
      mode: "cancel-and-resend",
      steer: async (steerText: string, images?: ImageAttachment[]) => {
        if (state.userAborted) return { mode: "cancel-and-resend", accepted: false };
        if (state.steerPending) {
          state.steerPending = {
            prompt: `${state.steerPending.prompt}\n\n${steerText}`,
            images: [...(state.steerPending.images ?? []), ...(images ?? [])],
          };
        } else {
          state.steerPending = { prompt: steerText, images };
        }
        state.steerInterrupting = true;
        request.onProgress?.({
          stage: "thinking",
          message: "收到中途纠偏，正在同会话转向新指令...",
        });
        if (state.currentChild && !state.currentChild.killed) {
          try {
            state.currentChild.kill("SIGINT");
          } catch {
            // ignore
          }
          setTimeout(() => {
            if (state.currentChild && !state.currentChild.killed && state.steerInterrupting) {
              try {
                state.currentChild.kill("SIGTERM");
              } catch {
                // ignore
              }
            }
          }, 1500);
        }
        return { mode: "cancel-and-resend", accepted: true };
      },
    });

    try {
      while (true) {
        if (state.userAborted) {
          throw new Error("任务已被用户中止");
        }

        state.steerInterrupting = false;
        const meta = activeSessionId
          ? this.findSessionMeta(activeSessionId)
          : null;
        const spawnCwd =
          meta?.cwd && fs.existsSync(meta.cwd) ? meta.cwd : request.cwd;

        const args = [
          ...spec.prefixArgs,
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "-y",
          "--permission-mode",
          "bypassPermissions",
        ];

        if (request.vaultPath && fs.existsSync(request.vaultPath)) {
          args.push("--add-dir", request.vaultPath);
        }
        if (activeSessionId) {
          args.push("--resume", activeSessionId);
        }
        if (request.model) {
          args.push("--model", request.model);
        }

        request.onProgress?.({
          stage: "starting",
          message: activeSessionId
            ? "正在通过 WorkBuddy 续接会话..."
            : "正在通过 WorkBuddy 启动新会话...",
        });

        const env = this.buildEnv(spec);
        const runResult = await this.executeSingleStreamTurn({
          command: spec.command,
          args,
          cwd: spawnCwd,
          env,
          prompt: currentPrompt,
          images: currentImages,
          onChild: (child) => {
            state.currentChild = child;
          },
          onSessionId: (sid) => {
            if (sid) activeSessionId = sid;
          },
          onProgress: request.onProgress,
        });
        state.currentChild = null;

        for (const t of runResult.toolsUsed) {
          if (!allToolsUsed.includes(t)) allToolsUsed.push(t);
        }
        if (runResult.sessionId) {
          activeSessionId = runResult.sessionId;
        }

        if (state.userAborted) {
          throw new Error("任务已被用户中止");
        }

        if (state.steerPending) {
          const next = state.steerPending;
          state.steerPending = null;
          currentPrompt = `[Mid-turn Steering from @me]\n${next.prompt}`;
          currentImages = next.images ?? [];
          continue;
        }

        if (runResult.error) {
          if (/Authentication required/i.test(runResult.error)) {
            throw new Error(
              "WorkBuddy CLI 未鉴权（Authentication required）：请配置 CODEBUDDY_API_KEY、运行 codebuddy 登录，或在 ~/.workbuddy/models.json 配置自定义模型并在设置中指定默认模型。"
            );
          }
          throw new Error(runResult.error);
        }

        const replyText = runResult.replyText.trim();
        if (!replyText) {
          throw new Error("WorkBuddy 未返回有效回复文本");
        }

        return {
          threadId: activeSessionId,
          replyText,
          turnId: runResult.turnId,
          durationMs: Date.now() - startedAt,
          toolsUsed: allToolsUsed,
          model: runResult.model || request.model,
        };
      }
    } finally {
      request.signal?.removeEventListener("abort", onOuterAbort);
      if (state.currentChild && !state.currentChild.killed) {
        try {
          state.currentChild.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
  }

  private executeSingleStreamTurn(opts: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    prompt: string;
    images: ImageAttachment[];
    onChild: (child: ReturnType<typeof spawn>) => void;
    onSessionId: (sid: string) => void;
    onProgress?: SendTurnRequest["onProgress"];
  }): Promise<{
    sessionId: string;
    replyText: string;
    turnId?: string;
    model?: string;
    toolsUsed: string[];
    error?: string;
  }> {
    return new Promise((resolve) => {
      const child = spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: needsWindowsShell(opts.command),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      opts.onChild(child);

      let stdoutBuf = "";
      let stderrBuf = "";
      let sessionId = "";
      let model = "";
      let turnId: string | undefined;
      let resultText = "";
      const assistantTexts: string[] = [];
      const toolsUsed: string[] = [];
      let errorMsg: string | undefined;
      let stepCount = 0;

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        if (typeof obj.session_id === "string" && obj.session_id) {
          sessionId = obj.session_id;
          opts.onSessionId(sessionId);
        }

        const type = String(obj.type ?? "");
        if (type === "system" && obj.subtype === "init") {
          if (typeof obj.model === "string") model = obj.model;
          opts.onProgress?.({
            stage: "thinking",
            message: "WorkBuddy 已就绪，正在思考...",
          });
          return;
        }

        if (type === "assistant") {
          const msg = obj.message as Record<string, unknown> | undefined;
          if (msg && typeof msg.model === "string" && !model) {
            model = msg.model;
          }
          if (typeof obj.uuid === "string") {
            turnId = `wb_${obj.uuid}`;
          }
          const content = Array.isArray(msg?.content) ? msg!.content : [];
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.name === "string") {
              stepCount++;
              toolsUsed.push(b.name);
              opts.onProgress?.({
                stage: "tool",
                toolName: b.name,
                message: `第 ${stepCount} 步 · ${b.name}`,
              });
            } else if (
              b.type === "text" &&
              typeof b.text === "string" &&
              b.text.trim()
            ) {
              assistantTexts.push(b.text);
              opts.onProgress?.({
                stage: "streaming",
                message: "WorkBuddy 正在生成回复...",
              });
            }
          }
          return;
        }

        if (type === "result") {
          const isErr = Boolean(obj.is_error);
          if (typeof obj.result === "string" && obj.result.trim()) {
            resultText = obj.result.trim();
          }
          if (isErr) {
            const errs = Array.isArray(obj.errors)
              ? obj.errors.map((e) => String(e)).join("；")
              : "";
            errorMsg = errs || resultText || "WorkBuddy 执行失败";
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const l of lines) handleLine(l);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        resolve({
          sessionId,
          replyText: "",
          toolsUsed,
          error: `启动 WorkBuddy CLI 失败：${err.message}`,
        });
      });

      child.on("close", (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        const finalReply = resultText || assistantTexts.join("\n\n").trim();
        if (!errorMsg && code !== 0 && !finalReply) {
          errorMsg = stderrBuf.trim() || `WorkBuddy CLI 异常退出 (code=${code})`;
        }
        resolve({
          sessionId,
          replyText: finalReply,
          turnId,
          model,
          toolsUsed,
          error: errorMsg,
        });
      });

      const contentBlocks: Array<Record<string, unknown>> = [
        { type: "text", text: opts.prompt },
      ];
      for (const img of opts.images) {
        const encoded = encodeImageBlock(img);
        if (encoded) contentBlocks.push(encoded);
      }
      const userFrame = {
        type: "user",
        message: {
          role: "user",
          content: contentBlocks,
        },
      };
      try {
        child.stdin.write(JSON.stringify(userFrame) + "\n");
        child.stdin.end();
      } catch {
        // ignore early exit
      }
    });
  }

  private buildProjectJsonlIndex(): Map<string, string> {
    const map = new Map<string, string>();
    const roots = [
      path.join(this.workbuddyHome(), "projects"),
      path.join(os.homedir(), ".codebuddy", "projects"),
    ];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let dirs: fs.Dirent[];
      try {
        dirs = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const dirPath = path.join(root, d.name);
        let files: fs.Dirent[];
        try {
          files = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
          const sid = f.name.slice(0, -6);
          if (sid && !map.has(sid)) {
            map.set(sid, path.join(dirPath, f.name));
          }
        }
      }
    }
    return map;
  }

  private findSessionMeta(sessionId: string): WorkBuddySessionMeta | null {
    const cached = this.sessionCache.get(sessionId);
    if (cached && (!cached.jsonlPath || fs.existsSync(cached.jsonlPath))) {
      return cached;
    }
    const index = this.buildProjectJsonlIndex();
    const jsonlPath = index.get(sessionId);
    if (!jsonlPath) return null;
    const st = fs.statSync(jsonlPath);
    const info = inspectWorkBuddyJsonlSummary(jsonlPath, st.size);
    const meta: WorkBuddySessionMeta = {
      sessionId,
      jsonlPath,
      cwd: info.cwd,
    };
    this.sessionCache.set(sessionId, meta);
    return meta;
  }
}

export function parseWorkBuddyJsonlTurns(raw: string): ExternalTurn[] {
  const lines = raw.split(/\r?\n/);
  const turns: ExternalTurn[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(obj.type ?? "");
    let role: "user" | "assistant" | null = null;
    let contentSource: unknown;

    if (type === "message") {
      if (obj.role === "user" || obj.role === "assistant") {
        role = obj.role;
        contentSource = obj.content;
      }
    } else if (type === "user" || type === "assistant") {
      if (obj.isSidechain || obj.isMeta) continue;
      role = type;
      const msg = obj.message as Record<string, unknown> | undefined;
      contentSource = msg?.content;
    } else {
      continue;
    }

    if (!role) continue;
    const text = extractWorkBuddyContentText(contentSource);
    if (!text) continue;

    const cleaned = stripEnvelopePrefix(text);
    if (!cleaned) continue;

    const tsNum = typeof obj.timestamp === "number" ? obj.timestamp : undefined;
    const tsStr = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    const timestamp = tsNum
      ? formatTimestamp(new Date(tsNum))
      : tsStr
        ? formatTimestamp(new Date(tsStr))
        : undefined;

    const id =
      typeof obj.id === "string" && obj.id
        ? `wb_${obj.id}`
        : typeof obj.uuid === "string" && obj.uuid
          ? `wb_${obj.uuid}`
          : `wb_line_${i}`;

    turns.push({ id, role, text: cleaned, timestamp });
  }

  return turns;
}

function extractWorkBuddyContentText(content: unknown): string {
  if (typeof content === "string") {
    return cleanWorkBuddyText(content);
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    if (
      (b.type === "input_text" || b.type === "output_text" || b.type === "text") &&
      typeof b.text === "string"
    ) {
      const cleaned = cleanWorkBuddyText(b.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n").trim();
}

function cleanWorkBuddyText(raw: string): string {
  let s = raw
    .replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, "")
    .trim();
  const uq = /<user_query>([\s\S]*?)<\/user_query>/i.exec(s);
  if (uq) {
    s = uq[1].trim();
  }
  return s;
}

function inspectWorkBuddyJsonlSummary(
  jsonlPath: string,
  fileSize: number
): { title?: string; firstUser?: string; cwd?: string } {
  let fd: number | null = null;
  let headText = "";
  try {
    fd = fs.openSync(jsonlPath, "r");
    const len = Math.min(fileSize, 48 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    headText = buf.toString("utf8");
  } catch {
    return {};
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  let title: string | undefined;
  let firstUser: string | undefined;
  let cwd: string | undefined;

  for (const line of headText.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || !s.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(s) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!cwd && typeof obj.cwd === "string" && obj.cwd) {
      cwd = obj.cwd;
    }
    if (obj.type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      title = obj.aiTitle.trim();
    } else if (obj.type === "message" && obj.role === "user" && !firstUser) {
      const txt = extractWorkBuddyContentText(obj.content);
      if (txt) firstUser = txt;
    }
  }
  return { title, firstUser, cwd };
}

function hasConfiguredCustomModels(modelsJsonPath: string): boolean {
  if (!fs.existsSync(modelsJsonPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsJsonPath, "utf8")) as unknown;
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      return Array.isArray(rec.models) && rec.models.length > 0;
    }
  } catch {
    // ignore
  }
  return false;
}

function stripEnvelopePrefix(text: string): string {
  const marker = "[Message from ";
  const idx = text.indexOf(marker);
  if (idx !== -1) {
    const nl = text.indexOf("\n", idx);
    if (nl !== -1) {
      return text.slice(nl + 1).trim();
    }
  }
  const steerRe = /^\[Mid-turn Steering from [^\]]+\]\s*/i;
  if (steerRe.test(text)) {
    return text.replace(steerRe, "").trim();
  }
  return text.trim();
}

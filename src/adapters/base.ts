import { spawn, execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

let cachedShellPath: string | null = null;

/**
 * Builds an augmented PATH that works reliably inside macOS/Linux/Windows GUI Electron apps
 * (such as Obsidian.app launched from Finder/Spotlight where ~/.zshrc NVM/Homebrew paths are missing).
 */
export function buildAugmentedPath(basePath = process.env.PATH ?? ""): string {
  const home = os.homedir();
  const candidates: string[] = [];

  if (cachedShellPath) {
    candidates.push(...cachedShellPath.split(path.delimiter));
  }

  // Standard user & Homebrew locations
  candidates.push(
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".bun", "bin"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"
  );

  // Discover latest NVM node bin directories on macOS/Linux
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    if (fs.existsSync(nvmDir)) {
      const versions = fs
        .readdirSync(nvmDir)
        .filter((v) => v.startsWith("v"))
        .sort()
        .reverse();
      for (const v of versions) {
        candidates.push(path.join(nvmDir, v, "bin"));
      }
    }
  } catch {
    // Ignore permission errors
  }

  const existing = basePath ? basePath.split(path.delimiter) : [];
  const merged = new Set<string>();
  for (const p of [...existing, ...candidates]) {
    if (p && p.trim()) merged.add(p.trim());
  }
  return Array.from(merged).join(path.delimiter);
}

/**
 * Resolves login shell PATH once on macOS/Linux to discover user-installed CLI tools.
 */
export async function hydrateLoginShellPath(): Promise<void> {
  if (cachedShellPath !== null || process.platform === "win32") return;
  const shell = process.env.SHELL || "/bin/zsh";
  cachedShellPath = await new Promise<string>((resolve) => {
    execFile(
      shell,
      ["-lc", "printf %s \"$PATH\""],
      { timeout: 3000 },
      (err, stdout) => {
        resolve(err ? "" : stdout.trim());
      }
    );
  });
}

/**
 * Finds an executable either via explicit override path or by searching augmented PATH.
 */
export function resolveExecutable(
  binaryName: string,
  overridePath?: string
): string | null {
  if (overridePath && overridePath.trim()) {
    const expanded = expandHome(overridePath.trim());
    if (isExecutableFile(expanded)) return expanded;
  }

  const searchPath = buildAugmentedPath();
  const dirs = searchPath.split(path.delimiter);
  const exts =
    process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, binaryName + ext);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

export function expandHome(filePath: string): string {
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface RunCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runQuickCommand(
  executable: string,
  args: string[],
  timeoutMs = 8000
): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
    };
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve({ exitCode: -1, stdout, stderr: stderr + "\nCommand timed out" });
      }
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: -1, stdout, stderr: err.message });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, stdout, stderr });
      }
    });
  });
}

/**
 * Runs a read-only SQLite query using the system `sqlite3` CLI (`-json`),
 * avoiding native C++ addon ABI mismatches inside Obsidian's Electron runtime.
 */
export async function querySqliteJson<T = Record<string, unknown>>(
  dbPath: string,
  sql: string,
  timeoutMs = 5000
): Promise<T[]> {
  if (!fs.existsSync(dbPath)) return [];
  const sqliteBin = resolveExecutable("sqlite3");
  if (!sqliteBin) return [];

  // Read-only URI mode + short busy timeout so we never lock Codex/Antigravity DBs
  const uri = `file:${dbPath}?mode=ro`;
  const res = await runQuickCommand(
    sqliteBin,
    ["-json", "-cmd", ".timeout 1500", uri, sql],
    timeoutMs
  );
  if (res.exitCode !== 0 || !res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export interface StreamProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export function spawnLineStream(
  opts: StreamProcessOptions
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: buildAugmentedPath(),
      LANG: process.env.LANG || "en_US.UTF-8",
    };

    const child = spawn(opts.executable, opts.args, {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let stderrFull = "";
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    };

    const terminateChild = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }, 1500);
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      reject(new Error("已手动取消执行"));
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const idleTimeoutMs = opts.timeoutMs ?? 300_000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        terminateChild();
        reject(
          new Error(`长时间无响应超时（超过 ${Math.round(idleTimeoutMs / 1000)} 秒无新事件）`)
        );
      }, idleTimeoutMs);
    };
    resetIdleTimer();

    child.stdout.on("data", (chunk: Buffer) => {
      resetIdleTimer();
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) opts.onStdoutLine?.(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      resetIdleTimer();
      const s = chunk.toString("utf8");
      stderrFull += s;
      stderrBuf += s;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) opts.onStderrLine?.(line);
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stdoutBuf.trim()) opts.onStdoutLine?.(stdoutBuf);
      if (stderrBuf.trim()) opts.onStderrLine?.(stderrBuf);
      resolve({ exitCode: code ?? -1, stderr: stderrFull });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, "utf8");
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

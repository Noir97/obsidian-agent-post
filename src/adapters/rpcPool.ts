import { ChildProcessWithoutNullStreams, spawn } from "child_process";

export interface JsonRpcHandlers {
  onMessage: (line: string) => void;
  onStderr?: (chunk: string) => void;
  onClose?: (code: number | null) => void;
  onError?: (err: Error) => void;
}

export interface WarmRpcWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly poolKey: string;
  alive: boolean;
  send: (msg: Record<string, unknown>) => void;
  setHandlers: (handlers: JsonRpcHandlers | null) => void;
  kill: () => void;
}

interface IdleEntry {
  worker: WarmRpcWorker;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight idle-worker pool for stateful NDJSON stdio servers (`agy acp --stdio`,
 * `codex app-server --stdio`).
 *
 * - Idle workers are popped exclusively while a turn is active, so concurrent turns
 *   never block each other (a second concurrent run spawns its own worker cleanly).
 * - Returned workers stay warm for `idleTtlMs` (default 5 min), eliminating 3–5s cold
 *   startups and cold-start model-catalog races on subsequent turns.
 * - `disposeAll()` kills every pooled worker cleanly on plugin unload.
 */
export class WarmJsonRpcPool {
  private idleByKey = new Map<string, IdleEntry[]>();
  private allWorkers = new Set<WarmRpcWorker>();

  constructor(
    private readonly idleTtlMs = 5 * 60 * 1000,
    private readonly maxIdlePerKey = 2
  ) {}

  async acquire(opts: {
    poolKey: string;
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell?: boolean;
    initialize: (worker: WarmRpcWorker) => Promise<void>;
  }): Promise<{ worker: WarmRpcWorker; reused: boolean }> {
    const bucket = this.idleByKey.get(opts.poolKey);
    while (bucket && bucket.length > 0) {
      const entry = bucket.pop()!;
      clearTimeout(entry.timer);
      if (bucket.length === 0) {
        this.idleByKey.delete(opts.poolKey);
      }
      if (entry.worker.alive && !entry.worker.child.killed && entry.worker.child.stdin.writable) {
        return { worker: entry.worker, reused: true };
      }
      this.discard(entry.worker);
    }

    const worker = this.spawnWorker(
      opts.poolKey,
      opts.command,
      opts.args,
      opts.cwd,
      opts.env,
      opts.shell
    );
    try {
      await opts.initialize(worker);
      return { worker, reused: false };
    } catch (err) {
      this.discard(worker);
      throw err;
    }
  }

  release(worker: WarmRpcWorker): void {
    worker.setHandlers(null);
    if (!worker.alive || worker.child.killed || !worker.child.stdin.writable) {
      this.discard(worker);
      return;
    }
    const bucket = this.idleByKey.get(worker.poolKey) ?? [];
    if (bucket.length >= this.maxIdlePerKey) {
      this.discard(worker);
      return;
    }
    const timer = setTimeout(() => {
      this.removeFromIdle(worker);
      this.discard(worker);
    }, this.idleTtlMs);
    if (typeof timer.unref === "function") timer.unref();
    bucket.push({ worker, timer });
    this.idleByKey.set(worker.poolKey, bucket);
  }

  discard(worker: WarmRpcWorker): void {
    this.removeFromIdle(worker);
    this.allWorkers.delete(worker);
    worker.setHandlers(null);
    worker.kill();
  }

  disposeAll(): void {
    for (const bucket of this.idleByKey.values()) {
      for (const entry of bucket) {
        clearTimeout(entry.timer);
      }
    }
    this.idleByKey.clear();
    for (const worker of Array.from(this.allWorkers)) {
      worker.setHandlers(null);
      worker.kill();
    }
    this.allWorkers.clear();
  }

  getIdleCount(poolKey?: string): number {
    if (poolKey) return this.idleByKey.get(poolKey)?.length ?? 0;
    let total = 0;
    for (const b of this.idleByKey.values()) total += b.length;
    return total;
  }

  private removeFromIdle(worker: WarmRpcWorker): void {
    const bucket = this.idleByKey.get(worker.poolKey);
    if (!bucket) return;
    const idx = bucket.findIndex((e) => e.worker === worker);
    if (idx !== -1) {
      clearTimeout(bucket[idx].timer);
      bucket.splice(idx, 1);
      if (bucket.length === 0) {
        this.idleByKey.delete(worker.poolKey);
      }
    }
  }

  private spawnWorker(
    poolKey: string,
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    shell?: boolean
  ): WarmRpcWorker {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: Boolean(shell),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let handlers: JsonRpcHandlers | null = null;

    const worker: WarmRpcWorker = {
      child,
      poolKey,
      alive: true,
      send: (msg) => {
        if (worker.alive && !child.killed && child.stdin.writable) {
          child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
        }
      },
      setHandlers: (next) => {
        handlers = next;
      },
      kill: () => {
        worker.alive = false;
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          if (!child.killed) {
            child.kill("SIGTERM");
            const forceTimer = setTimeout(() => {
              try {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
              } catch {
                // already exited
              }
            }, 1200);
            if (typeof forceTimer.unref === "function") forceTimer.unref();
          }
        } catch {
          // ignore
        }
      },
    };

    this.allWorkers.add(worker);

    child.stdin.on("error", (err) => {
      worker.alive = false;
      handlers?.onError?.(err);
    });
    // JSON lines may split a multibyte character across pipe reads.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const ln of lines) {
        if (ln.trim()) handlers?.onMessage(ln);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      handlers?.onStderr?.(chunk.toString("utf8"));
    });

    child.on("error", (err) => {
      worker.alive = false;
      this.removeFromIdle(worker);
      this.allWorkers.delete(worker);
      handlers?.onError?.(err);
    });

    child.on("close", (code) => {
      worker.alive = false;
      if (stdoutBuf.trim()) {
        handlers?.onMessage(stdoutBuf);
        stdoutBuf = "";
      }
      this.removeFromIdle(worker);
      this.allWorkers.delete(worker);
      handlers?.onClose?.(code);
    });

    return worker;
  }
}

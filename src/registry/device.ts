import { randomBytes } from "crypto";
import * as os from "os";
import {
  DeviceRole,
  KnownHostRecord,
  LocalDeviceConfig,
  ReceiptRecord,
} from "../types";

const DEVICE_CONFIG_KEY = "agent-post:device-config:v1";
const RECEIPTS_KEY_PREFIX = "agent-post:receipts:v1:";

export type HostOwnershipDecision =
  | { action: "run"; backfillHost?: boolean }
  | {
      action: "skip";
      reason:
        | "client-only"
        | "remote-host"
        | "missing-local-thread"
        | "not-default-host";
      ownerLabel?: string;
    };

export function getDefaultHostName(): string {
  try {
    const raw = os.hostname().trim().replace(/\.local$/i, "");
    return raw || "Local-PC";
  } catch {
    return "Local-PC";
  }
}

export function getPlatformLabel(): string {
  if (process.platform === "darwin") return "macOS";
  if (process.platform === "win32") return "Windows";
  return "Linux";
}

export function generateShortHostId(): string {
  const prefix =
    process.platform === "darwin"
      ? "mac"
      : process.platform === "win32"
        ? "win"
        : "lin";
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export function createDefaultLocalDeviceConfig(
  legacyOverrides?: {
    codexPath?: string;
    agyPath?: string;
    claudePath?: string;
    workbuddyPath?: string;
  }
): LocalDeviceConfig {
  return {
    hostId: generateShortHostId(),
    hostName: getDefaultHostName(),
    role: "runner",
    codexPath: legacyOverrides?.codexPath ?? "",
    agyPath: legacyOverrides?.agyPath ?? "",
    claudePath: legacyOverrides?.claudePath ?? "",
    workbuddyPath: legacyOverrides?.workbuddyPath ?? "",
  };
}

/**
 * Loads per-machine settings from Electron/browser `localStorage` (NEVER synced by iCloud).
 * Migrates legacy CLI paths from shared `data.json` on first run only.
 */
export function loadLocalDeviceConfig(legacyOverrides?: {
  codexPath?: string;
  agyPath?: string;
  claudePath?: string;
  workbuddyPath?: string;
}): LocalDeviceConfig {
  const fallback = createDefaultLocalDeviceConfig(legacyOverrides);
  if (typeof window === "undefined" || !window.localStorage) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(DEVICE_CONFIG_KEY);
    if (!raw) {
      saveLocalDeviceConfig(fallback);
      return fallback;
    }
    const parsed = JSON.parse(raw) as Partial<LocalDeviceConfig>;
    const merged: LocalDeviceConfig = {
      hostId:
        typeof parsed.hostId === "string" && parsed.hostId.trim()
          ? parsed.hostId.trim()
          : fallback.hostId,
      hostName:
        typeof parsed.hostName === "string" && parsed.hostName.trim()
          ? parsed.hostName.trim()
          : fallback.hostName,
      role: parsed.role === "client" ? "client" : "runner",
      codexPath:
        typeof parsed.codexPath === "string"
          ? parsed.codexPath
          : legacyOverrides?.codexPath ?? "",
      agyPath:
        typeof parsed.agyPath === "string"
          ? parsed.agyPath
          : legacyOverrides?.agyPath ?? "",
      claudePath:
        typeof parsed.claudePath === "string"
          ? parsed.claudePath
          : legacyOverrides?.claudePath ?? "",
      workbuddyPath:
        typeof parsed.workbuddyPath === "string"
          ? parsed.workbuddyPath
          : legacyOverrides?.workbuddyPath ?? "",
    };
    saveLocalDeviceConfig(merged);
    return merged;
  } catch {
    return fallback;
  }
}

export function saveLocalDeviceConfig(cfg: LocalDeviceConfig): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota / sandbox errors
  }
}

export function loadLocalReceipts(
  vaultKey: string,
  legacyFallback?: Record<string, ReceiptRecord>
): Record<string, ReceiptRecord> {
  if (typeof window === "undefined" || !window.localStorage) {
    return { ...(legacyFallback ?? {}) };
  }
  try {
    const raw = window.localStorage.getItem(RECEIPTS_KEY_PREFIX + vaultKey);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, ReceiptRecord>;
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // fall through
  }
  return { ...(legacyFallback ?? {}) };
}

export function saveLocalReceipts(
  vaultKey: string,
  receipts: Record<string, ReceiptRecord>
): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      RECEIPTS_KEY_PREFIX + vaultKey,
      JSON.stringify(receipts)
    );
  } catch {
    // ignore
  }
}

export function toKnownHostRecord(cfg: LocalDeviceConfig): KnownHostRecord {
  return {
    hostId: cfg.hostId,
    hostName: cfg.hostName,
    platform: getPlatformLabel(),
    lastSeenAt: Date.now(),
  };
}

/**
 * Pure deterministic multi-host routing rule:
 * Guarantees that across multiple PCs syncing the same Vault via iCloud/Git/Obsidian Sync,
 * at most ONE machine claims and executes any given thread or new request.
 */
export function evaluateHostOwnership(opts: {
  device: Pick<LocalDeviceConfig, "hostId" | "hostName" | "role">;
  defaultHostId: string;
  knownHosts?: Record<string, KnownHostRecord>;
  targetHostId?: string;
  targetHostName?: string;
  targetThreadId?: string;
  hasLocalThread?: boolean;
}): HostOwnershipDecision {
  const resolveLabel = (id?: string, name?: string): string | undefined => {
    if (name && name.trim()) return name.trim();
    if (id && opts.knownHosts?.[id]?.hostName) {
      return opts.knownHosts[id].hostName;
    }
    return id?.trim() || undefined;
  };

  // 1. Client-only machines NEVER execute CLI runs
  if (opts.device.role === "client") {
    return {
      action: "skip",
      reason: "client-only",
      ownerLabel:
        resolveLabel(opts.targetHostId, opts.targetHostName) ??
        resolveLabel(opts.defaultHostId),
    };
  }

  // 2. Explicit `host_id` match (strictest, survives hostname renames or duplicate hostnames)
  const targetId = opts.targetHostId?.trim();
  if (targetId) {
    if (targetId === opts.device.hostId) {
      return { action: "run" };
    }
    return {
      action: "skip",
      reason: "remote-host",
      ownerLabel: resolveLabel(targetId, opts.targetHostName),
    };
  }

  // 3. Explicit readable `host` name match (e.g., user edited frontmatter manually)
  const targetName = opts.targetHostName?.trim();
  if (targetName) {
    if (targetName.toLowerCase() === opts.device.hostName.trim().toLowerCase()) {
      return { action: "run", backfillHost: true };
    }
    return {
      action: "skip",
      reason: "remote-host",
      ownerLabel: targetName,
    };
  }

  // 4. Legacy bound thread (no `host` / `host_id` yet, but already has a `thread_id`):
  //    ONLY the machine that physically holds `thread_id` on local disk may execute it.
  if (opts.targetThreadId && opts.targetThreadId.trim()) {
    if (opts.hasLocalThread === false) {
      return {
        action: "skip",
        reason: "missing-local-thread",
      };
    }
    return { action: "run", backfillHost: true };
  }

  // 5. Brand-new unassigned thread or built-in `@codex`/`@agy`:
  //    Only the designated Vault `defaultHostId` (or any runner if unset) claims it.
  const defId = opts.defaultHostId?.trim();
  if (!defId || defId === opts.device.hostId) {
    return { action: "run", backfillHost: true };
  }
  return {
    action: "skip",
    reason: "not-default-host",
    ownerLabel: resolveLabel(defId),
  };
}

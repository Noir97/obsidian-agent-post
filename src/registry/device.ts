import {
  KnownHostRecord,
  LocalDeviceConfig,
  ReceiptRecord,
} from "../types";

const DEVICE_CONFIG_KEY = "agent-post:device-config:v1";
const RECEIPTS_KEY_PREFIX = "agent-post:receipts:v1:";
const QUEUE_STATE_KEY_PREFIX = "agent-post:queue:v1:";

export interface DeviceRuntimeHints {
  isMobile?: boolean;
  isIos?: boolean;
  isAndroid?: boolean;
  hostName?: string;
  platform?: string;
  hostPrefix?: string;
}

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

function randomHex4Bytes(): string {
  const bytes = new Uint8Array(4);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 4; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function getDefaultHostName(hints?: DeviceRuntimeHints): string {
  if (hints?.hostName?.trim()) return hints.hostName.trim();
  if (hints?.isMobile) {
    if (hints.isIos) return "iPhone-iPad";
    if (hints.isAndroid) return "Android";
    return "Mobile-Client";
  }
  return "Local-PC";
}

export function getPlatformLabel(hints?: DeviceRuntimeHints): string {
  if (hints?.platform) return hints.platform;
  if (hints?.isMobile) {
    if (hints.isIos) return "iOS";
    if (hints.isAndroid) return "Android";
    return "Mobile";
  }
  if (typeof process !== "undefined" && process.platform) {
    if (process.platform === "darwin") return "macOS";
    if (process.platform === "win32") return "Windows";
    return "Linux";
  }
  return "Desktop";
}

export function generateShortHostId(hints?: DeviceRuntimeHints): string {
  let prefix = hints?.hostPrefix;
  if (!prefix) {
    if (hints?.isMobile) {
      prefix = hints.isIos ? "ios" : hints.isAndroid ? "and" : "mob";
    } else if (typeof process !== "undefined" && process.platform) {
      prefix =
        process.platform === "darwin"
          ? "mac"
          : process.platform === "win32"
            ? "win"
            : "lin";
    } else {
      prefix = "dev";
    }
  }
  return `${prefix}-${randomHex4Bytes()}`;
}

export function createDefaultLocalDeviceConfig(
  legacyOverrides?: {
    codexPath?: string;
    agyPath?: string;
    claudePath?: string;
    workbuddyPath?: string;
    opencodePath?: string;
    dshPath?: string;
    acpCommand?: string;
  },
  hints?: DeviceRuntimeHints
): LocalDeviceConfig {
  return {
    hostId: generateShortHostId(hints),
    hostName: getDefaultHostName(hints),
    role: hints?.isMobile ? "client" : "runner",
    codexPath: legacyOverrides?.codexPath ?? "",
    agyPath: legacyOverrides?.agyPath ?? "",
    claudePath: legacyOverrides?.claudePath ?? "",
    workbuddyPath: legacyOverrides?.workbuddyPath ?? "",
    opencodePath: legacyOverrides?.opencodePath ?? "",
    dshPath: legacyOverrides?.dshPath ?? "",
    acpCommand: legacyOverrides?.acpCommand ?? "",
  };
}

/**
 * Loads per-machine settings from Electron/WebView `localStorage` (NEVER synced by iCloud).
 * On Obsidian Mobile (`hints.isMobile === true`), role is strictly enforced as `"client"`.
 */
export function loadLocalDeviceConfig(
  legacyOverrides?: {
    codexPath?: string;
    agyPath?: string;
    claudePath?: string;
    workbuddyPath?: string;
    opencodePath?: string;
    dshPath?: string;
    acpCommand?: string;
  },
  hints?: DeviceRuntimeHints
): LocalDeviceConfig {
  const fallback = createDefaultLocalDeviceConfig(legacyOverrides, hints);
  if (typeof window === "undefined" || !window.localStorage) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(DEVICE_CONFIG_KEY);
    if (!raw) {
      // Never pollute shared/empty localStorage with ephemeral Mobile / `dev:mobile` defaults;
      // keep effective runtime role = "client" in memory without persisting it over Desktop config.
      if (!hints?.isMobile) {
        saveLocalDeviceConfig(fallback);
      }
      return fallback;
    }
    const parsed = JSON.parse(raw) as Partial<LocalDeviceConfig>;
    const persistedRole = parsed.role === "client" ? "client" : "runner";
    const merged: LocalDeviceConfig = {
      hostId:
        typeof parsed.hostId === "string" && parsed.hostId.trim()
          ? parsed.hostId.trim()
          : fallback.hostId,
      hostName:
        typeof parsed.hostName === "string" && parsed.hostName.trim()
          ? parsed.hostName.trim()
          : fallback.hostName,
      role: persistedRole,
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
      opencodePath:
        typeof parsed.opencodePath === "string"
          ? parsed.opencodePath
          : legacyOverrides?.opencodePath ?? "",
      dshPath:
        typeof parsed.dshPath === "string"
          ? parsed.dshPath
          : legacyOverrides?.dshPath ?? "",
      acpCommand:
        typeof parsed.acpCommand === "string"
          ? parsed.acpCommand
          : legacyOverrides?.acpCommand ?? "",
    };
    // Never overwrite Desktop `localStorage` role when Obsidian runs in Mobile / `dev:mobile` mode.
    if (!hints?.isMobile) {
      saveLocalDeviceConfig(merged);
    }
    return hints?.isMobile ? { ...merged, role: "client" } : merged;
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

export function loadLocalQueueState<T>(vaultKey: string): T | null {
  if (typeof window === "undefined" || !window.localStorage) {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(QUEUE_STATE_KEY_PREFIX + vaultKey);
    if (raw) {
      const parsed = JSON.parse(raw) as T;
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // ignore corrupted storage
  }
  return null;
}

export function saveLocalQueueState<T>(vaultKey: string, state: T): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  // Intentionally do NOT swallow QuotaExceededError or write failures:
  // QueueStore must fail closed and abort before invoking external Adapters if
  // durable write-ahead persistence cannot be guaranteed.
  window.localStorage.setItem(
    QUEUE_STATE_KEY_PREFIX + vaultKey,
    JSON.stringify(state)
  );
}

export function toKnownHostRecord(
  cfg: LocalDeviceConfig,
  hints?: DeviceRuntimeHints
): KnownHostRecord {
  return {
    hostId: cfg.hostId,
    hostName: cfg.hostName,
    platform: getPlatformLabel(hints),
    lastSeenAt: Date.now(),
  };
}

/**
 * Pure deterministic multi-host routing rule:
 * Guarantees that across multiple PCs and mobile devices syncing the same Vault via iCloud/Git/Obsidian Sync,
 * at most ONE desktop runner machine claims and executes any given thread or new request.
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

  // 1. Client-only machines (including Mobile clients) NEVER execute CLI runs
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

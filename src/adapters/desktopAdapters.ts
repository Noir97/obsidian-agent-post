import * as os from "os";
import { AgentAdapter, LocalDeviceConfig, ProviderId } from "../types";
import { CodexAdapter } from "./codex";
import { AgyAdapter } from "./agy";
import { ClaudeAdapter } from "./claude";
import { WorkBuddyAdapter } from "./workbuddy";
import { OpenCodeAdapter } from "./opencode";
import { DshAdapter } from "./dsh";
import { CustomAcpAdapter } from "./acp";

export interface DesktopAdaptersBundle {
  adapters: Record<ProviderId, AgentAdapter>;
  dispose: () => void;
}

export function getDesktopHostInfo(): {
  hostName: string;
  platform: string;
  hostPrefix: string;
} {
  let hostName = "Local-PC";
  try {
    const raw = os.hostname().trim().replace(/\.local$/i, "");
    if (raw) hostName = raw;
  } catch {
    // ignore
  }
  const p = typeof process !== "undefined" ? process.platform : "linux";
  if (p === "darwin") {
    return { hostName, platform: "macOS", hostPrefix: "mac" };
  }
  if (p === "win32") {
    return { hostName, platform: "Windows", hostPrefix: "win" };
  }
  return { hostName, platform: "Linux", hostPrefix: "lin" };
}

export function createDesktopAdapters(
  getDeviceConfig: () => LocalDeviceConfig
): DesktopAdaptersBundle {
  const codex = new CodexAdapter(() => getDeviceConfig().codexPath);
  const agy = new AgyAdapter(() => getDeviceConfig().agyPath);
  const claude = new ClaudeAdapter(() => getDeviceConfig().claudePath);
  const workbuddy = new WorkBuddyAdapter(() => getDeviceConfig().workbuddyPath);
  const opencode = new OpenCodeAdapter(() => getDeviceConfig().opencodePath);
  const dsh = new DshAdapter(() => getDeviceConfig().dshPath);
  const acp = new CustomAcpAdapter(() => getDeviceConfig().acpCommand);

  return {
    adapters: { codex, agy, claude, workbuddy, opencode, dsh, acp },
    dispose: () => {
      agy.dispose();
      opencode.dispose();
      dsh.dispose();
      acp.dispose();
    },
  };
}

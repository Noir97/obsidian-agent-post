import { AgentPostSettings, LocalDeviceConfig, ProviderId } from "../types";

export interface ProviderMeta {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly dropdownLabel: string;
  readonly shortBadge: string;
  readonly explorerTag: string;
  readonly quickRepliesName: string;
  readonly builtinAliases: readonly string[];
  readonly builtinDescription: string;
  readonly modelSettingKey: keyof Pick<
    AgentPostSettings,
    | "codexModel"
    | "agyModel"
    | "claudeModel"
    | "workbuddyModel"
    | "opencodeModel"
    | "dshModel"
    | "acpModel"
  >;
  readonly pathConfigKey: keyof Pick<
    LocalDeviceConfig,
    | "codexPath"
    | "agyPath"
    | "claudePath"
    | "workbuddyPath"
    | "opencodePath"
    | "dshPath"
    | "acpCommand"
  >;
}

/**
 * Pure-data Provider Catalog (zero Node imports — 100% Mobile-safe).
 * Single source of truth for Provider labels, badges, built-in aliases, and settings keys.
 */
export const PROVIDER_CATALOG: Record<ProviderId, ProviderMeta> = {
  codex: {
    id: "codex",
    displayName: "Codex",
    dropdownLabel: "Codex",
    shortBadge: "Codex",
    explorerTag: "CODEX",
    quickRepliesName: "Codex Quick Replies",
    builtinAliases: [],
    builtinDescription: "通用 Codex（新建会话或默认路由）",
    modelSettingKey: "codexModel",
    pathConfigKey: "codexPath",
  },
  agy: {
    id: "agy",
    displayName: "Antigravity",
    dropdownLabel: "Antigravity (agy)",
    shortBadge: "AGY",
    explorerTag: "AGY",
    quickRepliesName: "Antigravity Quick Replies",
    builtinAliases: ["antigravity"],
    builtinDescription: "通用 Antigravity（新建会话或默认路由）",
    modelSettingKey: "agyModel",
    pathConfigKey: "agyPath",
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    dropdownLabel: "Claude Code (claude)",
    shortBadge: "Claude",
    explorerTag: "CLAUDE",
    quickRepliesName: "Claude Code Quick Replies",
    builtinAliases: ["cc"],
    builtinDescription: "通用 Claude Code（新建会话或默认路由）",
    modelSettingKey: "claudeModel",
    pathConfigKey: "claudePath",
  },
  workbuddy: {
    id: "workbuddy",
    displayName: "WorkBuddy",
    dropdownLabel: "WorkBuddy / CodeBuddy",
    shortBadge: "WorkBuddy",
    explorerTag: "WB",
    quickRepliesName: "WorkBuddy Quick Replies",
    builtinAliases: ["wb", "codebuddy"],
    builtinDescription: "通用 WorkBuddy / CodeBuddy（新建会话或默认路由）",
    modelSettingKey: "workbuddyModel",
    pathConfigKey: "workbuddyPath",
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    dropdownLabel: "OpenCode (opencode)",
    shortBadge: "OpenCode",
    explorerTag: "OC",
    quickRepliesName: "OpenCode Quick Replies",
    builtinAliases: ["oc"],
    builtinDescription: "通用 OpenCode（ACP · 多模型开源终端 Agent）",
    modelSettingKey: "opencodeModel",
    pathConfigKey: "opencodePath",
  },
  dsh: {
    id: "dsh",
    displayName: "DeepSeek Harness",
    dropdownLabel: "DeepSeek Harness (dsh)",
    shortBadge: "DSH",
    explorerTag: "DSH",
    quickRepliesName: "DSH Quick Replies",
    builtinAliases: ["deepseek-harness"],
    builtinDescription: "通用 DeepSeek Harness（ACP · dsh）",
    modelSettingKey: "dshModel",
    pathConfigKey: "dshPath",
  },
  acp: {
    id: "acp",
    displayName: "Custom ACP",
    dropdownLabel: "Custom ACP (goose / kimi / gemini...)",
    shortBadge: "ACP",
    explorerTag: "ACP",
    quickRepliesName: "Custom ACP Quick Replies",
    builtinAliases: ["custom-acp"],
    builtinDescription: "通用自定义 ACP Harness（任意兼容 ACP v1 的本地 CLI）",
    modelSettingKey: "acpModel",
    pathConfigKey: "acpCommand",
  },
};

export const ALL_PROVIDER_IDS: readonly ProviderId[] = [
  "codex",
  "agy",
  "claude",
  "workbuddy",
  "opencode",
  "dsh",
  "acp",
];

export function isProviderId(raw: unknown): raw is ProviderId {
  return (
    typeof raw === "string" &&
    Object.prototype.hasOwnProperty.call(PROVIDER_CATALOG, raw)
  );
}

export function getProviderMeta(provider: ProviderId): ProviderMeta {
  return PROVIDER_CATALOG[provider];
}

export function getProviderModel(
  settings: AgentPostSettings,
  provider: ProviderId
): string | undefined {
  const key = PROVIDER_CATALOG[provider].modelSettingKey;
  const val = settings[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

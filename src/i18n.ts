import { LocalePreference } from "./types";

export type UiLocale = "zh" | "en";

let currentPreference: LocalePreference = "auto";

const ZH = {
  // Status bar & badges
  "status.paused": "⏸ Agent Post 已暂停",
  "status.clientOnly": "🖥 仅客户端",
  "status.mobileClient": "📱 移动客户端",
  "status.unread": "📬 {n} 未读",
  "status.waiting": "🚦 {n} 待放行",
  "status.running": "⏳ {n} 运行中",
  "status.error": "⚠️ {n} 异常",
  "status.conflict": "❗ {n} 重名",
  "badge.idle": "空闲",
  "badge.running": "运行中",
  "badge.queued": "排队",
  "badge.unread": "未读",
  "badge.waiting": "待放行",
  "badge.error": "异常",
  "badge.draft": "草稿",
  "badge.runningTooltip": "运行中 · {text}",
  "badge.queuedTooltip": "排队中",
  "badge.unreadTooltip": "有未读回复",
  "badge.waitingTooltip": "待勾选放行跨 Agent 协作",
  "badge.errorTooltip": "上一轮执行异常",
  "badge.draftTooltip": "草稿待发送",

  // Thread / Room inline action bar
  "bar.send": "确认发送 ⌘↵",
  "bar.sendMobile": "确认发送",
  "bar.sendRemote": "投递给 {host} ⌘↵",
  "bar.sendRemoteMobile": "投递给 {host}",
  "bar.steer": "中途纠偏 ⌘↵",
  "bar.steerRemote": "⚡ 纠偏给 {host} ⌘↵",
  "bar.steerRemoteMobile": "⚡ 纠偏给 {host}",
  "bar.stop": "停止",
  "bar.forceSend": "仍要发送 ⌘↵",
  "bar.switchAgent": "切换 @Agent",
  "bar.onlyOne": "仅发某位",
  "bar.manageMembers": "管理成员 (+拉人)",
  "bar.hintIdle": "勾选复选框或按 ⌘↵ 派发 · 草稿期绝不误触发",
  "bar.hintRemote": "🖥 归属主机：{host} · 打勾后由归属机同步执行",
  "bar.hintRemoteMobile": "📱 归属主机：{host} · 点击投递后通过文件同步自动执行",
  "bar.hintRunning": "在上方 ## @me 写字或贴图，按 ⌘↵ 即刻中途纠偏",
  "bar.hintRemoteRunning": "⏳ 主机 {host} 正在执行中 · 在上方 ## @me 写字后点击即可中途纠偏",
  "bar.externalSuffix": "{text} · 完成后自动同步",
  "bar.steerNative": "原生 Steer",
  "bar.steerRedirect": "转向 Steer",
  "bar.steerNativeAria": "Codex app-server 原生 turn/steer，不中断当前任务",
  "bar.steerRedirectAria": "中止当前步骤并在同会话立刻转向",

  // Ribbon, menus & commands
  "ribbon.launcher": "Agent Post：新建或绑定 Agent",
  "menu.renameAgent": "重命名 Agent (@{handle})",
  "menu.manageRoom": "管理讨论室成员 (+拉人)",
  "menu.quoteSelection": "引用到本会话草稿 (## @me)",
  "menu.forwardSelection": "转发选中内容给其他 @Agent...",
  "menu.deliverSelection": "投递选中内容给 @Agent...",
  "cmd.sendDraft": "确认并发送当前会话草稿 (Confirm & Send Draft)",
  "cmd.newThread": "新建命名 Agent 会话 (New Named Agent Thread)",
  "cmd.bindExternal": "绑定外部会话为命名 Agent (Bind External Thread)",
  "cmd.batchImport": "批量导入外部会话 (Batch Import Threads)",
  "cmd.renameAgent": "重命名当前 Agent (@handle 与文件名联动)",
  "cmd.claimHost": "将此 Agent 会话接管到本机 (Claim Thread on This Machine)",
  "cmd.rebindThread": "换绑当前 Agent 的底层外部会话 (Rebind Thread)",
  "cmd.newRoom": "新建多 Agent 共享讨论室 (New Multi-Agent Room)",
  "cmd.manageRoom": "管理当前讨论室成员 / 拉人 (Manage Room Participants)",
  "cmd.quoteSelection": "将选中内容引用到当前会话草稿 (Quote Selection to ## @me)",
  "cmd.sendSelection": "将选中内容投递到指定 @Agent 草稿区 (Send Selection to Agent)",
  "cmd.switchTarget": "切换当前草稿的发送目标 @Agent (Switch Draft Target)",
  "cmd.syncExternal": "立即同步已绑定的外部会话 (Sync Bound External Threads)",
  "cmd.scanPending": "立即扫描全库待处理复选框 (Scan Vault for Pending Triggers)",
  "cmd.openInbox": "打开 Agent 收件箱 (Open Agent Inbox)",
  "cmd.openHub": "打开 Agent 通讯录与总览表 (Open Agent Hub.base)",
  "cmd.togglePause": "暂停 / 恢复全部自动派发 (Toggle Pause)",
  "cmd.steerRun": "中途纠偏当前运行中的 Agent (Steer Active Run)",
  "cmd.cancelRun": "停止当前文档运行中的 Agent (Cancel Active Run)",

  // Modals
  "modal.quickTitle": "新建或绑定 Agent",
  "modal.quickDesc": "选择要加入 Agent 通讯录的会话类型：",
  "modal.quickDescMobile": "📱 移动端轻客户端模式 · 新建或发出的消息将通过文件同步交由桌面主执行机运行：",
  "modal.bindOneTitle": "绑定单条外部会话（Codex / AGY / Claude / WorkBuddy）",
  "modal.bindOneDesc": "搜索并挑一条本机已有对话，起个 @名字 即可在全库随时 @ 它",
  "modal.bindOneBtn": "去选择会话",
  "modal.batchTitle": "批量导入外部会话（自选 / 最近活跃）",
  "modal.batchDesc": "一键勾选近 24h 活跃、最近 N 条或手动多选，批量生成命名 Agent 档案",
  "modal.batchBtn": "批量导入",
  "modal.newThreadTitle": "新建空白命名 Agent 会话",
  "modal.newThreadDesc": "创建一篇新的 Append-Only Markdown 对话档案，首轮发送自动建线程",
  "modal.newThreadBtn": "新建会话",
  "modal.newRoomTitle": "新建多 Agent 共享讨论室 (Room)",
  "modal.newRoomDesc": "邀请多位命名 Agent 在同一篇 Markdown 里协作或跨平台接力",
  "modal.newRoomBtn": "新建讨论室",

  "modal.newAgentHeading": "新建命名 Agent 会话",
  "modal.handleName": "Agent 名称 (@handle)",
  "modal.handleDesc": "起一个方便 @ 的名字，例如 架构师、Reviewer、PA Coder",
  "modal.provider": "所属平台",
  "modal.host": "归属执行主机",
  "modal.hostDesc": "多机同步 Vault 时，仅归属主机负责运行该会话（避免重复抢单）",
  "modal.roleDesc": "角色简介（选填）",
  "modal.roleDescHint": "会出现在 @ 自动补全和跨 Agent 通讯录信封中",
  "modal.aliases": "别名（选填，逗号分隔）",
  "modal.createBtn": "创建 Append-Only 会话",

  "modal.manageRoomTitle": "管理讨论室成员 · {title}",
  "modal.manageRoomDesc": "勾选要拉入讨论室的 Agent（取消勾选即可移出），保存后会同步更新 participants、relay_allow 和底部发送目标。",
  "modal.saveMembersBtn": "保存成员设置",
  "modal.autoRelay": "启用有界自动接力 (auto-bounded)",
  "modal.autoRelayDesc": "开启后允许受邀成员在 max_hops 内自动互相接力，无需每轮手动点勾放行",

  "modal.renameTitle": "重命名 Agent (@{handle})",
  "modal.renameDesc": "将同步更新文件名、Frontmatter handle、文末发送复选框、讨论室成员以及全库双链引用。",
  "modal.renameField": "新名称 (@handle)",
  "modal.renameBtn": "确认重命名",

  // Settings
  "settings.title": "Agent Post — 设置",
  "settings.subtitle": "Append-Only Markdown 文档即会话 + 通讯录 @handle 映射 + 复选框门控跨 Agent 通信。",
  "settings.diagIntro": "点击下方「一键检测」验证本机 Codex、Antigravity、Claude Code 与 WorkBuddy CLI 连通性。",
  "settings.mobileBannerTitle": "📱 移动端轻客户端模式（只读同步 + 遥控发送）",
  "settings.mobileBannerDesc": "当前运行在移动端，不拉起本地 CLI，也不会抢占执行锁。你在手机上发出的消息、中途纠偏、引用与新建会话会写入 Markdown，经由 iCloud / Obsidian Sync 同步后由桌面主执行机自动执行。",
  "settings.diagName": "检测本机 Agent 运行环境",
  "settings.diagDesc": "自动探测 codex / agy / claude / workbuddy CLI 路径、版本与登录态",
  "settings.diagBtn": "一键检测",
  "settings.diagRunning": "检测中...",
  "settings.langName": "界面语言 (Language)",
  "settings.langDesc": "默认自动跟随 Obsidian 界面语言，也可手动切换中文 / English",
  "settings.langAuto": "自动跟随 Obsidian",
  "settings.sectionDevice": "本机设备与多机协同（设备配置仅存本机，不随 iCloud 同步）",
  "settings.sectionWorkspace": "工作区目录",
  "settings.sectionProviders": "Agent CLI 平台适配（Codex / Antigravity / Claude Code / WorkBuddy）",
  "settings.sectionSync": "上下文装袋与同步",
  "settings.defaultProvider": "默认平台",
  "settings.defaultProviderDesc": "新建会话时的默认 Agent 平台",
} as const;

export type MessageKey = keyof typeof ZH;

const EN: Record<MessageKey, string> = {
  // Status bar & badges
  "status.paused": "⏸ Agent Post paused",
  "status.clientOnly": "🖥 Client-only",
  "status.mobileClient": "📱 Mobile Client",
  "status.unread": "📬 {n} unread",
  "status.waiting": "🚦 {n} waiting",
  "status.running": "⏳ {n} running",
  "status.error": "⚠️ {n} error",
  "status.conflict": "❗ {n} conflict",
  "badge.idle": "Idle",
  "badge.running": "Running",
  "badge.queued": "Queued",
  "badge.unread": "Unread",
  "badge.waiting": "Waiting",
  "badge.error": "Error",
  "badge.draft": "Draft",
  "badge.runningTooltip": "Running · {text}",
  "badge.queuedTooltip": "Queued",
  "badge.unreadTooltip": "Unread reply",
  "badge.waitingTooltip": "Waiting for approval to relay",
  "badge.errorTooltip": "Last turn failed",
  "badge.draftTooltip": "Draft ready to send",

  // Thread / Room inline action bar
  "bar.send": "Send ⌘↵",
  "bar.sendMobile": "Send",
  "bar.sendRemote": "Dispatch to {host} ⌘↵",
  "bar.sendRemoteMobile": "Send to {host}",
  "bar.steer": "Steer ⌘↵",
  "bar.steerRemote": "⚡ Steer {host} ⌘↵",
  "bar.steerRemoteMobile": "⚡ Steer {host}",
  "bar.stop": "Stop",
  "bar.forceSend": "Send anyway ⌘↵",
  "bar.switchAgent": "Switch @Agent",
  "bar.onlyOne": "Single target",
  "bar.manageMembers": "Members (+Invite)",
  "bar.hintIdle": "Check the box or press ⌘↵ to send · drafts never auto-fire",
  "bar.hintRemote": "🖥 Owner host: {host} · check box to dispatch via sync",
  "bar.hintRemoteMobile": "📱 Owner host: {host} · tap Send to dispatch via file sync",
  "bar.hintRunning": "Type or paste images under ## @me, press ⌘↵ to steer mid-turn",
  "bar.hintRemoteRunning": "⏳ {host} is running · write under ## @me and tap to steer mid-turn",
  "bar.externalSuffix": "{text} · auto-syncs on completion",
  "bar.steerNative": "Native Steer",
  "bar.steerRedirect": "Redirect Steer",
  "bar.steerNativeAria": "Codex app-server native turn/steer without interrupting the run",
  "bar.steerRedirectAria": "Cancels current step and redirects immediately in the same session",

  // Ribbon, menus & commands
  "ribbon.launcher": "Agent Post: New or Bind Agent",
  "menu.renameAgent": "Rename Agent (@{handle})",
  "menu.manageRoom": "Manage Room Members (+Invite)",
  "menu.quoteSelection": "Quote selection to draft (## @me)",
  "menu.forwardSelection": "Forward selection to another @Agent...",
  "menu.deliverSelection": "Send selection to @Agent...",
  "cmd.sendDraft": "Confirm & Send Current Draft",
  "cmd.newThread": "New Named Agent Thread",
  "cmd.bindExternal": "Bind External Thread as Named Agent",
  "cmd.batchImport": "Batch Import External Threads",
  "cmd.renameAgent": "Rename Current Agent (@handle & file)",
  "cmd.claimHost": "Claim Thread on This Machine",
  "cmd.rebindThread": "Rebind Underlying External Thread",
  "cmd.newRoom": "New Multi-Agent Shared Room",
  "cmd.manageRoom": "Manage Room Participants / Invite",
  "cmd.quoteSelection": "Quote Selection to ## @me Draft",
  "cmd.sendSelection": "Send Selection to @Agent Draft",
  "cmd.switchTarget": "Switch Draft Target @Agent",
  "cmd.syncExternal": "Sync Bound External Threads Now",
  "cmd.scanPending": "Scan Vault for Pending Checkboxes",
  "cmd.openInbox": "Open Agent Inbox",
  "cmd.openHub": "Open Agent Hub.base",
  "cmd.togglePause": "Pause / Resume Auto Dispatch",
  "cmd.steerRun": "Steer Active Run",
  "cmd.cancelRun": "Cancel Active Run",

  // Modals
  "modal.quickTitle": "New or Bind Agent",
  "modal.quickDesc": "Choose how to add an Agent to your Vault Contacts:",
  "modal.quickDescMobile": "📱 Mobile Client mode · new threads and messages dispatch to your Desktop host via file sync:",
  "modal.bindOneTitle": "Bind an existing thread (Codex / AGY / Claude / WorkBuddy)",
  "modal.bindOneDesc": "Pick an existing local thread and assign an @handle to mention it anywhere",
  "modal.bindOneBtn": "Pick thread",
  "modal.batchTitle": "Batch import external threads",
  "modal.batchDesc": "Select recent active threads (24h / top N / custom) and import them in bulk",
  "modal.batchBtn": "Batch import",
  "modal.newThreadTitle": "New blank named Agent thread",
  "modal.newThreadDesc": "Create an append-only Markdown thread; first send creates the backend session",
  "modal.newThreadBtn": "New thread",
  "modal.newRoomTitle": "New multi-agent shared Room",
  "modal.newRoomDesc": "Invite multiple named Agents into one Markdown file for collaboration",
  "modal.newRoomBtn": "New room",

  "modal.newAgentHeading": "New Named Agent Thread",
  "modal.handleName": "Agent Name (@handle)",
  "modal.handleDesc": "Pick a memorable name to @mention, e.g. Architect, Reviewer, PA Coder",
  "modal.provider": "Platform",
  "modal.host": "Owner Runner Host",
  "modal.hostDesc": "Only the assigned host executes this thread when syncing across multiple PCs",
  "modal.roleDesc": "Role description (optional)",
  "modal.roleDescHint": "Shown in @ autocomplete and peer agent envelopes",
  "modal.aliases": "Aliases (optional, comma-separated)",
  "modal.createBtn": "Create Append-Only Thread",

  "modal.manageRoomTitle": "Manage Room Members · {title}",
  "modal.manageRoomDesc": "Toggle Agents to invite or remove; updates participants, relay_allow, and the bottom send checkbox.",
  "modal.saveMembersBtn": "Save Members",
  "modal.autoRelay": "Enable bounded auto-relay (auto-bounded)",
  "modal.autoRelayDesc": "Allows invited Agents to relay automatically within max_hops without manual approval",

  "modal.renameTitle": "Rename Agent (@{handle})",
  "modal.renameDesc": "Updates file name, frontmatter handle, bottom checkbox, Room memberships, and Vault wikilinks.",
  "modal.renameField": "New Name (@handle)",
  "modal.renameBtn": "Confirm Rename",

  // Settings
  "settings.title": "Agent Post — Settings",
  "settings.subtitle": "Append-only Markdown threads + @handle contacts registry + checkbox-gated cross-agent messaging.",
  "settings.diagIntro": "Click \"Detect Runtimes\" below to check local Codex, Antigravity, Claude Code, and WorkBuddy CLIs.",
  "settings.mobileBannerTitle": "📱 Mobile Client Mode (Remote Control via File Sync)",
  "settings.mobileBannerDesc": "Running in lightweight mobile client mode with zero local CLI execution. Messages, mid-turn steering, quotes, and new threads sync via iCloud / Obsidian Sync to your Desktop runner host.",
  "settings.diagName": "Detect Local Agent Runtimes",
  "settings.diagDesc": "Checks codex / agy / claude / workbuddy CLI paths, versions, and auth status",
  "settings.diagBtn": "Detect Runtimes",
  "settings.diagRunning": "Detecting...",
  "settings.langName": "UI Language",
  "settings.langDesc": "Follows Obsidian's UI language automatically by default, or force Chinese / English",
  "settings.langAuto": "Auto (follow Obsidian)",
  "settings.sectionDevice": "This Machine & Multi-Host Sync (stored locally, never synced via iCloud)",
  "settings.sectionWorkspace": "Workspace Paths",
  "settings.sectionProviders": "Agent CLI Adapters (Codex / Antigravity / Claude Code / WorkBuddy)",
  "settings.sectionSync": "Context Hydration & Sync",
  "settings.defaultProvider": "Default Platform",
  "settings.defaultProviderDesc": "Default provider when creating a new named Agent thread",
};

export function setUiLocalePreference(pref: LocalePreference): void {
  currentPreference = pref || "auto";
}

export function detectObsidianLocale(): UiLocale {
  try {
    if (typeof window !== "undefined") {
      const obsLang = window.localStorage?.getItem("language");
      if (obsLang) {
        return obsLang.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      const navLang = window.navigator?.language;
      if (navLang) {
        return navLang.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
    }
  } catch {
    // Node / test fallback
  }
  return "zh";
}

export function getUiLocale(override?: LocalePreference): UiLocale {
  const pref = override ?? currentPreference;
  if (pref === "zh" || pref === "en") return pref;
  return detectObsidianLocale();
}

export function t(
  key: MessageKey,
  vars?: Record<string, string | number>,
  overrideLocale?: LocalePreference
): string {
  const locale = getUiLocale(overrideLocale);
  const dict = locale === "en" ? EN : ZH;
  let text: string = dict[key] ?? ZH[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
    }
  }
  return text;
}

export const ALL_I18N_KEYS = Object.keys(ZH) as MessageKey[];
export const EN_DICT_KEYS = Object.keys(EN) as MessageKey[];

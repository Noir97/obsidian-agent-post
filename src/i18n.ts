import { LocalePreference } from "./types";

export type UiLocale = "zh" | "en";

let currentPreference: LocalePreference = "auto";
let obsidianLanguageProvider: (() => string | null | undefined) | null = null;

/**
 * Registers Obsidian's runtime `getLanguage()` getter (called from `main.ts` so `i18n.ts`
 * stays import-safe in Node/Vitest without mocking the `obsidian` module).
 */
export function registerObsidianLanguageProvider(
  provider: () => string | null | undefined
): void {
  obsidianLanguageProvider = provider;
}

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
  "folder.tooltipActive": "{parts}（共 {total} 个会话）",
  "folder.tooltipCalm": "共 {total} 个会话，全部空闲",
  "folder.inboxAria": "收件箱：{tooltip}",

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
  "cmd.sendDraft": "确认并发送当前会话草稿",
  "cmd.newThread": "新建命名 Agent 会话",
  "cmd.bindExternal": "绑定外部会话为命名 Agent",
  "cmd.batchImport": "批量导入外部会话",
  "cmd.renameAgent": "重命名当前 Agent (@handle 与文件名联动)",
  "cmd.claimHost": "将此 Agent 会话接管到本机",
  "cmd.rebindThread": "换绑当前 Agent 的底层外部会话",
  "cmd.newRoom": "新建多 Agent 共享讨论室",
  "cmd.manageRoom": "管理当前讨论室成员 / 拉人",
  "cmd.quoteSelection": "将选中内容引用到当前会话草稿",
  "cmd.sendSelection": "将选中内容投递到指定 @Agent 草稿区",
  "cmd.switchTarget": "切换当前草稿的发送目标 @Agent",
  "cmd.syncExternal": "立即同步已绑定的外部会话",
  "cmd.scanPending": "立即扫描全库待处理复选框",
  "cmd.openInbox": "打开 Agent 收件箱",
  "cmd.openHub": "打开 Agent 通讯录与总览表",
  "cmd.togglePause": "暂停 / 恢复全部自动派发",
  "cmd.steerRun": "中途纠偏当前运行中的 Agent",
  "cmd.cancelRun": "停止当前文档运行中的 Agent",

  // Notices & live status
  "notice.stoppedRun": "已停止正在执行的 Agent 任务",
  "notice.noActiveRun": "当前文档没有正在运行的 Agent 任务",
  "notice.steerPromptHint": "请在底部 `## @me` 写纠偏内容（支持贴图/双链），按 ⌘+Enter 发送",
  "notice.emptyDraft": "草稿区为空，请先写下你的追问再发送",
  "notice.emptySteerDraft": "请在底部 `## @me` 写下中途纠偏内容（支持贴图/双链）再发送",
  "notice.noDraftZone": "未在文档底部找到 `## @me` 草稿区与发送复选框",
  "notice.dispatchedRemote": "已写入发送标记，等待归属主机 [{host}] 通过同步执行",
  "notice.dispatchedRemoteSteer": "已写入中途纠偏，等待归属主机 [{host}] 通过同步接管",
  "notice.steerNativeSent": "原生 Steering 已注入",
  "notice.steerRedirectSent": "已中止当前步骤并转向新指令",
  "notice.steerFailed": "中途纠偏未生效：{error}",
  "notice.steerStatusNative": "已注入原生纠偏（共 {n} 次）...",
  "notice.steerStatusRedirect": "已中止当前步骤并转向新指令（共 {n} 次）...",
  "notice.connecting": "正在连接 @{handle} ({provider})...",
  "notice.runFailed": "Agent Post 失败：{error}",
  "notice.targetSwitched": "本轮发送目标已切换为 @{handle}",
  "notice.selectTextFirst": "请先选中一段文本",
  "notice.noNamedAgents": "通讯录里尚无命名 Agent，请先新建或绑定一个 Agent 会话。",
  "notice.quotedToTarget": "已引用到 @{handle} 草稿区，补充问题后即可发送",
  "notice.notARoom": "当前文档不是讨论室 (type: agent-room)",
  "notice.roomMembersUpdated": "讨论室成员已更新（共 {n} 位：{members}）",
  "notice.desktopOnlyBind": "绑定本机外部会话仅在桌面端可用；移动端可直接新建会话交由桌面主机运行",
  "notice.desktopOnlyBatch": "批量导入本机外部会话仅在桌面端可用",
  "notice.desktopOnlySync": "外部 CLI 会话同步仅在桌面端执行机运行",
  "notice.desktopOnlyScan": "移动端为轻客户端模式，勾选复选框后将由桌面主执行机通过同步自动处理",
  "notice.paused": "⏸ Agent Post 已暂停",
  "notice.resumed": "▶️ Agent Post 已恢复运行",
  "notice.hubUpdated": "已更新 Agent Hub.base 与 Agent Inbox.md",
  "notice.cancelSent": "已发送中止信号",
  "notice.defaultOwnerHost": "主执行机",

  // Formatter trace / steer callout labels
  "trace.title": "执行轨迹",
  "trace.duration": "耗时 {sec}s",
  "trace.links": "注入 {n} 篇双链",
  "trace.tools": "调用 {n} 次工具",
  "steer.calloutTitle": "中途纠偏（{time} · {mode}）",
  "steer.modeNative": "原生 Steering",
  "steer.modeRedirect": "中止并转向",
  "history.collapsedSummary": "已收起 {n} 轮更早对话（{first} – {last}）",
  "history.expandMore": "展开 {n} 轮",
  "history.expandAll": "全部展开",
  "history.expandedSummary": "已展开全部 {n} 轮历史对话",
  "history.collapseOlder": "收起旧对话",
  "props.showInternal": "内部字段 ({n})",
  "props.hideInternal": "收起内部字段",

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

  "modal.newRoomHeading": "新建多 Agent 共享讨论室 (Room)",
  "modal.roomTopic": "讨论室主题",
  "modal.roomTopicPlaceholder": "例如：插件架构评审",
  "modal.roomPickAgents": "选择参与的命名 Agent",
  "modal.roomNoAgents": "尚无命名 Agent，将默认邀请 @codex 与 @agy。",
  "modal.createRoomBtn": "创建讨论室",
  "modal.switchTargetPlaceholder": "选择本轮发送目标 @Agent...",

  "modal.manageRoomTitle": "管理讨论室成员 · {title}",
  "modal.manageRoomDesc": "勾选要拉入讨论室的 Agent（取消勾选即可移出），保存后会同步更新 participants、relay_allow 和底部发送目标。",
  "modal.manageRoomNamed": "命名 Agent",
  "modal.manageRoomBuiltins": "通用内置 Agent",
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
  "settings.deviceRoleName": "本机设备角色",
  "settings.deviceRoleDesc": "当前设备 ID：{hostId}。备用电脑选「仅客户端模式」可保留全部快捷键、右键引用与侧栏状态，但绝不抢单执行。",
  "settings.roleRunner": "执行机 (Runner · 执行归属本机的会话)",
  "settings.roleClient": "仅客户端 (Client-only · 交由其他执行机同步执行)",
  "settings.hostName": "本机显示名称 (host)",
  "settings.hostNameDesc": "写入新建/绑定会话的 frontmatter，便于多台 PC 区分会话归属",
  "settings.defaultHostName": "Vault 默认主执行机 (default_host)",
  "settings.defaultHostDesc": "当手机端或外部笔记发起未指定 host 的新会话请求（如 @codex / @agy）时，仅由该主机接单，避免多机并发抢跑",
  "settings.sectionWorkspace": "全局开关与目录结构",
  "settings.pauseName": "暂停全部自动派发（全局总闸）",
  "settings.pauseDesc": "开启后暂停所有复选框触发、隐藏批注与外部会话同步",
  "settings.pinRootName": "文件树自动置顶 Agent Post 文件夹",
  "settings.pinRootDesc": "将 Agent Post 根目录固定在左侧文件列表最上方（使用原生排序，随时可关闭）",
  "settings.autoCollapseName": "长对话自动收起旧 Turn（保留最近轮数）",
  "settings.autoCollapseDesc": "在 Live Preview 自动折叠更早的历史轮次以保持丝滑翻阅（不改动 Markdown 原文，0 表示关闭）",
  "settings.threadsFolderName": "Threads 会话目录",
  "settings.threadsFolderDesc": "每个命名 Agent 的 Append-Only 主档案所在目录",
  "settings.roomsFolderName": "Rooms 共享讨论室目录",
  "settings.roomsFolderDesc": "多 Agent 群聊共享文档目录",
  "settings.artifactsFolderName": "Artifacts 产物归档目录",
  "settings.artifactsFolderDesc": "引导 Agent 将报告/图表/PDF/表格等交付物保存到 <目录>/<Handle>/，方便在 Obsidian 直接打开",
  "settings.inboxPathName": "收件箱笔记路径 (Agent Inbox)",
  "settings.inboxPathDesc": "统一纯文本通知收件箱，勾选复选框可跨端标已读",
  "settings.basePathName": "通讯录 Bases 文件路径",
  "settings.basePathDesc": "Obsidian 原生 .base 数据库总览视图路径",
  "settings.resetHubBtn": "生成/重置 Hub",
  "settings.sectionProviders": "Agent CLI 平台适配（Codex / Antigravity / Claude Code / WorkBuddy）",
  "settings.defaultProvider": "默认平台",
  "settings.defaultProviderDesc": "新建会话时的默认 Agent 平台",
  "settings.cliPathAutoPlaceholder": "自动探测",
  "settings.modelDefaultPlaceholder": "留空使用默认配置",
  "settings.codexPathName": "Codex CLI 路径（仅存本机，留空自动探测）",
  "settings.codexPathDesc": "自动兼容 macOS NVM / Homebrew / ChatGPT.app 内置路径，不会覆盖其他电脑的路径",
  "settings.codexModelName": "Codex 默认模型（留空使用 CLI 默认）",
  "settings.agyPathName": "Antigravity (agy) CLI 路径（仅存本机，留空自动探测）",
  "settings.agyPathDesc": "默认探测 ~/.local/bin/agy 与 PATH，仅存本机不跨设备覆盖",
  "settings.agyModelName": "Antigravity 默认模型（留空使用 CLI 默认）",
  "settings.agyModelDesc": "例如 gemini-4-neon-high、gemini-4-hydrogen-low（运行 agy models 查看）",
  "settings.claudePathName": "Claude Code (claude) CLI 路径（仅存本机，留空自动探测）",
  "settings.claudePathDesc": "默认探测 ~/.local/bin/claude 与 PATH，支持原生 stream-json 与 --resume",
  "settings.claudeModelName": "Claude Code 默认模型（留空使用 CLI 默认）",
  "settings.claudeModelDesc": "例如 sonnet、opus 或自定义网关模型 ID",
  "settings.wbPathName": "WorkBuddy / CodeBuddy CLI 路径（仅存本机，留空自动探测）",
  "settings.wbPathDesc": "自动探测 PATH 上的 codebuddy/cbc 或 WorkBuddy.app 内置 CLI",
  "settings.wbModelName": "WorkBuddy 默认模型（留空使用 CLI 默认）",
  "settings.wbModelDesc": "例如 auto、glm-5.1、kimi-k2.5 或 ~/.workbuddy/models.json 中的自定义模型 ID",
  "settings.sectionSync": "上下文装袋与同步",
  "settings.hydrateLinksName": "自动装袋追问中的 [[双链]] 笔记",
  "settings.hydrateLinksDesc": "发送时自动读取你在追问里引用的 [[笔记]] 或 [[笔记#小节]] 作为上下文",
  "settings.hiddenCommentsName": "支持隐藏批注触发 (%% @handle ... %%)",
  "settings.hiddenCommentsDesc": "在普通笔记中写入 Obsidian 隐藏批注并保存后自动触发（受防抖与幂等账本保护）",
  "settings.syncIntervalName": "外部会话增量同步间隔（秒）",
  "settings.syncIntervalDesc": "定时从已绑定的外部会话拉取新消息追加到文档（0 表示关闭自动轮询）",
  "settings.autoRelayName": "跨 Agent 自动接力（全局）",
  "settings.autoRelayDesc": "默认开启：当 Agent 在回复中委派其他 @Agent（- [ ] @Handle ...）时自动接力执行，内置防死循环保护；关闭则需手动勾选放行",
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
  "folder.tooltipActive": "{parts} ({total} threads)",
  "folder.tooltipCalm": "{total} threads, all idle",
  "folder.inboxAria": "Inbox: {tooltip}",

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

  // Notices & live status
  "notice.stoppedRun": "Stopped active Agent run",
  "notice.noActiveRun": "No active Agent run in this document",
  "notice.steerPromptHint": "Write your steering instruction under `## @me` and press ⌘+Enter",
  "notice.emptyDraft": "Draft is empty — write a message before sending",
  "notice.emptySteerDraft": "Write a steering note under `## @me` before sending",
  "notice.noDraftZone": "Could not find `## @me` draft zone and send checkbox at bottom",
  "notice.dispatchedRemote": "Queued for sync — waiting for host [{host}] to run",
  "notice.dispatchedRemoteSteer": "Steering queued — waiting for host [{host}] to pick up via sync",
  "notice.steerNativeSent": "Native steering injected",
  "notice.steerRedirectSent": "Cancelled current step and redirected",
  "notice.steerFailed": "Steering failed: {error}",
  "notice.steerStatusNative": "Native steering injected ({n})...",
  "notice.steerStatusRedirect": "Redirected mid-turn ({n})...",
  "notice.connecting": "Connecting to @{handle} ({provider})...",
  "notice.runFailed": "Agent Post failed: {error}",
  "notice.targetSwitched": "Draft target switched to @{handle}",
  "notice.selectTextFirst": "Select some text first",
  "notice.noNamedAgents": "No named Agents yet — create or bind one first.",
  "notice.quotedToTarget": "Quoted to @{handle}'s draft — add your note and send",
  "notice.notARoom": "Current note is not a Room (type: agent-room)",
  "notice.roomMembersUpdated": "Room members updated ({n}: {members})",
  "notice.desktopOnlyBind": "Binding local threads is Desktop-only; on Mobile you can create a new thread for your Desktop host",
  "notice.desktopOnlyBatch": "Batch importing local threads is Desktop-only",
  "notice.desktopOnlySync": "External CLI sync runs on your Desktop host only",
  "notice.desktopOnlyScan": "Mobile runs in Client-only mode — checked boxes are picked up by your Desktop host via sync",
  "notice.paused": "⏸ Agent Post paused",
  "notice.resumed": "▶️ Agent Post resumed",
  "notice.hubUpdated": "Updated Agent Hub.base and Agent Inbox.md",
  "notice.cancelSent": "Cancellation signal sent",
  "notice.defaultOwnerHost": "Runner host",

  // Formatter trace / steer callout labels
  "trace.title": "Execution trace",
  "trace.duration": "{sec}s",
  "trace.links": "{n} linked notes",
  "trace.tools": "{n} tool calls",
  "steer.calloutTitle": "Mid-turn Steering ({time} · {mode})",
  "steer.modeNative": "Native Steering",
  "steer.modeRedirect": "Cancel & Redirect",
  "history.collapsedSummary": "{n} earlier turns collapsed ({first} – {last})",
  "history.expandMore": "Show {n} more",
  "history.expandAll": "Expand all",
  "history.expandedSummary": "Showing all {n} turns",
  "history.collapseOlder": "Collapse older",
  "props.showInternal": "Internal ({n})",
  "props.hideInternal": "Hide internal",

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

  "modal.newRoomHeading": "New Multi-Agent Shared Room",
  "modal.roomTopic": "Room Topic",
  "modal.roomTopicPlaceholder": "e.g. Architecture Review",
  "modal.roomPickAgents": "Select Participating Agents",
  "modal.roomNoAgents": "No named Agents yet — will invite @codex and @agy by default.",
  "modal.createRoomBtn": "Create Room",
  "modal.switchTargetPlaceholder": "Select target @Agent for this turn...",

  "modal.manageRoomTitle": "Manage Room Members · {title}",
  "modal.manageRoomDesc": "Toggle Agents to invite or remove; updates participants, relay_allow, and the bottom send checkbox.",
  "modal.manageRoomNamed": "Named Agents",
  "modal.manageRoomBuiltins": "Built-in Agents",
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
  "settings.sectionDevice": "This Device & Multi-Host Sync (stored locally, never synced via iCloud)",
  "settings.deviceRoleName": "Device Role",
  "settings.deviceRoleDesc": "Device ID: {hostId}. Choose Client-only on secondary PCs to keep shortcuts, quotes & badges without competing for runs.",
  "settings.roleRunner": "Runner (executes threads owned by this machine)",
  "settings.roleClient": "Client-only (dispatches via file sync to runner host)",
  "settings.hostName": "Host Display Name (host)",
  "settings.hostNameDesc": "Written to thread frontmatter so multiple PCs know who owns each thread",
  "settings.defaultHostName": "Default Vault Runner Host (default_host)",
  "settings.defaultHostDesc": "Handles new unassigned threads or mobile requests without an explicit host, preventing duplicate execution",
  "settings.sectionWorkspace": "Global Controls & Folders",
  "settings.pauseName": "Pause All Auto-Dispatch (Global Kill Switch)",
  "settings.pauseDesc": "Pauses checkbox triggers, hidden comments, and external thread sync",
  "settings.pinRootName": "Pin Agent Post Folder to Top",
  "settings.pinRootDesc": "Keeps the Agent Post root folder at the top of the File Explorer using native sorting",
  "settings.autoCollapseName": "Auto-Collapse Older Turns (Keep Recent N)",
  "settings.autoCollapseDesc": "Folds earlier turns in Live Preview so long threads stay effortless to scroll (Markdown untouched; 0 disables)",
  "settings.threadsFolderName": "Threads Folder",
  "settings.threadsFolderDesc": "Folder storing each named Agent's append-only Markdown thread",
  "settings.roomsFolderName": "Rooms Folder",
  "settings.roomsFolderDesc": "Folder storing multi-agent shared discussion rooms",
  "settings.artifactsFolderName": "Artifacts Folder",
  "settings.artifactsFolderDesc": "Guides agents to save reports/charts/PDFs/tables under <folder>/<Handle>/ for instant viewing in Obsidian",
  "settings.inboxPathName": "Agent Inbox Note Path",
  "settings.inboxPathDesc": "Plain-text notification inbox; check off items to clear unread status across devices",
  "settings.basePathName": "Agent Hub Bases Path",
  "settings.basePathDesc": "Obsidian native .base overview database path",
  "settings.resetHubBtn": "Create / Reset Hub",
  "settings.sectionProviders": "Agent CLI Adapters (Codex / Antigravity / Claude Code / WorkBuddy)",
  "settings.defaultProvider": "Default Platform",
  "settings.defaultProviderDesc": "Default provider when creating a new named Agent thread",
  "settings.cliPathAutoPlaceholder": "Auto-detect",
  "settings.modelDefaultPlaceholder": "Leave blank for CLI default",
  "settings.codexPathName": "Codex CLI Path (local only, blank = auto-detect)",
  "settings.codexPathDesc": "Auto-detects NVM, Homebrew, and ChatGPT.app bundled paths; never synced across devices",
  "settings.codexModelName": "Codex Default Model (blank = CLI default)",
  "settings.agyPathName": "Antigravity (agy) CLI Path (local only, blank = auto-detect)",
  "settings.agyPathDesc": "Auto-detects ~/.local/bin/agy and PATH; stored locally only",
  "settings.agyModelName": "Antigravity Default Model (blank = CLI default)",
  "settings.agyModelDesc": "e.g. gemini-4-neon-high, gemini-4-hydrogen-low (run `agy models` to list)",
  "settings.claudePathName": "Claude Code (claude) CLI Path (local only, blank = auto-detect)",
  "settings.claudePathDesc": "Auto-detects ~/.local/bin/claude and PATH; supports stream-json and --resume",
  "settings.claudeModelName": "Claude Code Default Model (blank = CLI default)",
  "settings.claudeModelDesc": "e.g. sonnet, opus, or custom gateway model ID",
  "settings.wbPathName": "WorkBuddy / CodeBuddy CLI Path (local only, blank = auto-detect)",
  "settings.wbPathDesc": "Auto-detects codebuddy/cbc on PATH or WorkBuddy.app bundled CLI",
  "settings.wbModelName": "WorkBuddy Default Model (blank = CLI default)",
  "settings.wbModelDesc": "e.g. auto, glm-5.1, kimi-k2.5, or custom model ID from ~/.workbuddy/models.json",
  "settings.sectionSync": "Context Hydration & Sync",
  "settings.hydrateLinksName": "Auto-Hydrate [[Wikilinks]] in Prompts",
  "settings.hydrateLinksDesc": "Automatically reads referenced [[notes]] or [[note#heading]] as prompt context when sending",
  "settings.hiddenCommentsName": "Trigger on Hidden Comments (%% @handle ... %%)",
  "settings.hiddenCommentsDesc": "Auto-triggers when saving a note with a hidden comment mention (debounced & idempotent)",
  "settings.syncIntervalName": "External Thread Sync Interval (seconds)",
  "settings.syncIntervalDesc": "Periodically pulls new messages from bound external sessions (0 disables polling)",
  "settings.autoRelayName": "Auto Cross-Agent Relay (Global)",
  "settings.autoRelayDesc": "Enabled by default: automatically relays `- [ ] @Handle ...` delegations with built-in loop protection; disable to require manual checkbox approval",
};

export function setUiLocalePreference(pref: LocalePreference): void {
  currentPreference = pref || "auto";
}

function toUiLocale(langCode: string): UiLocale {
  return langCode.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function detectObsidianLocale(): UiLocale {
  try {
    // 1. Prefer Obsidian's official getLanguage() API (Obsidian 1.8+, accurate even when
    //    localStorage["language"] is unset for default English on Mobile/Desktop!).
    const obsApiLang = obsidianLanguageProvider?.();
    if (obsApiLang && obsApiLang.trim()) {
      return toUiLocale(obsApiLang);
    }
    if (typeof window !== "undefined") {
      // 2. Fallback to Obsidian's window.moment.locale() (always reflects active Obsidian UI language)
      const momentLocale = (
        window as unknown as { moment?: { locale?: () => string } }
      ).moment?.locale?.();
      if (momentLocale && momentLocale.trim()) {
        return toUiLocale(momentLocale);
      }
      // 3. Fallback to explicit localStorage override
      const obsLang = window.localStorage?.getItem("language");
      if (obsLang && obsLang.trim()) {
        return toUiLocale(obsLang);
      }
      // 4. Last resort: browser/WebView navigator language
      const navLang = window.navigator?.language;
      if (navLang && navLang.trim()) {
        return toUiLocale(navLang);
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

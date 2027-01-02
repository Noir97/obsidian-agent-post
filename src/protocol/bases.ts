/**
 * Generates a valid Obsidian Bases (.base) YAML document following the official Bases schema.
 * Provides zero-custom-UI Contacts Directory, Unread/Waiting Queue, and All Threads views.
 */
export function renderAgentHubBase(): string {
  return `filters:
  or:
    - 'type == "agent-thread"'
    - 'type == "agent-room"'

formulas:
  mention: 'if(handle, "@" + handle, file.basename)'
  status_badge: 'if(status == "running", "⏳ 运行中", if(status == "unread", "🔵 未读", if(status == "waiting", "🚦 待放行", if(status == "error", "⚠️ 异常", if(status == "idle", "✅ 空闲", "📝 待配置")))))'
  platform_badge: 'if(provider == "codex", "Codex", if(provider == "agy", "Antigravity", if(provider == "claude", "Claude Code", if(provider == "workbuddy", "WorkBuddy", if(provider == "opencode", "OpenCode", if(provider == "dsh", "DSH", if(provider == "acp", "ACP", if(type == "agent-room", "Room", "未绑定"))))))))'

properties:
  formula.mention:
    displayName: "Agent (@handle)"
  formula.platform_badge:
    displayName: "平台"
  formula.status_badge:
    displayName: "状态"
  description:
    displayName: "角色备注"
  host:
    displayName: "归属主机"
  thread_id:
    displayName: "Thread ID"
  updated:
    displayName: "最后更新"

views:
  - type: table
    name: "通讯录 (Contacts)"
    filters:
      and:
        - 'type == "agent-thread"'
    order:
      - formula.mention
      - formula.platform_badge
      - formula.status_badge
      - host
      - description
      - updated
      - file.name

  - type: table
    name: "未读与待处理 (Active)"
    filters:
      or:
        - 'status == "unread"'
        - 'status == "waiting"'
        - 'status == "running"'
        - 'status == "error"'
    order:
      - formula.status_badge
      - formula.mention
      - formula.platform_badge
      - updated
      - file.name

  - type: table
    name: "全部会话与讨论室 (All)"
    groupBy:
      property: provider
      direction: ASC
    order:
      - file.name
      - formula.mention
      - formula.status_badge
      - host
      - thread_id
      - updated
`;
}

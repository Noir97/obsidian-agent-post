# Agent Post for Obsidian

**No chat sidebar. Turn any Codex, Antigravity, Claude Code, or WorkBuddy thread into a named `@agent` and an append-only Markdown file.**

Talk to agents — and let agents talk to each other — in plain Markdown, gated by a single checkbox. Works on Desktop and Mobile (via iCloud / Obsidian Sync / Git).

---

## Why Agent Post?

Most AI agent tools for Obsidian or desktop (Orca, IDE chat sidebars, etc.) trap your conversations inside a closed chat panel or force a Git-Repo / Project mental model.

**Agent Post** takes the opposite path — pure **File over App**:

1. **Append-Only Markdown = Thread**: Every conversation is a normal `.md` file in your Vault. Highlight Agent answers (`⌘+Shift+H`), link notes, embed paragraphs, search globally — no copy-paste.
2. **Thread-as-Named-Agent (Agent 通讯录)**: Bind any live local **Codex**, **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **WorkBuddy / CodeBuddy** thread to a memorable `@handle` (e.g. `@认知导师`, `@架构师`, `@审查官`). Mentioning `@name` anywhere in your Vault routes directly to that stateful thread with all of its long-term memory.
3. **Checkbox Gate (`- [ ]` → `- [x]`)**: Write drafts freely without accidental sends. When ready, tick the checkbox (1 tap on iPhone/iPad, or `⌘+Enter` on Desktop) to dispatch.
4. **Isomorphic Cross-Agent Messaging**: Agents can delegate to each other using the exact same Markdown line (`- [ ] @审查官 ...`). Human-gated by default (zero runaway token loops), with optional bounded auto-relay (`relay_mode: auto-bounded`, `max_hops`, `relay_allow`).
5. **Native Markdown Mid-Turn Steering**: Sending a message immediately commits your turn and opens a fresh `---` + `## @me` draft zone underneath. While the agent is running, keep writing, paste screenshots (`![[...png]]`), or link `[[notes]]` and press `⌘+Enter` to steer mid-flight — native `turn/steer` on Codex (`codex app-server --stdio`) and seamless same-session cancel-and-redirect on Antigravity (`agy acp --stdio`).
6. **Zero Custom List UI + Subtle File Explorer Badges**: Uses Obsidian's native **Bases** (`Agent Hub.base`), a plain-text **`Agent Inbox.md`**, batch import for recent active threads (filtering out Codex/Antigravity sub-agents), pinned `Agent Post` root folder, and subtle File Explorer status dots/badges (`running` / `unread` / `waiting` / `error` / `CODEX` / `AGY`) with parent folder rollups and real-time external running state detection.
7. **Multi-Host & Cross-Device Safe**: Supports synced Vaults across multiple Macs/PCs and Mobile — device-local CLI paths & receipts stay isolated in `localStorage`, threads record `host` / `host_id` ownership so only the owning runner dispatches (plus a **Client-Only** mode and **Claim Thread on This Machine** handoff), and Codex threads locked by Codex Desktop App bridge seamlessly via `codex queue` without forking.
8. **Built for Real Daily Work**: Right-click any Agent reply to quote it with its `Txxx` turn citation into `## @me`, manage participants (`+拉人` / remove / toggle `auto-bounded`) on existing Rooms with automatic rename cascading, and guide Agents to save user-facing deliverables under `Agent Post/Artifacts/<Handle>/` for direct wikilink preview in Obsidian.

---

## Quick Start

### Prerequisites
- Obsidian Desktop (`>= 1.9.0`)
- Local **Codex CLI** (`codex`), **Antigravity CLI** (`agy`), **Claude Code CLI** (`claude`), and/or **WorkBuddy** (`WorkBuddy.app` bundled CLI or standalone `codebuddy`)
- Zero API keys to re-enter — Agent Post reuses your existing local CLI authentication.

### Install

- **Option A — GitHub Release / BRAT (Recommended)**:
  1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/Noir97/obsidian-agent-post/releases/latest) into `<YourVault>/.obsidian/plugins/agent-post/`.
  2. Enable **Agent Post** in Obsidian Settings → Community Plugins.
- **Option B — Build from Source**:
  ```bash
  npm install
  npm run build
  ```
  Copy `main.js`, `manifest.json`, and `styles.css` into `<YourVault>/.obsidian/plugins/agent-post/`, then enable **Agent Post** in Obsidian Settings → Community Plugins.

### First 60 Seconds

1. Open **Settings → Agent Post** and click **一键检测** to verify `codex` and `agy`.
2. Run command **`Bind External Thread as Agent`** (or **`New Named Agent Thread`**) to name an Agent (e.g. `@认知导师`).
3. Open `Agent Post/Threads/认知导师.md`, write a follow-up under `## @me`, and either:
   - Press **`⌘ + Enter`**, or
   - Tick **`- [x] 发送给 @认知导师`** (works from iPhone/iPad too!).
4. In any regular note, type `@` to autocomplete your Contacts, write:
   ```markdown
   - [ ] @认知导师 用一个具体业务案例解释这一段
   ```
   Tick `- [x]` → the full Q&A appends to `认知导师.md` and embeds cleanly right below your paragraph via `![[Agent Post/Threads/认知导师#T001 ...]]`.
5. Open `Agent Post/Agent Hub.base` for your Contacts & Active Queue table, and `Agent Post/Agent Inbox.md` for unread notifications (ticking `- [x]` in Inbox clears `status: unread`).

---

## Protocol Reference

- **Bottom Draft Gate** (inside `type: agent-thread` or `type: agent-room`):
  ```markdown
  ## @me

  结合 [[方法论/因果推断#LATE]] 帮我对比一下这两个指标。

  - [ ] 发送给 @认知导师
  ```
  - Supports multi-target: `- [x] 发送给 @架构师 @审查官`
  - Supports destination redirect: `- [x] 发送给 @认知导师 -> [[方法论/笔记#小节]]`
  - Automatically hydrates referenced `[[wikilinks]]` and `[[Note#Heading]]` sections as read-only context.
- **Inline Mention / Human-Gated Cross-Agent Delegation** (anywhere):
  ```markdown
  - [ ] @审查官 请审查上面 T011 的并发与幂等边界条件
  ```
  - Obsidian hidden comment also supported: `%% @审查官 给我一个反例 %%`
- **Auto-Bounded Cross-Agent Relay** (opt-in via frontmatter):
  ```yaml
  relay_mode: auto-bounded
  max_hops: 4
  relay_allow: [架构师, 审查官]
  ```

---

## Development & Tests

```bash
npm run typecheck
npm test              # Unit + full in-memory Vault E2E tests
npm run test:live     # Live integration tests against local `codex` & `agy` CLIs
npm run build         # Production bundle -> main.js
```

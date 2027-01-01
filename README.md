# Agent Post for Obsidian

**No chat sidebar. Turn any Codex, Antigravity, Claude Code, or WorkBuddy thread into a named `@agent` and an append-only Markdown file.**

Talk to agents — and let agents talk to each other — in plain Markdown, gated by a single checkbox. Built for **File over App** across macOS, Windows, Linux, and Mobile (via iCloud / Obsidian Sync / Git).

![Agent Post Overview](docs/showcase.svg)

> 中文用户：插件界面自动跟随 Obsidian 语言（支持在设置页手动切换 **简体中文 / English**），协议同时兼容中文与英文指令（`- [ ] 发送给 @Agent` / `- [ ] Send to @Agent`）。

---

## Why Agent Post?

Most AI agent plugins trap conversations inside a closed chat sidebar or force a single-repo mental model. **Agent Post** turns Obsidian itself into your multi-agent command center:

1. **Append-Only Markdown = Thread**: Every conversation is a plain `.md` file in your Vault. Highlight replies, quote turns with `Txxx` citations, link `[[notes]]`, embed sections, and search globally — zero copy-paste.
2. **4-Platform Named `@Agent` Contacts**: Bind any live local **Codex**, **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **WorkBuddy / CodeBuddy** thread to a memorable `@handle` (spaces supported, e.g. `@Architect`, `@PA Coder`). Mention `@name` anywhere in your Vault to route directly to that stateful thread.
3. **Checkbox Gate (`- [ ]` → `- [x]`)**: Draft freely without accidental sends. Press **`⌘+Enter` / `Ctrl+Enter`** on desktop — or tap a single checkbox on iPhone/iPad — to dispatch.
4. **Native Markdown Mid-Turn Steering**: Sending immediately commits your turn and opens a fresh `---` + `## @me` draft underneath. While the agent is still running, keep typing, paste screenshots (`![[...png]]`), or link `[[notes]]` and press `⌘+Enter` to steer mid-flight (`turn/steer` on Codex; same-session cancel-and-redirect on Antigravity / Claude Code / WorkBuddy).
5. **Isomorphic Cross-Agent Collaboration & Rooms**: Agents delegate to peers using the exact same Markdown checkbox (`- [ ] @Reviewer ...`), human-gated by default or opt-in `relay_mode: auto-bounded` with `max_hops` + `relay_allow`. Manage members (`+Invite` / remove) on existing multi-agent Rooms with automatic rename cascading.
6. **Zero Custom List UI + Live File Explorer Badges**: Powered by Obsidian **Bases** (`Agent Hub.base`), a plain-text **`Agent Inbox.md`**, pinned `Agent Post` folder, batch thread import (filtering out sub-agents), and real-time File Explorer badges (`Running` / `Unread` / `Waiting` / `Error` / `CODEX` / `AGY` / `CLAUDE` / `WB`).
7. **Multi-Host Desktop + Native Mobile Client (`isDesktopOnly: false`)**: Per-machine CLI paths & receipts stay isolated in `localStorage` (never clobbered by iCloud/Git). Each thread records `host` / `host_id` ownership, supports **Client-Only** mode on secondary PCs, and runs natively on **Obsidian Mobile (iOS / Android)** with zero Node dependencies — giving you touch-friendly 1-tap send, remote mid-turn steering, `@` autocomplete, quote-to-draft, File Explorer badges, and remote thread creation synced seamlessly to your Desktop runner host.

---

## 3-Minute Quick Start

### Prerequisites
- **Obsidian Desktop** `>= 1.9.0` (macOS / Windows / Linux)
- At least one local Agent CLI installed:
  - **Codex CLI** (`codex`, logged in via `codex login` or Codex Desktop App)
  - **Antigravity CLI** (`agy`, logged in)
  - **Claude Code CLI** (`claude`, logged in or `ANTHROPIC_API_KEY`)
  - **WorkBuddy / CodeBuddy** (auto-detects `WorkBuddy.app` bundled CLI on macOS/Windows or standalone `codebuddy` / `cbc`)

### Install

- **Option A — BRAT (Recommended for auto-updates)**:
  1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) in Obsidian.
  2. Add beta plugin repository: `Noir97/obsidian-agent-post`.
  3. Enable **Agent Post** in Settings → Community Plugins.
- **Option B — Manual from GitHub Releases**:
  1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/Noir97/obsidian-agent-post/releases/latest).
  2. Copy them into `<YourVault>/.obsidian/plugins/agent-post/`.
  3. Enable **Agent Post** in Settings → Community Plugins.
- **Option C — Build from Source**:
  ```bash
  npm install
  npm run build
  ```
  Copy `main.js`, `manifest.json`, and `styles.css` into `<YourVault>/.obsidian/plugins/agent-post/`.

### First 60 Seconds

1. Open **Settings → Agent Post** and click **Detect Runtimes (一键检测)** to verify your local CLIs.
2. Click the left ribbon **envelope icon** (or `+ New` inside `Agent Hub.base`) to:
   - **Batch Import** recent active threads,
   - **Bind** an existing thread,
   - **Create** a blank named Agent thread, or
   - **Create** a multi-agent **Room**.
3. Open `Agent Post/Threads/<Handle>.md`, write under `## @me`, and press **`⌘+Enter` / `Ctrl+Enter`** (or check `- [x] Send to @Handle`).
4. In any regular note, type `@` to autocomplete your Contacts and write:
   ```markdown
   - [ ] @Architect Explain this tradeoff with a concrete example
   ```
   Check `- [x]` → the full Q&A appends to `Architect.md` and embeds right under your paragraph via `![[Agent Post/Threads/Architect#T001 ...]]`.
5. Right-click any Agent reply to **Quote selection to draft (`## @me`)** with its `Txxx` turn citation, or forward it to another `@Agent`.

---

## Mobile & Multi-Host Workflow

- **iPhone / iPad (no plugin required on mobile)**:
  1. Sync your Vault via iCloud / Obsidian Sync / Git while your Mac/PC runner has Obsidian + Agent Post open.
  2. Open any Thread or Room note on your phone, type under `## @me`, and **tap the checkbox** `- [ ]` → `- [x]`.
  3. Your desktop runner detects the synced file change, executes the agent, appends the reply, and pushes an unread notice to `Agent Inbox.md`.
- **Multiple Desktops (Mac + Windows / Laptop + Office PC)**:
  - Each machine gets an isolated local `host_id` and local CLI paths in `localStorage`.
  - Threads execute **only on their owning `host_id`** (zero duplicate dispatch). Set a secondary machine to **Client-Only** mode in Settings, or run **`Claim Thread on This Machine`** to take over a thread.

---

## Protocol Reference

- **Bottom Draft Gate** (`type: agent-thread` or `type: agent-room`):
  ```markdown
  ## @me

  Compare these two approaches using [[Notes/Design Spec#Tradeoffs]].

  - [ ] Send to @Architect @Reviewer -> [[Notes/Summary#Decision]]
  ```
  - Hydrates `[[wikilinks]]`, `[[Note#Heading]]`, and embedded `![[images.png]]` automatically.
  - Agents are guided to save user-facing deliverables (reports, charts, PDFs, HTML) under `Agent Post/Artifacts/<Handle>/` and link them with `[[...]]` / `![[...]]`.
- **Inline Mention / Cross-Agent Delegation** (anywhere in the Vault):
  ```markdown
  - [ ] @Reviewer Check concurrency edge cases in T014
  ```
  - Hidden comments also supported: `%% @Reviewer Give me a counterexample %%`
- **Bounded Auto-Relay** (opt-in in frontmatter or via Room **Members (+Invite)** modal):
  ```yaml
  relay_mode: auto-bounded
  max_hops: 4
  relay_allow: [Architect, Reviewer]
  ```

---

## Troubleshooting

- **Codex thread open in Codex Desktop App (`already has an active writer`)**: Handled automatically — Agent Post routes via official `codex queue --thread <id>` and tails `rollout.jsonl` so both apps stay unified on the exact same thread without forking.
- **Antigravity cold-start latency / `unknown model key`**: Agent Post keeps a warm idle `agy acp --stdio` worker pool (5-minute TTL, auto-disposed on unload) and automatically retries transient cold-start executor errors.
- **WorkBuddy standalone auth (`Authentication required`)**: WorkBuddy's desktop OAuth token is managed by the Electron app. When invoking WorkBuddy CLI from Obsidian, either set `CODEBUDDY_API_KEY`, run `codebuddy` login once in terminal, or configure a custom OpenAI-compatible model in `~/.workbuddy/models.json` and enter its ID in **WorkBuddy Default Model**.
- **Windows without `sqlite3` CLI**: Agent Post automatically falls back to Python's built-in `sqlite3` module (`python3` / `python` / `py -3`) for read-only session discovery.

---

## Development & Tests

```bash
npm run typecheck
npm test              # Unit + in-memory Vault E2E tests
npm run test:live     # Live CLI integration tests
npm run build         # Production bundle -> main.js
```

## License

[MIT](LICENSE)

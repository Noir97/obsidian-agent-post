# Agent Post for Obsidian

[![Obsidian Community Plugins](https://img.shields.io/badge/Obsidian-Community%20Plugin-7c3aed?logo=obsidian&logoColor=white)](https://community.obsidian.md/plugins/agent-post)
[![GitHub Release](https://img.shields.io/github/v/release/Noir97/obsidian-agent-post)](https://github.com/Noir97/obsidian-agent-post/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**No chat sidebar. Turn any Codex, Antigravity, Claude Code, WorkBuddy, OpenCode, dsh or custom ACP thread into a named `@agent` and an append-only Markdown file.**

Talk to agents — and let agents talk to each other — in plain Markdown, gated by a single checkbox. Built for **File over App** across **macOS, Windows, Linux, iOS, and Android** (synced natively via iCloud / Obsidian Sync / Git).

![Agent Post Desktop Thread](docs/screenshot-desktop-thread.png)

> 中文用户：插件界面自动跟随 Obsidian 语言（支持在设置页手动切换 **简体中文 / English**），协议同时兼容中英文指令（`- [ ] 发送给 @Agent` / `- [ ] Send to @Agent`），支持桌面端执行机 + 移动端（iOS / Android）零配置轻客户端遥控模式。

---

## Screenshots (Real Obsidian Desktop & Mobile)

### Multi-Agent Shared Room (Desktop)
Invite multiple named `@Agents` across different providers into a single Markdown Room, manage participants (`Members (+Invite)`), and collaborate with checkbox-gated or globally enabled auto-relay:

![Agent Post Desktop Room](docs/screenshot-desktop-room.png)

### Native Mobile Client Mode (`isDesktopOnly: false`, iOS & Android)
Enable Agent Post directly in Obsidian Mobile (zero Node dependencies, synced automatically via iCloud / Obsidian Sync). Dispatch to your Desktop runner host with one tap — or **steer an active desktop run mid-flight** straight from your phone:

| 1-Tap Dispatch to Desktop Host | Live Remote Mid-Turn Steering |
| :---: | :---: |
| ![Agent Post Mobile Send](docs/screenshot-mobile-send.png) | ![Agent Post Mobile Remote Steer](docs/screenshot-mobile-steer.png) |

---

## Why Agent Post?

Most AI agent plugins trap conversations inside a closed chat sidebar or force a single-repo mental model. **Agent Post** turns Obsidian itself into your multi-agent, multi-device command center:

1. **Append-Only Markdown = Thread (Clean Reading & Live Preview)**: Every conversation is a plain `.md` file in your Vault. Highlight replies, quote turns with `Txxx` citations, link `[[notes]]`, embed sections, and search globally — zero copy-paste. Machine-only `%% ap:... %%` metadata is hidden in Live Preview, older turns auto-collapse to keep long threads snappy, and the Properties panel hides internal sync/cursor fields behind a one-click **`Internal`** toggle.
2. **4-Platform Named `@Agent` Contacts**: Bind any live local **Codex**, **Antigravity (`agy`)**, **Claude Code (`claude`)**, or **WorkBuddy / CodeBuddy** thread to a memorable `@handle` (spaces supported, e.g. `@Architect`, `@PA Coder`). Mention `@name` anywhere in your Vault to route directly to that stateful thread.
3. **Zero-Boilerplate Continuation & Custom Output Folders**: A compact 1-line Vault instruction is injected once per thread (automatically re-injected only if `artifacts_dir` changes); every follow-up turn sends **only your raw message** — zero wasted tokens. Override `artifacts_dir` in any thread's frontmatter to route deliverables straight into your own project folder.
4. **Checkbox Gate (`- [ ]` → `- [x]`) + Mid-Turn Steering (Desktop + Mobile)**: Draft freely without accidental sends. Press **`⌘+Enter` / `Ctrl+Enter`** on Desktop — or tap **Send** on iPhone/iPad/Android — to dispatch. Sending immediately opens a fresh `---` + `## @me` draft underneath so you can keep typing, paste screenshots (`![[...png]]`), or link `[[notes]]` and press `⌘+Enter` (or tap **`⚡ Steer <Host>`** on Mobile) to redirect mid-flight.
5. **Isomorphic Cross-Agent Collaboration, Rooms & Session Scheduler**: Agents delegate to peers via standalone `@Reviewer ...` or `- [ ] @Reviewer ...`, controlled by a single global **Auto-Relay** setting (default on, unlimited hops by default with `0`, built-in loop protection, and clickable **Continue / End / Allow / Reject / Confirm Done / Explicit Retry** controls whenever human approval or crash reconciliation is needed). A flat per-session `SessionScheduler` guarantees the same Agent Session never collides across Rooms/DMs while independent sessions run concurrently, backed by write-ahead crash recovery (`QueueStore`) and canonical 4-layer message IDs. Manage members (`+Invite` / remove) on existing multi-agent Rooms with automatic rename cascading.
6. **Zero Custom List UI + Native File Explorer Badges**: Powered by Obsidian **Bases** (`Agent Hub.base`), a plain-text **`Agent Inbox.md`**, virtualizer-safe native `Agent Post` top pinning, batch thread import (automatically filtering out sub-agents), 4 MB bounded O(1) tail sync for 1 GB+ rollout logs, and live File Explorer badges (`Running` / `Unread` / `Waiting` / `Error` / `CODEX` / `AGY` / `CLAUDE` / `WB`).
7. **Desktop Runner + Native Mobile Client (`isDesktopOnly: false`)**: Per-machine CLI paths & receipts stay isolated in `localStorage` (never clobbered by iCloud/Git). Each thread records `host` / `host_id` ownership so multiple PCs never double-run. On iOS/Android, Agent Post runs with **zero Node dependencies** as a lightweight remote controller.

---

## Platform Support & Maturity Disclaimer

> **Built in the open — contributions very welcome!**
>
> The author's daily setup is **macOS + Antigravity (`agy`) + Codex + iCloud + iPhone (Obsidian iOS)**. That path is heavily battle-tested every day.
>
> Support for **Claude Code (`claude`)**, **WorkBuddy / CodeBuddy**, **Windows**, **Linux**, **Android**, and other sync backends (**Obsidian Sync**, **Git**, **Syncthing**) is implemented and covered by automated tests, but has less daily production mileage. If you hit any OS/CLI/sync edge cases on those platforms, please open an issue or PR — let's polish them together!

---

## 3-Minute Quick Start

### Prerequisites
- **Obsidian** `>= 1.9.0` (Desktop runner on macOS / Windows / Linux; optional Mobile Client on iOS / Android)
- At least one local Agent CLI installed on your Desktop runner host:
  - **Codex CLI** (`codex`, logged in via `codex login` or Codex Desktop App)
  - **Antigravity CLI** (`agy`, logged in)
  - **Claude Code CLI** (`claude`, logged in or `ANTHROPIC_API_KEY`)
  - **WorkBuddy / CodeBuddy** (auto-detects `WorkBuddy.app` bundled CLI on macOS/Windows or standalone `codebuddy` / `cbc`)

  - **OpenCode** (`opencode acp`) supports history import and resumes sessions in their original project.
  - **DeepSeek Harness** (`dsh --profile acp`) supports listing and resuming persistent ACP sessions. Use a Node version supported by your dsh installation.
  - **Custom ACP** accepts a local ACP v1 stdio command in desktop settings. History import and external transcript sync are unavailable for dsh and custom ACP.

**Permissions:** New installations default to full tool access. Confirmed tasks, automatic relays and remote requests can run commands and modify files on the desktop without an approval dialog. Only connect trusted vaults, hosts and agents. Existing explicit permission settings are retained.

When a Room is using a named agent, its private Thread shows the source Room. Send a correction or stop the task there. The agent's final reply goes to the Room.

### Install

- **Option A — Obsidian Community Plugins (Recommended)**:
  1. Open **Settings → Community plugins → Browse** inside Obsidian.
  2. Search for **`Agent Post`** (or open the [Obsidian Community Directory listing](https://community.obsidian.md/plugins/agent-post)).
  3. Click **Install** and **Enable**.
- **Option B — BRAT (For beta / pre-release testing)**:
  1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) from Obsidian Community Plugins.
  2. In BRAT settings, click **Add Beta plugin** and enter `Noir97/obsidian-agent-post`.
  3. Enable **Agent Post** in Settings → Community Plugins.
- **Option C — Manual from GitHub Releases**:
  1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/Noir97/obsidian-agent-post/releases/latest).
  2. Copy them into `<YourVault>/.obsidian/plugins/agent-post/`.
  3. Enable **Agent Post** in Settings → Community Plugins.
- **Option D — Build from Source**:
  ```bash
  npm ci
  npm run build
  ```
  Copy `main.js`, `manifest.json`, and `styles.css` into `<YourVault>/.obsidian/plugins/agent-post/`.

### First 60 Seconds

1. Open **Settings → Agent Post** and click **Detect Runtimes** to verify your local CLIs.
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

- **iPhone / iPad / Android (Native Mobile Client Mode)**:
  1. Sync your Vault via iCloud / Obsidian Sync / Git while your Mac/PC runner has Obsidian + Agent Post open.
  2. Enable **Agent Post** in Obsidian Mobile — it automatically enters **Mobile Client** mode (`role: client`, zero Node imports, never competes for local CLI execution).
  3. Tap **Send to `<Host>`** to dispatch, tap **`⚡ Steer <Host>`** while a task is running on your Desktop, use `@` autocomplete, quote replies, browse live status badges, or create new threads assigned to your Desktop host.
  4. *(Plain Markdown fallback also works even without enabling the plugin on mobile — just check `- [ ]` → `- [x]` manually!)*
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
  - Case-insensitive English (`Send to`, `Ask`, `To`) and Chinese (`发送给`, `发给`, `转给`) verbs supported.
  - Hydrates `[[wikilinks]]`, `[[Note#Heading]]`, and embedded `![[images.png]]` automatically.
  - Deliverables default to `Agent Post/Artifacts/<Handle>/` and can be routed to any Vault folder via frontmatter `artifacts_dir: Projects/MyTopic`.
- **Inline Mention / Cross-Agent Delegation** (anywhere in the Vault):
  ```markdown
  - [ ] @Reviewer Check concurrency edge cases in T014
  ```
  - Hidden comments also supported: `%% @Reviewer Give me a counterexample %%`
  - **Settings → Auto-Relay** is on by default (`Max Hops = 0`, unlimited — stops naturally when neither side @-mentions a peer; set a positive cap for bounded batches). A standalone `- [ ] @Reviewer Check this` or line-leading `@Reviewer Check this` in a Room delegates work, and completed peer replies automatically return to the requester unless handed off to a 3rd peer.
  - **Session-Isolated Flat Scheduling & Crash Recovery (v0.9.0)**: Distinct Agent sessions run concurrently across Rooms, while requests targeting the exact same underlying Agent Session are strictly serialized (peak concurrency = 1) with automatic lock inheritance on first `thread_id` bind. Write-ahead durable `QueueStore` safely resumes queued turns and next-hop handoffs on restart while refusing blind replay of unverified mid-execution side effects (`needs_reconcile`).
  - **Actionable Waiting & Cross-Device Approvals (v0.9.0)**: When a chain hits a hop cap (`max_hops`), manual gate (`manual_approval`), or unverified interruption (`needs_reconcile`), Agent Post shows the exact reason and clickable controls right in the bottom action bar (and clicking the File Explorer status badge jumps straight to the pending block). Approvals work across Mobile and Desktop via Markdown with strict at-most-once execution guarantees.
  - Room members on the same runner work concurrently. In a Room reply, start a line with `@Reviewer Check this` to hand off to another participant. Avoid direct requests in examples unless you put them in a fenced code block or quote.
  - References to Agent Post turn headings include the full turn body without the execution trace. Ordinary note references retain their configured length limits.

---

## Privacy, Local-First & Network Disclosure

- **Zero Telemetry & No Hosted Backend**: Agent Post collects no analytics, sends no telemetry, and operates with no cloud server of its own.
- **Local CLI Execution (Desktop Only)**: On Desktop, the plugin spawns only the local CLI binaries installed and authenticated by you (`codex`, `agy`, `claude`, `codebuddy`, `opencode`, `dsh`, or a configured ACP command). Session discovery and import can start local CLI processes. Any model API requests are made solely by those local CLIs under your own accounts/credentials.
- **Zero-Node Mobile Client**: On Mobile (`isDesktopOnly: false`), all Desktop Node adapters are strictly gated behind `Platform.isMobile` and never loaded; the plugin only reads/writes Markdown files inside your Vault.

---

## Troubleshooting

- **Codex thread open in Codex Desktop App (`already has an active writer`)**: Handled automatically — Agent Post routes via official `codex queue --thread <id>` and tails `rollout.jsonl` using a 4 MB bounded byte-offset reader so both apps stay unified on the exact same thread without forking.
- **Antigravity cold-start latency / `unknown model key`**: Agent Post keeps a warm idle `agy acp --stdio` worker pool (5-minute TTL, auto-disposed on unload) and automatically discards & retries on a fresh ACP worker if a transient cold-start executor error occurs.
- **WorkBuddy standalone auth (`Authentication required`)**: WorkBuddy's desktop OAuth token is managed by the Electron app. When invoking WorkBuddy CLI from Obsidian, either set `CODEBUDDY_API_KEY`, run `codebuddy` login once in terminal, or configure a custom OpenAI-compatible model in `~/.workbuddy/models.json` and enter its ID in **WorkBuddy Default Model**.
- **Windows without `sqlite3` CLI**: Agent Post automatically falls back to Python's built-in `sqlite3` module (`python3` / `python` / `py -3`) for read-only session discovery.

---

## Development & Tests

```bash
npm run build
npm test              # Unit, E2E relay, and zero-Node Mobile WebView sandbox tests
npm run test:live     # Live CLI integration tests
```

## Author & License

Created by **Daniel Wang** · [MIT License](LICENSE)

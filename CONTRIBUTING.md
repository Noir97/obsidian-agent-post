# Contributing to Agent Post

Thanks for your interest in contributing to **Agent Post**!

## Platform Testing Context

The maintainer's daily driver is **macOS + Antigravity (`agy`) + Codex + iCloud + iPhone (Obsidian iOS)**. Contributions and bug reports are especially welcome for:

- **Claude Code (`claude`)** and **WorkBuddy / CodeBuddy** adapter edge cases
- **Windows** and **Linux** desktop CLI path/spawn/SQLite quirks
- **Android** Obsidian Mobile client behavior
- **Obsidian Sync**, **Git**, and **Syncthing** vault sync workflows

## Local Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

To test directly in a local Obsidian vault:

```bash
node scripts/install-to-vault.mjs "/path/to/YourVault"
```

## Guidelines

- **Keep Mobile zero-Node**: Never add top-level static imports of Node.js built-ins (`fs`, `child_process`, `os`, `path`) in files imported by `src/main.ts` outside `src/adapters/desktopAdapters.ts`. `tests/mobile_client.test.ts` enforces this in a zero-Node sandbox.
- **Follow Obsidian plugin conventions**: Use Obsidian's `createEl` / `createDiv` / `createSpan`, `new Setting(el).setHeading()`, `app.fileManager.trashFile()`, and CSS classes instead of inline styles or `!important`.
- **Keep changes minimal and tested**: Run `npm run typecheck && npm run build && npm test` before opening a PR.

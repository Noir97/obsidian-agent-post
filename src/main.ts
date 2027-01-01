import {
  App,
  Editor,
  editorLivePreviewField,
  FileSystemAdapter,
  getLanguage,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  TAbstractFile,
  TFile,
} from "obsidian";
import { EditorView } from "@codemirror/view";
import {
  AgentAdapter,
  AgentPostSettings,
  DEFAULT_SETTINGS,
  KnownHostRecord,
  LocalDeviceConfig,
  ProviderId,
  ReceiptRecord,
  RuntimeStatus,
  VaultBridge,
  VaultFileStat,
} from "./types";
import { AgentPostSettingTab } from "./settings";
import {
  registerObsidianLanguageProvider,
  setUiLocalePreference,
  t,
} from "./i18n";
import { ContactsRegistry } from "./registry/contacts";
import { ReceiptStore } from "./registry/receipts";
import {
  DeviceRuntimeHints,
  evaluateHostOwnership,
  loadLocalDeviceConfig,
  loadLocalReceipts,
  saveLocalDeviceConfig,
  saveLocalReceipts,
  toKnownHostRecord,
} from "./registry/device";
import { createMobileNoopAdapters } from "./adapters/noop";
import { RelayEngine } from "./engine/relay";
import { ExternalSyncEngine } from "./engine/sync";
import { renderAgentHubBase } from "./protocol/bases";
import {
  appendToDraftZone,
  buildWikilink,
  findNearestTurnHeading,
  formatQuotedSelectionSnippet,
  formatTimestamp,
  renderInitialInbox,
  renderNewRoomDocument,
  renderNewThreadDocument,
  syncRoomRenamedHandle,
  syncStaleDraftGateHandle,
  updateRoomParticipants,
} from "./protocol/formatter";
import { splitFrontmatter, updateFrontmatter } from "./protocol/frontmatter";
import {
  findDraftZone,
  UNCHECKED_DRAFT_GATE_RE,
  validateHandle,
} from "./protocol/markdown";
import { AgentMentionSuggest } from "./ui/mentionSuggest";
import {
  createThreadActionBarExtension,
  refreshThreadWidgetEffect,
} from "./ui/threadWidget";
import { FileExplorerStatusDecorator } from "./ui/fileExplorerBadges";
import {
  BatchImportSelection,
  BatchImportThreadsModal,
  BindThreadNameModal,
  ContactPickerModal,
  ExternalThreadPickerModal,
  ManageRoomParticipantsModal,
  NewNamedAgentModal,
  NewRoomModal,
  QuickCreateOrBindModal,
  RenameAgentModal,
} from "./ui/modals";

interface PersistedPluginData {
  settings?: Partial<AgentPostSettings>;
  receipts?: Record<string, ReceiptRecord>;
}

class ObsidianVaultBridge implements VaultBridge {
  constructor(private app: App) {}

  getVaultRootPath(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return typeof process !== "undefined" && typeof process.cwd === "function"
      ? process.cwd()
      : "";
  }

  async exists(filePath: string): Promise<boolean> {
    return Boolean(this.app.vault.getAbstractFileByPath(filePath));
  }

  async read(filePath: string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    return this.app.vault.read(file);
  }

  async create(filePath: string, content: string): Promise<void> {
    const dir = filePath.includes("/")
      ? filePath.slice(0, filePath.lastIndexOf("/"))
      : "";
    if (dir) await this.ensureFolder(dir);
    await this.app.vault.create(filePath, content);
  }

  async modify(filePath: string, content: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    await this.app.vault.modify(file, content);
  }

  async process(filePath: string, fn: (data: string) => string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`文件不存在：${filePath}`);
    }
    return this.app.vault.process(file, fn);
  }

  async ensureFolder(folderPath: string): Promise<void> {
    const normalized = folderPath.replace(/^\/+|\/+$/g, "");
    if (!normalized) return;
    const parts = normalized.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {
          // Folder may already exist due to concurrent creation
        }
      }
    }
  }

  async listMarkdownFiles(): Promise<VaultFileStat[]> {
    return this.app.vault.getMarkdownFiles().map((f) => ({
      path: f.path,
      mtime: f.stat.mtime,
      size: f.stat.size,
    }));
  }

  async resolveLinkPath(
    linkPath: string,
    sourcePath: string
  ): Promise<string | null> {
    const file = this.app.metadataCache.getFirstLinkpathDest(
      linkPath,
      sourcePath
    );
    return file ? file.path : null;
  }

  getActiveFilePath(): string | null {
    // Only consider a file actively read when this Obsidian window actually has focus;
    // leaving a Thread open on an unfocused Mac must not swallow `unread` badges on Mobile.
    if (
      typeof document !== "undefined" &&
      typeof document.hasFocus === "function" &&
      !document.hasFocus()
    ) {
      return null;
    }
    return this.app.workspace.getActiveFile()?.path ?? null;
  }
}

export default class AgentPostPlugin extends Plugin {
  readonly isMobileClient = Boolean(Platform?.isMobile);
  settings: AgentPostSettings = { ...DEFAULT_SETTINGS };
  deviceConfig!: LocalDeviceConfig;
  private deviceHints: DeviceRuntimeHints = {};
  private vaultBridge!: ObsidianVaultBridge;
  private contacts!: ContactsRegistry;
  private receipts!: ReceiptStore;
  private codexAdapter!: AgentAdapter;
  private agyAdapter!: AgentAdapter;
  private claudeAdapter!: AgentAdapter;
  private workbuddyAdapter!: AgentAdapter;
  private disposeDesktopAdapters?: () => void;
  private relay!: RelayEngine;
  private syncEngine!: ExternalSyncEngine;
  private fileExplorerBadges!: FileExplorerStatusDecorator;
  private statusBarEl: HTMLElement | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private syncTimerId: number | null = null;
  private externalRunPollTimerId: number | null = null;
  private savedReceiptsCache: Record<string, ReceiptRecord> = {};
  private internalCreates = new Set<string>();
  private internalRenames = new Set<string>();
  private recentExternalCreates = new Map<string, number>();
  private activeStubModalPath: string | null = null;
  private activeRunListeners = new Set<() => void>();

  async onload(): Promise<void> {
    registerObsidianLanguageProvider(() =>
      typeof getLanguage === "function" ? getLanguage() : null
    );
    await this.loadPluginData();
    setUiLocalePreference(this.settings.uiLanguage || "auto");

    let adapters: Record<ProviderId, AgentAdapter>;
    if (this.isMobileClient) {
      this.deviceHints = {
        isMobile: true,
        isIos: Boolean(Platform?.isIosApp),
        isAndroid: Boolean(Platform?.isAndroidApp),
      };
      adapters = createMobileNoopAdapters();
    } else {
      // Lazily load Node/CLI adapters ONLY on Desktop so Obsidian Mobile (iOS/Android WebView)
      // never evaluates `require("child_process" | "fs" | "os")`.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const desktopMod = require("./adapters/desktopAdapters") as typeof import("./adapters/desktopAdapters");
      const hostInfo = desktopMod.getDesktopHostInfo();
      this.deviceHints = {
        isMobile: false,
        hostName: hostInfo.hostName,
        platform: hostInfo.platform,
        hostPrefix: hostInfo.hostPrefix,
      };
      const bundle = desktopMod.createDesktopAdapters(() => this.deviceConfig);
      adapters = bundle.adapters;
      this.disposeDesktopAdapters = bundle.dispose;
    }

    this.deviceConfig = loadLocalDeviceConfig(
      {
        codexPath: this.settings.codexPath,
        agyPath: this.settings.agyPath,
        claudePath: this.settings.claudePath,
        workbuddyPath: this.settings.workbuddyPath,
      },
      this.deviceHints
    );
    const vaultKey = this.app.vault.getName() || "default";
    this.savedReceiptsCache = loadLocalReceipts(
      vaultKey,
      this.savedReceiptsCache
    );
    await this.registerLocalHostInVault();

    this.vaultBridge = new ObsidianVaultBridge(this.app);
    this.contacts = new ContactsRegistry();
    this.receipts = new ReceiptStore({
      load: async () => this.savedReceiptsCache,
      save: async (recs) => {
        this.savedReceiptsCache = recs;
        saveLocalReceipts(vaultKey, recs);
      },
    });
    await this.receipts.init();

    this.codexAdapter = adapters.codex;
    this.agyAdapter = adapters.agy;
    this.claudeAdapter = adapters.claude;
    this.workbuddyAdapter = adapters.workbuddy;

    this.relay = new RelayEngine(
      this.vaultBridge,
      this.contacts,
      this.receipts,
      adapters,
      () => this.settings,
      {
        onActiveRunsChange: () => {
          this.refreshStatusBar();
          this.refreshActiveEditorWidgets();
          for (const listener of Array.from(this.activeRunListeners)) {
            try {
              listener();
            } catch {
              // ignore stale listener
            }
          }
        },
        onNotice: (msg) => new Notice(msg, 6000),
        onRegistryUpdated: () => this.refreshStatusBar(),
        onDocumentCommitted: (fp, reason) => {
          const active = this.app.workspace.getActiveFile();
          if (active?.path === fp) {
            // Keep viewport pinned to the bottom draft zone after vault.process writes
            // (prevents Obsidian from snapping scrollTop back to line 1 on error/reply updates).
            window.setTimeout(() => {
              this.scrollActiveAgentDocToBottom(fp, reason !== "reply");
            }, 60);
            window.setTimeout(() => {
              this.scrollActiveAgentDocToBottom(fp, false);
            }, 190);
          }
        },
      },
      () => this.deviceConfig
    );

    this.syncEngine = new ExternalSyncEngine(
      this.vaultBridge,
      this.contacts,
      adapters,
      this.relay,
      () => this.settings,
      () => this.deviceConfig
    );

    this.fileExplorerBadges = new FileExplorerStatusDecorator(
      this.app,
      this.contacts,
      (fp) => this.relay.getActiveRunForFile(fp),
      (fp) => this.syncEngine.getExternalRunForFile(fp),
      () => this.settings
    );

    // 1. Settings tab
    this.addSettingTab(new AgentPostSettingTab(this.app, this));

    // 2. Native `@` autocomplete across the entire Vault
    this.registerEditorSuggest(new AgentMentionSuggest(this.app, this.contacts));

    // 3. Minimal CM6 footer action bar ONLY on agent-thread / agent-room docs
    this.registerEditorExtension(
      createThreadActionBarExtension({
        getActiveFilePath: () => this.app.workspace.getActiveFile()?.path ?? null,
        getActiveRun: (fp) => this.relay.getActiveRunForFile(fp),
        getExternalRun: (fp) => this.syncEngine.getExternalRunForFile(fp),
        getRemoteOwnerLabel: (fp) => this.getRemoteOwnerLabelForFile(fp),
        getRemoteRunningOwner: (fp) => this.getRemoteRunningOwnerForFile(fp),
        getAutoCollapseKeepTurns: () => this.settings.autoCollapseKeepTurns ?? 6,
        isMobile: () => this.isMobileClient,
        livePreviewField: editorLivePreviewField,
        subscribeActiveRuns: (listener) => {
          this.activeRunListeners.add(listener);
          return () => this.activeRunListeners.delete(listener);
        },
        onTriggerSend: (fp) => void this.confirmAndSendFile(fp),
        onCancelRun: (fp) => {
          const stopped = this.relay.cancelAllRunsForFile(fp);
          if (stopped > 0) new Notice(t("notice.stoppedRun"));
        },
        onSwitchTarget: (fp) => this.openSwitchTargetPicker(fp),
        onManageRoomParticipants: (fp) =>
          void this.openManageRoomParticipantsModal(fp),
      })
    );

    // 4. Minimal status bar indicator (click opens Agent Inbox) + left ribbon launcher
    this.statusBarEl = this.addStatusBarItem?.() ?? null;
    if (this.statusBarEl) {
      this.statusBarEl.addClass("ap-status-bar");
      this.statusBarEl.onClickEvent(() => void this.openInbox());
    }
    this.refreshStatusBar();

    this.addRibbonIcon("mail", t("ribbon.launcher"), () => {
      this.openQuickLauncher();
    });

    // 5. Commands
    this.registerCommands();

    // 6. Vault & workspace lifecycle hooks after layout is ready
    this.app.workspace.onLayoutReady(async () => {
      await this.ensureWorkspaceFiles(false);
      await this.contacts.rebuildFromVault(this.vaultBridge);
      this.refreshStatusBar();

      const conflicts = this.contacts.getConflicts();
      if (conflicts.length > 0) {
        new Notice(
          `Agent Post 检测到重名 @handle 冲突：${conflicts.map((c) => "@" + c.handle).join(", ")}`,
          8000
        );
      }

      // Intercept clicks on Obsidian Bases' built-in `+ New` button ONLY inside Agent Hub.base
      // so Bases never creates an empty `未命名.md` or flashes its inline popover card.
      this.registerDomEvent(
        document,
        "mousedown",
        (evt: MouseEvent) => this.handleBasesNewButtonEvent(evt, false),
        { capture: true }
      );
      this.registerDomEvent(
        document,
        "click",
        (evt: MouseEvent) => this.handleBasesNewButtonEvent(evt, true),
        { capture: true }
      );

      // Capture-phase ⌘+Enter / Ctrl+Enter on `window` inside agent-thread / agent-room editors
      // (Obsidian's HotkeyManager binds Mod+Enter on `window` capture and calls stopPropagation(),
      // so listening on `window` capture ensures ⌘+Enter reliably fires on Agent docs).
      this.registerDomEvent(
        window,
        "keydown",
        (evt: KeyboardEvent) => this.handleAgentDocSendHotkey(evt),
        { capture: true }
      );

      // Register live vault watchers
      this.registerEvent(
        this.app.vault.on("modify", (f) => this.handleVaultModify(f))
      );
      this.registerEvent(
        this.app.vault.on("create", (f) => this.handleVaultCreate(f))
      );
      this.registerEvent(
        this.app.vault.on("delete", (f) => {
          this.contacts.removeFile(f.path);
          this.refreshStatusBar();
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", async (f, oldPath) => {
          this.contacts.removeFile(oldPath);
          if (f instanceof TFile && f.extension === "md") {
            const isInternal = this.internalRenames.has(f.path);
            let content = await this.app.vault.read(f);
            const { data } = splitFrontmatter(content);
            const stemCheck = validateHandle(f.basename);
            const newStem = stemCheck.normalized;
            const inThreadsFolder = f.path.startsWith(
              `${this.settings.threadsFolder}/`
            );
            if (
              !isInternal &&
              inThreadsFolder &&
              data.type === "agent-thread" &&
              stemCheck.ok &&
              typeof data.handle === "string" &&
              data.handle.trim() !== newStem
            ) {
              const oldHandle = data.handle.trim().replace(/^@+/, "");
              const oldHandleLower = oldHandle.toLowerCase();
              const conflict = this.contacts.resolve(newStem);
              if (!conflict || conflict.isBuiltin || conflict.filePath === f.path) {
                const knownWithoutOld = this.contacts.getKnownHandlesSet();
                knownWithoutOld.delete(oldHandleLower);
                await this.vaultBridge.process(f.path, (doc) => {
                  const updatedFm = updateFrontmatter(doc, { handle: newStem });
                  return syncStaleDraftGateHandle(updatedFm, knownWithoutOld);
                });
                content = await this.vaultBridge.read(f.path);
                const updatedRooms = await this.syncRenamedHandleAcrossRooms(
                  oldHandle,
                  newStem
                );
                if (updatedRooms > 0) {
                  new Notice(
                    `已将 @${oldHandle} → @${newStem} 同步更新至 ${updatedRooms} 个讨论室`
                  );
                }
              }
            }
            this.contacts.upsertFromDocument(f.path, content);
          }
          this.refreshStatusBar();
        })
      );
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (!(file instanceof TFile) || file.extension !== "md") return;
          const contact = this.contacts.getByFilePath(file.path);
          if (contact) {
            menu.addItem((item) =>
              item
                .setTitle(t("menu.renameAgent", { handle: contact.handle }))
                .setIcon("pencil")
                .onClick(() => this.openRenameAgentModal(file, contact.handle))
            );
            return;
          }
          const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
          if (fm?.type === "agent-room") {
            menu.addItem((item) =>
              item
                .setTitle(t("menu.manageRoom"))
                .setIcon("users")
                .onClick(() => void this.openManageRoomParticipantsModal(file.path))
            );
          }
        })
      );
      this.registerEvent(
        this.app.workspace.on("editor-menu", (menu, editor, info) => {
          const selection = editor.getSelection().trim();
          if (!selection) return;
          const file = info.file;
          if (!file || file.extension !== "md") return;
          const isAgentDoc = this.isAgentDocument(file, editor);

          if (isAgentDoc) {
            menu.addItem((item) =>
              item
                .setTitle(t("menu.quoteSelection"))
                .setIcon("quote-glyph")
                .onClick(() => void this.quoteSelectionToCurrentThread(editor, file))
            );
            menu.addItem((item) =>
              item
                .setTitle(t("menu.forwardSelection"))
                .setIcon("send")
                .onClick(() => this.openSendSelectionToAgent(editor, file))
            );
          } else {
            menu.addItem((item) =>
              item
                .setTitle(t("menu.deliverSelection"))
                .setIcon("send")
                .onClick(() => this.openSendSelectionToAgent(editor, file))
            );
          }
        })
      );
      this.registerEvent(
        this.app.metadataCache.on("changed", (file) => {
          if (file instanceof TFile && file.extension === "md") {
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
            if (fm?.type === "agent-thread" || fm?.type === "agent-room") {
              this.fileExplorerBadges.scheduleRefresh();
              if (this.app.workspace.getActiveFile()?.path === file.path) {
                this.refreshActiveEditorWidgets();
              }
            }
          }
        })
      );
      this.registerEvent(
        this.app.workspace.on("layout-change", () => {
          this.fileExplorerBadges.scheduleRefresh();
        })
      );
      this.registerEvent(
        this.app.workspace.on("file-open", (file) => {
          if (file) {
            void this.markOpenedThreadAsRead(file);
            void this.maybeScrollAgentDocToBottom(file);
          }
        })
      );

      this.fileExplorerBadges.refresh();

      // Sync any stale bottom checkbox handles after renames; only Desktop runners
      // backfill local thread ownership, scan pending triggers, or poll local CLI sessions.
      await this.syncAllStaleDraftGateHandles();
      if (!this.isMobileClient) {
        void this.backfillLocalLegacyThreadHosts();
        void this.relay.processAllPendingFiles();
        this.restartSyncTimer();
        this.startExternalRunPollTimer();
      }
    });
  }

  onunload(): void {
    this.fileExplorerBadges?.destroy();
    for (const t of this.debounceTimers.values()) {
      clearTimeout(t);
    }
    this.debounceTimers.clear();
    if (this.syncTimerId !== null) {
      window.clearInterval(this.syncTimerId);
      this.syncTimerId = null;
    }
    if (this.externalRunPollTimerId !== null) {
      window.clearInterval(this.externalRunPollTimerId);
      this.externalRunPollTimerId = null;
    }
    for (const run of this.relay?.getActiveRuns() ?? []) {
      run.abortController.abort();
    }
    this.disposeDesktopAdapters?.();
  }

  private getAdapter(provider: ProviderId) {
    if (provider === "codex") return this.codexAdapter;
    if (provider === "agy") return this.agyAdapter;
    if (provider === "claude") return this.claudeAdapter;
    return this.workbuddyAdapter;
  }

  async detectRuntimes(): Promise<RuntimeStatus[]> {
    return Promise.all([
      this.codexAdapter.detectRuntime(),
      this.agyAdapter.detectRuntime(),
      this.claudeAdapter.detectRuntime(),
      this.workbuddyAdapter.detectRuntime(),
    ]);
  }

  async ensureWorkspaceFiles(forceResetBase: boolean): Promise<void> {
    await this.vaultBridge.ensureFolder(this.settings.threadsFolder);
    await this.vaultBridge.ensureFolder(this.settings.roomsFolder);
    await this.vaultBridge.ensureFolder(this.settings.artifactsFolder);

    if (forceResetBase || !(await this.vaultBridge.exists(this.settings.basePath))) {
      const baseContent = renderAgentHubBase();
      if (await this.vaultBridge.exists(this.settings.basePath)) {
        await this.vaultBridge.modify(this.settings.basePath, baseContent);
      } else {
        await this.vaultBridge.create(this.settings.basePath, baseContent);
      }
    }

    if (!(await this.vaultBridge.exists(this.settings.inboxPath))) {
      await this.vaultBridge.create(
        this.settings.inboxPath,
        renderInitialInbox(this.settings.basePath)
      );
    }
  }

  restartSyncTimer(): void {
    if (this.syncTimerId !== null) {
      window.clearInterval(this.syncTimerId);
      this.syncTimerId = null;
    }
    if (this.isMobileClient) return;
    const sec = this.settings.externalSyncIntervalSec;
    if (sec > 0) {
      this.syncTimerId = window.setInterval(() => {
        void this.syncEngine.syncBoundThreads().then((n) => {
          if (n > 0) this.refreshStatusBar();
        });
      }, Math.max(15, sec) * 1000);
      this.registerInterval(this.syncTimerId);
    }
  }

  private startExternalRunPollTimer(): void {
    if (this.externalRunPollTimerId !== null) {
      window.clearInterval(this.externalRunPollTimerId);
      this.externalRunPollTimerId = null;
    }
    const tick = async () => {
      const { changed, newlyFinishedPaths } =
        await this.syncEngine.pollExternalRunStates();
      if (changed) {
        this.refreshStatusBar();
        this.refreshActiveEditorWidgets();
        for (const listener of Array.from(this.activeRunListeners)) {
          try {
            listener();
          } catch {
            // ignore stale listener
          }
        }
      }
      if (newlyFinishedPaths.length > 0) {
        const synced = await this.syncEngine.syncBoundThreads();
        if (synced > 0) {
          this.refreshStatusBar();
        }
      }
    };
    void tick();
    this.externalRunPollTimerId = window.setInterval(() => void tick(), 4000);
    this.registerInterval(this.externalRunPollTimerId);
  }

  refreshStatusBar(): void {
    this.fileExplorerBadges?.scheduleRefresh();
    this.refreshActiveEditorWidgets();
    if (!this.statusBarEl) return;
    if (this.settings.paused) {
      this.statusBarEl.setText(t("status.paused"));
      return;
    }
    const counts = this.contacts.getStatusCounts();
    const runningFiles = new Set<string>();
    for (const r of this.relay.getActiveRuns()) runningFiles.add(r.filePath);
    for (const r of this.syncEngine.getAllExternalRuns()) runningFiles.add(r.filePath);
    const activeRuns = runningFiles.size;
    const parts: string[] = [];
    if (this.isMobileClient) parts.push(t("status.mobileClient"));
    else if (this.deviceConfig?.role === "client") parts.push(t("status.clientOnly"));
    if (counts.unread > 0) parts.push(t("status.unread", { n: counts.unread }));
    if (counts.waiting > 0) parts.push(t("status.waiting", { n: counts.waiting }));
    if (activeRuns > 0) parts.push(t("status.running", { n: activeRuns }));
    if (counts.error > 0) parts.push(t("status.error", { n: counts.error }));
    const conflicts = this.contacts.getConflicts().length;
    if (conflicts > 0) parts.push(t("status.conflict", { n: conflicts }));

    this.statusBarEl.setText(
      parts.length > 0 ? parts.join(" · ") : "📬 Agent Post"
    );
  }

  private refreshActiveEditorWidgets(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    // Trigger StateField rebuild cleanly without modifying document text
    const cm = (view.editor as unknown as { cm?: { dispatch: (tr: unknown) => void } }).cm;
    try {
      cm?.dispatch({ effects: refreshThreadWidgetEffect.of() });
    } catch {
      // ignore if editor is closing
    }
  }

  private openQuickLauncher(stubFile?: TFile): void {
    const cleanupStub = async () => {
      if (!stubFile) return;
      try {
        if (this.app.vault.getAbstractFileByPath(stubFile.path) instanceof TFile) {
          const cur = await this.app.vault.read(stubFile);
          if (isBasesEmptyStub(cur)) {
            await this.app.vault.trash(stubFile, false);
          }
        }
      } catch {
        // ignore if already removed
      } finally {
        if (this.activeStubModalPath === stubFile.path) {
          this.activeStubModalPath = null;
        }
      }
    };

    new QuickCreateOrBindModal(
      this.app,
      (choice) => {
        void cleanupStub();
        if (choice === "bind-external") {
          void this.openBindExternalFlow();
        } else if (choice === "batch-import") {
          void this.openBatchImportFlow();
        } else if (choice === "new-thread") {
          this.openNewThreadModal();
        } else if (choice === "new-room") {
          this.openNewRoomModal();
        }
      },
      () => {
        void cleanupStub();
      },
      this.isMobileClient
    ).open();
  }

  private openNewThreadModal(): void {
    const hosts: KnownHostRecord[] = Object.values(
      this.settings.knownHosts ?? {}
    ).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    const defaultHost =
      this.deviceConfig.role === "runner"
        ? this.deviceConfig.hostId
        : this.settings.defaultHostId || hosts[0]?.hostId || "";

    new NewNamedAgentModal(
      this.app,
      this.settings.defaultProvider,
      hosts,
      defaultHost,
      async (res) => {
        await this.createNamedAgentFile(res);
      }
    ).open();
  }

  private openNewRoomModal(): void {
    new NewRoomModal(
      this.app,
      this.contacts.listAll(true),
      async ({ title, participants, autoBounded }) => {
        await this.vaultBridge.ensureFolder(this.settings.roomsFolder);
        const safeName = title.replace(/[\\/:*?"<>|]/g, "-");
        const path = `${this.settings.roomsFolder}/${safeName}.md`;
        const content = renderNewRoomDocument({
          title,
          participants,
          relayMode: autoBounded ? "auto-bounded" : "human-gated",
          maxHops: this.settings.defaultAutoRelayMaxHops,
        });
        this.internalCreates.add(path);
        try {
          await this.vaultBridge.create(path, content);
        } finally {
          setTimeout(() => this.internalCreates.delete(path), 3000);
        }
        await this.openFile(path);
      }
    ).open();
  }

  private async openBindExternalFlow(): Promise<void> {
    if (this.isMobileClient) {
      new Notice(t("notice.desktopOnlyBind"));
      return;
    }
    const merged = await this.fetchMergedExternalThreads();
    if (merged.length === 0) return;
    new ExternalThreadPickerModal(this.app, merged, (chosen) => {
      new BindThreadNameModal(this.app, chosen, async (opts) => {
        await this.bindExternalThread(chosen, opts);
      }).open();
    }).open();
  }

  private async openBatchImportFlow(): Promise<void> {
    if (this.isMobileClient) {
      new Notice(t("notice.desktopOnlyBatch"));
      return;
    }
    const merged = await this.fetchMergedExternalThreads();
    if (merged.length === 0) return;

    const existingThreadMap = new Map<string, string>();
    const existingHandles = new Set<string>([
      "codex",
      "agy",
      "antigravity",
      "claude",
      "cc",
      "workbuddy",
      "wb",
      "codebuddy",
    ]);
    for (const c of this.contacts.listAll(false)) {
      if (c.threadId) existingThreadMap.set(c.threadId, c.handle);
      existingHandles.add(c.handle.toLowerCase());
      for (const a of c.aliases) existingHandles.add(a.toLowerCase());
    }

    new BatchImportThreadsModal(
      this.app,
      merged,
      existingThreadMap,
      existingHandles,
      async (selections, syncMode) => {
        await this.batchImportExternalThreads(selections, syncMode);
      }
    ).open();
  }

  private async fetchMergedExternalThreads() {
    new Notice("正在读取本机 Codex / Antigravity / Claude Code / WorkBuddy 外部会话...");
    const [codexThreads, agyThreads, claudeThreads, wbThreads] =
      await Promise.all([
        this.codexAdapter.listExternalThreads(300).catch(() => []),
        this.agyAdapter.listExternalThreads(300).catch(() => []),
        this.claudeAdapter.listExternalThreads(300).catch(() => []),
        this.workbuddyAdapter.listExternalThreads(300).catch(() => []),
      ]);
    const merged = [
      ...codexThreads,
      ...agyThreads,
      ...claudeThreads,
      ...wbThreads,
    ].sort((a, b) => b.updatedAt - a.updatedAt);
    if (merged.length === 0) {
      new Notice(
        "未检测到本机外部会话，请先在设置中检查 Codex / AGY / Claude / WorkBuddy 路径。"
      );
    }
    return merged;
  }

  private async batchImportExternalThreads(
    selections: BatchImportSelection[],
    syncMode: "append_from_now" | "recent" | "full"
  ): Promise<void> {
    await this.vaultBridge.ensureFolder(this.settings.threadsFolder);
    let imported = 0;
    const skipped: string[] = [];

    for (const { summary, handle } of selections) {
      const ok = await this.bindExternalThread(
        summary,
        {
          handle,
          description: summary.title.slice(0, 60),
          aliases: [],
          syncMode,
        },
        { openAfter: false, silentNotice: true }
      );
      if (ok) imported++;
      else skipped.push(`@${handle}`);
    }

    this.refreshStatusBar();
    await this.ensureWorkspaceFiles(false);
    await this.openFile(this.settings.basePath);

    const suffix = skipped.length > 0 ? `（跳过 ${skipped.length} 条：${skipped.join(", ")}）` : "";
    new Notice(`已批量导入 ${imported} 条会话到 Agent 通讯录${suffix}`, 6000);
  }

  private registerCommands(): void {
    this.addCommand({
      id: "confirm-and-send-draft",
      name: t("cmd.sendDraft"),
      editorCheckCallback: (checking, _editor, ctx) => {
        const file = ctx.file;
        if (!file) return false;
        const cache = this.app.metadataCache.getFileCache(file);
        const docType = cache?.frontmatter?.type;
        if (docType !== "agent-thread" && docType !== "agent-room") {
          return false;
        }
        if (!checking) {
          void this.confirmAndSendFile(file.path);
        }
        return true;
      },
    });

    this.addCommand({
      id: "new-named-agent-thread",
      name: t("cmd.newThread"),
      callback: () => this.openNewThreadModal(),
    });

    this.addCommand({
      id: "bind-external-thread",
      name: t("cmd.bindExternal"),
      callback: () => void this.openBindExternalFlow(),
    });

    this.addCommand({
      id: "batch-import-external-threads",
      name: t("cmd.batchImport"),
      callback: () => void this.openBatchImportFlow(),
    });

    this.addCommand({
      id: "rename-current-agent",
      name: t("cmd.renameAgent"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        const contact = this.contacts.getByFilePath(file.path);
        if (!contact) return false;
        if (!checking) {
          this.openRenameAgentModal(file, contact.handle);
        }
        return true;
      },
    });

    this.addCommand({
      id: "claim-thread-to-this-host",
      name: t("cmd.claimHost"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        const contact = this.contacts.getByFilePath(file.path);
        if (!contact || this.deviceConfig.role === "client") return false;
        if (!checking) {
          void this.claimThreadToThisHost(file, contact.threadId, contact.provider);
        }
        return true;
      },
    });

    this.addCommand({
      id: "rebind-current-thread",
      name: t("cmd.rebindThread"),
      checkCallback: (checking) => {
        if (this.isMobileClient) return false;
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        const contact = this.contacts.getByFilePath(file.path);
        if (!contact) return false;
        if (!checking) {
          void (async () => {
            const [codexThreads, agyThreads, claudeThreads, wbThreads] =
              await Promise.all([
                this.codexAdapter.listExternalThreads(80).catch(() => []),
                this.agyAdapter.listExternalThreads(80).catch(() => []),
                this.claudeAdapter.listExternalThreads(80).catch(() => []),
                this.workbuddyAdapter.listExternalThreads(80).catch(() => []),
              ]);
            const merged = [
              ...codexThreads,
              ...agyThreads,
              ...claudeThreads,
              ...wbThreads,
            ].sort((a, b) => b.updatedAt - a.updatedAt);
            new ExternalThreadPickerModal(this.app, merged, async (chosen) => {
              await this.vaultBridge.process(file.path, (doc) =>
                updateFrontmatter(doc, {
                  provider: chosen.provider,
                  thread_id: chosen.externalId,
                  app_source: chosen.provider === "agy" ? chosen.appSource ?? "cli" : undefined,
                  updated: formatTimestamp(),
                })
              );
              this.contacts.upsertFromDocument(
                file.path,
                await this.vaultBridge.read(file.path)
              );
              new Notice(
                `已将 @${contact.handle} 换绑至 ${chosen.provider} (${chosen.externalId.slice(0, 10)}…)`
              );
            }).open();
          })();
        }
        return true;
      },
    });

    this.addCommand({
      id: "new-multi-agent-room",
      name: t("cmd.newRoom"),
      callback: () => this.openNewRoomModal(),
    });

    this.addCommand({
      id: "manage-room-participants",
      name: t("cmd.manageRoom"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (fm?.type !== "agent-room") return false;
        if (!checking) {
          void this.openManageRoomParticipantsModal(file.path);
        }
        return true;
      },
    });

    this.addCommand({
      id: "quote-selection-to-current-thread",
      name: t("cmd.quoteSelection"),
      editorCheckCallback: (checking, editor, ctx) => {
        const file = ctx.file;
        if (!file || !this.isAgentDocument(file, editor)) return false;
        if (!editor.getSelection().trim()) return false;
        if (!checking) {
          void this.quoteSelectionToCurrentThread(editor, file);
        }
        return true;
      },
    });

    this.addCommand({
      id: "send-selection-to-agent",
      name: t("cmd.sendSelection"),
      editorCallback: (editor: Editor, ctx) => {
        this.openSendSelectionToAgent(editor, ctx.file ?? undefined);
      },
    });

    this.addCommand({
      id: "switch-draft-target",
      name: t("cmd.switchTarget"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        const cache = this.app.metadataCache.getFileCache(file);
        const docType = cache?.frontmatter?.type;
        if (docType !== "agent-thread" && docType !== "agent-room") return false;
        if (!checking) {
          this.openSwitchTargetPicker(file.path);
        }
        return true;
      },
    });

    this.addCommand({
      id: "sync-external-threads",
      name: t("cmd.syncExternal"),
      callback: async () => {
        if (this.isMobileClient) {
          new Notice(t("notice.desktopOnlySync"));
          return;
        }
        const n = await this.syncEngine.syncBoundThreads();
        this.refreshStatusBar();
        new Notice(n > 0 ? `已从外部会话同步追加 ${n} 条新消息` : "所有已绑定会话均为最新");
      },
    });

    this.addCommand({
      id: "scan-pending-triggers",
      name: t("cmd.scanPending"),
      callback: async () => {
        if (this.isMobileClient) {
          new Notice(t("notice.desktopOnlyScan"));
          return;
        }
        const n = await this.relay.processAllPendingFiles();
        this.refreshStatusBar();
        new Notice(n > 0 ? `已触发处理 ${n} 条待执行请求` : "未发现新的待处理复选框");
      },
    });

    this.addCommand({
      id: "open-agent-inbox",
      name: t("cmd.openInbox"),
      callback: () => void this.openInbox(),
    });

    this.addCommand({
      id: "open-agent-hub-base",
      name: t("cmd.openHub"),
      callback: async () => {
        await this.ensureWorkspaceFiles(false);
        await this.openFile(this.settings.basePath);
      },
    });

    this.addCommand({
      id: "toggle-global-pause",
      name: t("cmd.togglePause"),
      callback: async () => {
        this.settings.paused = !this.settings.paused;
        await this.saveSettings();
        this.refreshStatusBar();
        new Notice(this.settings.paused ? t("notice.paused") : t("notice.resumed"));
      },
    });

    this.addCommand({
      id: "steer-active-run",
      name: t("cmd.steerRun"),
      callback: () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = view?.file;
        if (!view || !file || !this.relay.getActiveRunForFile(file.path)) {
          new Notice(t("notice.noActiveRun"));
          return;
        }
        this.focusBottomDraftLine(file.path);
        new Notice(t("notice.steerPromptHint"), 3000);
      },
    });

    this.addCommand({
      id: "cancel-active-run",
      name: t("cmd.cancelRun"),
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return;
        const n = this.relay.cancelAllRunsForFile(file.path);
        new Notice(n > 0 ? t("notice.cancelSent") : t("notice.noActiveRun"));
      },
    });
  }

  private isAgentDocument(file: TFile, editor?: Editor): boolean {
    const cache = this.app.metadataCache.getFileCache(file);
    const fmType = cache?.frontmatter?.type;
    if (fmType === "agent-thread" || fmType === "agent-room") return true;
    if (editor) {
      const head = editor.getValue().slice(0, 600);
      if (head.includes("type: agent-thread") || head.includes("type: agent-room")) {
        return true;
      }
    }
    return false;
  }

  private async quoteSelectionToCurrentThread(
    editor: Editor,
    file: TFile
  ): Promise<void> {
    const selection = editor.getSelection().trim();
    if (!selection) {
      new Notice("请先选中一段文本");
      return;
    }

    const fromLine = editor.getCursor("from").line;
    const turnHeading = findNearestTurnHeading(editor.getValue(), fromLine);
    const snippet = formatQuotedSelectionSnippet({
      selection,
      sourcePath: file.path,
      turnHeading,
      sameDocument: true,
    });

    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file?.path === file.path) {
      await activeView.save();
    }

    const contact = this.contacts.getByFilePath(file.path);
    const defaultTarget = contact ? `@${contact.handle}` : "@codex";
    await this.vaultBridge.process(file.path, (doc) =>
      appendToDraftZone(doc, snippet, defaultTarget)
    );

    // Scroll cleanly to the bottom and place cursor on the blank line right below the quote
    window.setTimeout(() => {
      this.scrollActiveAgentDocToBottom(file.path, false);
      this.focusLineBelowDraftContent(file.path);
    }, 60);
    window.setTimeout(() => {
      this.scrollActiveAgentDocToBottom(file.path, false);
    }, 180);
  }

  private openSendSelectionToAgent(editor: Editor, sourceFile?: TFile): void {
    const selection = editor.getSelection().trim();
    if (!selection) {
      new Notice("请先选中一段文本");
      return;
    }
    const contacts = this.contacts.listAll(false);
    if (contacts.length === 0) {
      new Notice("通讯录里尚无命名 Agent，请先新建或绑定一个 Agent 会话。");
      return;
    }

    const fromLine = editor.getCursor("from").line;
    const turnHeading = findNearestTurnHeading(editor.getValue(), fromLine);
    const sourcePath = sourceFile?.path;

    new ContactPickerModal(
      this.app,
      contacts,
      "选择要投递到的 @Agent 会话...",
      async (contact) => {
        const sameDocument = Boolean(sourcePath && sourcePath === contact.filePath);
        const snippet = formatQuotedSelectionSnippet({
          selection,
          sourcePath,
          turnHeading,
          sameDocument,
        });
        await this.vaultBridge.process(contact.filePath, (doc) =>
          appendToDraftZone(doc, snippet, `@${contact.handle}`)
        );
        await this.openFile(contact.filePath);
        window.setTimeout(() => {
          this.scrollActiveAgentDocToBottom(contact.filePath, false);
          this.focusLineBelowDraftContent(contact.filePath);
        }, 120);
        new Notice(`已引用到 @${contact.handle} 草稿区，补充问题后按 ⌘↵ 发送`);
      }
    ).open();
  }

  private focusLineBelowDraftContent(filePath: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath || view.getMode() === "preview") {
      return;
    }
    const editor = view.editor;
    const draft = findDraftZone(editor.getValue());
    if (!draft) return;
    // appendToDraftZone leaves 3 blank lines between the quote and `- [ ] 发送给 ...`:
    //   gateLine - 3: blank line terminating the `>` blockquote vertical bar
    //   gateLine - 2: clean typing line outside the blockquote (place cursor here!)
    //   gateLine - 1: blank line before the checkbox gate
    const targetLine = Math.max(draft.headingLine + 1, draft.gateLine - 2);
    editor.setCursor({ line: targetLine, ch: editor.getLine(targetLine).length });
    editor.focus();
  }

  private scrollActiveAgentDocToBottom(
    filePath: string,
    moveCursorToDraft: boolean
  ): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath) return;
    if (view.getMode() === "preview") {
      const scroller = view.containerEl.querySelector<HTMLElement>(
        ".markdown-preview-view"
      );
      const sizer = scroller?.querySelector<HTMLElement>(
        ".markdown-preview-sizer"
      );
      if (!scroller || !sizer) return;
      const blocks = Array.from(sizer.children).filter(
        (el): el is HTMLElement =>
          el instanceof HTMLElement &&
          !el.classList.contains("markdown-preview-pusher") &&
          !el.classList.contains("mod-footer") &&
          el.getBoundingClientRect().height > 0
      );
      const lastEl = blocks[blocks.length - 1];
      if (!lastEl) return;
      const delta =
        lastEl.getBoundingClientRect().bottom -
        (scroller.getBoundingClientRect().bottom - 44);
      if (Math.abs(delta) > 2) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
      return;
    }

    const editor = view.editor;
    const lastLine = editor.lastLine();
    const docText = editor.getValue();
    const draft = findDraftZone(docText);

    if (moveCursorToDraft && draft) {
      const cursorLine =
        draft.headingLine + 2 < draft.gateLine
          ? draft.headingLine + 2
          : Math.min(lastLine, draft.headingLine + 1);
      editor.setCursor({
        line: cursorLine,
        ch: editor.getLine(cursorLine).length,
      });
    }

    const cm = (editor as unknown as { cm?: EditorView }).cm;
    if (!cm?.scrollDOM) return;

    const anchorLine = draft ? Math.max(draft.gateLine, lastLine) : lastLine;
    const cmLine = cm.state.doc.line(Math.min(cm.state.doc.lines, anchorLine + 1));
    cm.dispatch({
      effects: EditorView.scrollIntoView(cmLine.to, { y: "end", yMargin: 48 }),
    });
    window.requestAnimationFrame(() => {
      const scroller = cm.scrollDOM;
      const bar =
        scroller.querySelector<HTMLElement>(".ap-inline-bar-host") ??
        scroller.querySelector<HTMLElement>(".ap-inline-bar");
      const barRect = bar?.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      if (barRect && barRect.height > 0 && scrollerRect.height > 0) {
        const delta = barRect.bottom - (scrollerRect.bottom - 24);
        if (Math.abs(delta) > 2) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        }
      }
    });
  }

  private focusBottomDraftLine(filePath: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath || view.getMode() === "preview") {
      return;
    }
    const editor = view.editor;
    const draft = findDraftZone(editor.getValue());
    if (!draft) return;
    const lastLine = editor.lastLine();
    const cursorLine =
      draft.headingLine + 2 < draft.gateLine
        ? draft.headingLine + 2
        : Math.min(lastLine, draft.headingLine + 1);
    editor.setCursor({ line: cursorLine, ch: editor.getLine(cursorLine).length });
    editor.focus();
  }

  private async confirmAndSendFile(filePath: string): Promise<void> {
    if (!(await this.vaultBridge.exists(filePath))) return;
    // Flush any unsaved editor buffer immediately so fast typing + ⌘+Enter never reads stale disk content
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file?.path === filePath) {
      await activeView.save();
    }
    const content = await this.vaultBridge.read(filePath);
    const draft = findDraftZone(content);
    if (!draft) {
      new Notice(t("notice.noDraftZone"));
      return;
    }
    if (!draft.draftText) {
      const isRunning =
        Boolean(this.relay.getActiveRunForFile(filePath)) ||
        Boolean(this.getRemoteRunningOwnerForFile(filePath));
      new Notice(
        isRunning ? t("notice.emptySteerDraft") : t("notice.emptyDraft")
      );
      this.focusBottomDraftLine(filePath);
      return;
    }

    if (!draft.checked) {
      await this.vaultBridge.process(filePath, (doc) => {
        const lines = doc.split(/\r?\n/);
        const d = findDraftZone(doc);
        if (!d) return doc;
        lines[d.gateLine] = lines[d.gateLine].replace(/\[ \]/, "[x]");
        return lines.join("\n");
      });
    }

    // If this machine is client-only (including Mobile) or the thread belongs to another host,
    // leave `- [x]` in place so the owning desktop runner machine picks it up cleanly via sync.
    const remoteOwner = this.getRemoteOwnerLabelForFile(filePath);
    if (remoteOwner) {
      const isRemoteRunning = Boolean(this.getRemoteRunningOwnerForFile(filePath));
      new Notice(
        isRemoteRunning
          ? t("notice.dispatchedRemoteSteer", { host: remoteOwner })
          : t("notice.dispatchedRemote", { host: remoteOwner }),
        5000
      );
      return;
    }

    // Dispatch immediately without waiting for debounce; move cursor to fresh `## @me` once committed
    this.clearDebounce(filePath);
    const runPromise = this.relay.processFile(filePath);
    window.setTimeout(() => this.focusBottomDraftLine(filePath), 140);
    await runPromise;
  }

  private openSwitchTargetPicker(filePath: string): void {
    new ContactPickerModal(
      this.app,
      this.contacts.listAll(true),
      t("modal.switchTargetPlaceholder"),
      async (contact) => {
        await this.vaultBridge.process(filePath, (doc) => {
          const lines = doc.split(/\r?\n/);
          for (let i = lines.length - 1; i >= 0; i--) {
            if (UNCHECKED_DRAFT_GATE_RE.test(lines[i])) {
              lines[i] = `- [ ] 发送给 @${contact.handle}`;
              return lines.join("\n");
            }
          }
          return doc;
        });
        new Notice(t("notice.targetSwitched", { handle: contact.handle }));
      }
    ).open();
  }

  private async openManageRoomParticipantsModal(
    filePath: string
  ): Promise<void> {
    if (!(await this.vaultBridge.exists(filePath))) return;
    const content = await this.vaultBridge.read(filePath);
    const { data } = splitFrontmatter(content);
    if (data.type !== "agent-room") {
      new Notice(t("notice.notARoom"));
      return;
    }

    const currentParticipants = Array.isArray(data.participants)
      ? data.participants.map((p) => String(p).trim().replace(/^@+/, "")).filter(Boolean)
      : [];
    const currentRelayMode =
      data.relay_mode === "auto-bounded" ? "auto-bounded" : "human-gated";
    const roomTitle =
      filePath.split("/").pop()?.replace(/\.md$/i, "") ?? filePath;

    new ManageRoomParticipantsModal(
      this.app,
      roomTitle,
      currentParticipants,
      currentRelayMode,
      this.contacts.listAll(true),
      async ({ participants, relayMode }) => {
        await this.vaultBridge.process(filePath, (doc) =>
          updateRoomParticipants(doc, participants, relayMode)
        );
        this.refreshStatusBar();
        new Notice(
          t("notice.roomMembersUpdated", {
            n: participants.length,
            members: participants.map((p) => `@${p}`).join(" "),
          })
        );
      }
    ).open();
  }

  private async syncRenamedHandleAcrossRooms(
    oldHandle: string,
    newHandle: string
  ): Promise<number> {
    if (!oldHandle || !newHandle || oldHandle.toLowerCase() === newHandle.toLowerCase()) {
      return 0;
    }
    const files = await this.vaultBridge.listMarkdownFiles();
    let updatedCount = 0;
    for (const f of files) {
      if (f.size > 2_000_000) continue;
      try {
        const content = await this.vaultBridge.read(f.path);
        if (!content.startsWith("---") || !content.includes("agent-room")) {
          continue;
        }
        const next = syncRoomRenamedHandle(content, oldHandle, newHandle);
        if (next !== content) {
          await this.vaultBridge.process(f.path, (doc) =>
            syncRoomRenamedHandle(doc, oldHandle, newHandle)
          );
          updatedCount++;
        }
      } catch {
        // Skip unreadable files safely
      }
    }
    return updatedCount;
  }

  private async createNamedAgentFile(res: {
    handle: string;
    provider: ProviderId;
    description: string;
    aliases: string[];
    hostId?: string;
    hostName?: string;
  }): Promise<void> {
    const existing = this.contacts.resolve(res.handle);
    if (existing && !existing.isBuiltin) {
      new Notice(`通讯录中已存在 @${res.handle}（位于 ${existing.filePath}）`);
      return;
    }

    const assignedHostId =
      res.hostId ||
      (this.deviceConfig.role === "runner"
        ? this.deviceConfig.hostId
        : this.settings.defaultHostId || undefined);
    const assignedHostName =
      res.hostName ||
      (assignedHostId === this.deviceConfig.hostId
        ? this.deviceConfig.hostName
        : assignedHostId
          ? this.settings.knownHosts?.[assignedHostId]?.hostName
          : undefined);

    await this.vaultBridge.ensureFolder(this.settings.threadsFolder);
    const safeName = res.handle.replace(/[\\/:*?"<>|]/g, "-");
    const filePath = `${this.settings.threadsFolder}/${safeName}.md`;
    const content = renderNewThreadDocument({
      handle: res.handle,
      provider: res.provider,
      host: assignedHostName,
      hostId: assignedHostId,
      description: res.description,
      aliases: res.aliases,
      origin: "obsidian",
    });
    this.internalCreates.add(filePath);
    try {
      await this.vaultBridge.create(filePath, content);
    } finally {
      setTimeout(() => this.internalCreates.delete(filePath), 3000);
    }
    this.contacts.upsertFromDocument(filePath, content);
    this.refreshStatusBar();
    await this.openFile(filePath);
    new Notice(`已创建 @${res.handle} (${res.provider})，在文末写下首轮提问并勾选发送即可`);
  }

  private async bindExternalThread(
    summary: {
      provider: ProviderId;
      externalId: string;
      title: string;
      preview: string;
      updatedAt: number;
      appSource?: "cli" | "desktop-app";
      rolloutPath?: string;
      transcriptPath?: string;
    },
    opts: {
      handle: string;
      description: string;
      aliases: string[];
      syncMode: "append_from_now" | "recent" | "full";
    },
    uiOpts: { openAfter?: boolean; silentNotice?: boolean } = {}
  ): Promise<boolean> {
    const existing = this.contacts.resolve(opts.handle);
    if (existing && !existing.isBuiltin) {
      if (!uiOpts.silentNotice) {
        new Notice(`通讯录中已存在 @${opts.handle}，请换一个名称或先解绑原文件。`);
      }
      return false;
    }

    const adapter = this.getAdapter(summary.provider);
    const limit =
      opts.syncMode === "full" ? 40 : opts.syncMode === "recent" ? 10 : 0;

    let initialHistory: Awaited<ReturnType<typeof adapter.fetchExternalTurns>> =
      [];
    let lastSyncedTurn = "";
    try {
      const recent = await adapter.fetchExternalTurns(
        summary,
        undefined,
        Math.max(1, limit)
      );
      if (recent.length > 0) {
        lastSyncedTurn = recent[recent.length - 1].id;
        if (limit > 0) initialHistory = recent;
      }
    } catch {
      // Proceed even if initial history read fails
    }

    await this.vaultBridge.ensureFolder(this.settings.threadsFolder);
    const safeName = opts.handle.replace(/[\\/:*?"<>|]/g, "-");
    const filePath = `${this.settings.threadsFolder}/${safeName}.md`;
    const content = renderNewThreadDocument({
      handle: opts.handle,
      provider: summary.provider,
      threadId: summary.externalId,
      host: this.deviceConfig.hostName,
      hostId: this.deviceConfig.hostId,
      origin: "external",
      appSource: summary.appSource,
      description: opts.description,
      aliases: opts.aliases,
      syncMode: opts.syncMode,
      initialHistory,
      lastSyncedTurn,
    });

    if (await this.vaultBridge.exists(filePath)) {
      if (!uiOpts.silentNotice) {
        new Notice(`文件已存在：${filePath}`);
      }
      return false;
    }

    this.internalCreates.add(filePath);
    try {
      await this.vaultBridge.create(filePath, content);
    } finally {
      setTimeout(() => this.internalCreates.delete(filePath), 3000);
    }
    this.contacts.upsertFromDocument(filePath, content);
    this.refreshStatusBar();
    if (uiOpts.openAfter !== false) {
      await this.openFile(filePath);
    }
    if (!uiOpts.silentNotice) {
      new Notice(
        `已绑定 @${opts.handle} → ${summary.provider} (${summary.externalId.slice(0, 10)}…)`
      );
    }
    return true;
  }

  private handleVaultCreate(file: TAbstractFile): void {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    if (!this.internalCreates.has(file.path)) {
      this.recentExternalCreates.set(file.path, Date.now());
    }
    void this.app.vault.read(file).then((content) => {
      this.contacts.upsertFromDocument(file.path, content);
      this.refreshStatusBar();
      this.maybeInterceptBasesStub(file, content);
    });
  }

  private handleVaultModify(file: TAbstractFile): void {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const fp = file.path;

    // Intercept Obsidian Bases' `+ New` stub right after Bases injects `type: agent-thread`
    const createdAt = this.recentExternalCreates.get(fp);
    if (createdAt && Date.now() - createdAt < 4000) {
      void this.app.vault.read(file).then((content) => {
        this.maybeInterceptBasesStub(file, content);
      });
    }

    this.clearDebounce(fp);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(fp);
      if (fp === this.settings.inboxPath) {
        void this.syncEngine.syncReadReceiptsFromInbox().then((n) => {
          if (n > 0) this.refreshStatusBar();
        });
        return;
      }
      void (async () => {
        if (this.isMobileClient) {
          try {
            const doc = await this.vaultBridge.read(fp);
            this.contacts.upsertFromDocument(fp, doc);
          } catch {
            // ignore transient sync read error
          }
          this.refreshStatusBar();
          if (this.app.workspace.getActiveFile()?.path === fp) {
            this.refreshActiveEditorWidgets();
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            if (view?.file?.path === fp && view.getMode() === "preview") {
              window.setTimeout(
                () => this.scrollActiveAgentDocToBottom(fp, false),
                120
              );
            }
          }
          return;
        }
        const activePath = await this.syncSingleStaleDraftGate(fp);
        await this.relay.processFile(activePath);
        this.refreshStatusBar();
      })();
    }, Math.max(250, this.settings.debounceMs));

    this.debounceTimers.set(fp, timer);
  }

  private openRenameAgentModal(file: TFile, currentHandle: string): void {
    new RenameAgentModal(this.app, currentHandle, async (newHandle) => {
      await this.renameAgentFileAndHandle(file, newHandle);
    }).open();
  }

  private async renameAgentFileAndHandle(
    file: TFile,
    newHandle: string
  ): Promise<string> {
    const existing = this.contacts.resolve(newHandle);
    if (existing && !existing.isBuiltin && existing.filePath !== file.path) {
      new Notice(`通讯录中已存在 @${newHandle}，请换一个名称。`);
      return file.path;
    }

    const oldPath = file.path;
    const parentDir = oldPath.includes("/")
      ? oldPath.slice(0, oldPath.lastIndexOf("/"))
      : this.settings.threadsFolder;
    const safeName = newHandle.replace(/[\\/:*?"<>|]/g, "-");
    const targetPath = parentDir ? `${parentDir}/${safeName}.md` : `${safeName}.md`;

    // 1. Update frontmatter handle + bottom checkbox gate first
    const oldContact = this.contacts.getByFilePath(oldPath);
    const knownWithoutOld = this.contacts.getKnownHandlesSet();
    if (oldContact) {
      knownWithoutOld.delete(oldContact.handle.toLowerCase());
    }
    await this.vaultBridge.process(oldPath, (doc) => {
      const updated = updateFrontmatter(doc, { handle: newHandle });
      return syncStaleDraftGateHandle(updated, knownWithoutOld);
    });

    // 2. Rename file via Obsidian fileManager (auto-updates all [[wikilinks]] & ![[embeds]] across Vault)
    let finalPath = oldPath;
    if (targetPath !== oldPath && !(await this.vaultBridge.exists(targetPath))) {
      this.internalRenames.add(targetPath);
      try {
        await this.app.fileManager.renameFile(file, targetPath);
        finalPath = targetPath;
      } finally {
        setTimeout(() => this.internalRenames.delete(targetPath), 3000);
      }
    }

    this.contacts.removeFile(oldPath);
    if (await this.vaultBridge.exists(finalPath)) {
      this.contacts.upsertFromDocument(
        finalPath,
        await this.vaultBridge.read(finalPath)
      );
    }
    const updatedRooms = oldContact
      ? await this.syncRenamedHandleAcrossRooms(oldContact.handle, newHandle)
      : 0;
    this.refreshStatusBar();
    const roomSuffix =
      updatedRooms > 0 ? `，并同步更新了 ${updatedRooms} 个讨论室` : "";
    new Notice(`已重命名为 @${newHandle}（文件名与引用链接已同步更新${roomSuffix}）`);
    return finalPath;
  }

  private async syncSingleStaleDraftGate(filePath: string): Promise<string> {
    if (!(await this.vaultBridge.exists(filePath))) return filePath;
    const prevContact = this.contacts.getByFilePath(filePath);
    const content = await this.vaultBridge.read(filePath);
    const { data } = splitFrontmatter(content);
    if (data.type !== "agent-thread") return filePath;

    const newHandle =
      typeof data.handle === "string" ? data.handle.trim().replace(/^@+/, "") : "";

    this.contacts.upsertFromDocument(filePath, content);
    const known = this.contacts.getKnownHandlesSet();
    const synced = syncStaleDraftGateHandle(content, known);
    if (synced !== content) {
      await this.vaultBridge.process(filePath, (doc) =>
        syncStaleDraftGateHandle(doc, this.contacts.getKnownHandlesSet())
      );
    }

    // Direction B: if user edited `handle:` in frontmatter of a Threads/ file, auto-rename the .md file too
    if (
      prevContact &&
      newHandle &&
      prevContact.handle !== newHandle &&
      filePath.startsWith(`${this.settings.threadsFolder}/`) &&
      !this.internalRenames.has(filePath)
    ) {
      await this.syncRenamedHandleAcrossRooms(prevContact.handle, newHandle);
      const safeName = newHandle.replace(/[\\/:*?"<>|]/g, "-");
      const targetPath = `${this.settings.threadsFolder}/${safeName}.md`;
      const absFile = this.app.vault.getAbstractFileByPath(filePath);
      if (
        absFile instanceof TFile &&
        targetPath !== filePath &&
        !(await this.vaultBridge.exists(targetPath))
      ) {
        this.internalRenames.add(targetPath);
        try {
          await this.app.fileManager.renameFile(absFile, targetPath);
          this.contacts.removeFile(filePath);
          this.contacts.upsertFromDocument(
            targetPath,
            await this.vaultBridge.read(targetPath)
          );
          return targetPath;
        } finally {
          setTimeout(() => this.internalRenames.delete(targetPath), 3000);
        }
      }
    }

    return filePath;
  }

  private async syncAllStaleDraftGateHandles(): Promise<void> {
    const known = this.contacts.getKnownHandlesSet();
    for (const c of this.contacts.listAll(false)) {
      if (!c.filePath || !(await this.vaultBridge.exists(c.filePath))) continue;
      const content = await this.vaultBridge.read(c.filePath);
      const synced = syncStaleDraftGateHandle(content, known);
      if (synced !== content) {
        await this.vaultBridge.process(c.filePath, (doc) =>
          syncStaleDraftGateHandle(doc, this.contacts.getKnownHandlesSet())
        );
      }
    }
  }

  private maybeInterceptBasesStub(file: TFile, content: string): void {
    if (this.internalCreates.has(file.path)) return;
    if (this.activeStubModalPath === file.path) return;
    const createdAt = this.recentExternalCreates.get(file.path);
    if (!createdAt || Date.now() - createdAt > 4000) return;
    if (!this.isAgentHubOpen()) return;

    if (isBasesEmptyStub(content)) {
      this.recentExternalCreates.delete(file.path);
      this.activeStubModalPath = file.path;
      this.openQuickLauncher(file);
    }
  }

  private handleAgentDocSendHotkey(evt: KeyboardEvent): void {
    if (evt.key !== "Enter") return;
    if (!(evt.metaKey || evt.ctrlKey) || evt.altKey || evt.shiftKey) return;
    if (evt.isComposing) return;

    const target = evt.target;
    if (!(target instanceof HTMLElement) || !target.closest(".cm-editor")) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file;
    if (!view || !file) return;
    if (!view.containerEl.contains(target)) return;

    const cache = this.app.metadataCache.getFileCache(file);
    let docType = cache?.frontmatter?.type;
    if (!docType) {
      const head = view.editor.getValue().slice(0, 600);
      if (head.includes("type: agent-thread")) docType = "agent-thread";
      else if (head.includes("type: agent-room")) docType = "agent-room";
    }
    if (docType !== "agent-thread" && docType !== "agent-room") return;

    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();
    void this.confirmAndSendFile(file.path);
  }

  private handleBasesNewButtonEvent(evt: MouseEvent, openModal: boolean): void {
    const target = evt.target;
    if (!(target instanceof HTMLElement)) return;
    const btn = target.closest(".bases-toolbar-new-item-menu");
    if (!(btn instanceof HTMLElement)) return;
    if (!this.isElementInsideAgentHubLeaf(btn)) return;

    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation();

    if (openModal) {
      this.openQuickLauncher();
    }
  }

  private isElementInsideAgentHubLeaf(el: HTMLElement): boolean {
    let inside = false;
    this.app.workspace.iterateAllLeaves((leaf) => {
      const state = leaf.getViewState();
      const file = (state.state as Record<string, unknown> | undefined)?.file;
      if (file === this.settings.basePath && leaf.view.containerEl.contains(el)) {
        inside = true;
      }
    });
    return inside;
  }

  private isAgentHubOpen(): boolean {
    const active = this.app.workspace.getActiveFile();
    if (active?.path === this.settings.basePath) return true;
    let found = false;
    this.app.workspace.iterateAllLeaves((leaf) => {
      const state = leaf.getViewState();
      if (
        state.state &&
        (state.state as Record<string, unknown>).file === this.settings.basePath
      ) {
        found = true;
      }
    });
    return found;
  }

  private clearDebounce(filePath: string): void {
    const existing = this.debounceTimers.get(filePath);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(filePath);
    }
  }

  private async maybeScrollAgentDocToBottom(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    const cache = this.app.metadataCache.getFileCache(file);
    let docType = cache?.frontmatter?.type;
    if (!docType) {
      const content = await this.app.vault.read(file);
      const { data } = splitFrontmatter(content);
      docType = data.type;
    }
    if (docType !== "agent-thread" && docType !== "agent-room") return;

    const BOTTOM_MARGIN = 44;
    let userInterrupted = false;
    let boundScroller: HTMLElement | null = null;
    const timers: number[] = [];

    const markInterrupted = () => {
      userInterrupted = true;
      for (const id of timers) window.clearTimeout(id);
      timers.length = 0;
    };

    const bindInterruptListeners = (el: HTMLElement | null) => {
      if (!el || boundScroller === el) return;
      boundScroller = el;
      const opts: AddEventListenerOptions = { once: true, passive: true };
      el.addEventListener("wheel", markInterrupted, opts);
      el.addEventListener("pointerdown", markInterrupted, opts);
      el.addEventListener("touchstart", markInterrupted, opts);
    };

    const scrollNow = (isInitial: boolean) => {
      if (userInterrupted) return;
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || view.file?.path !== file.path) return;

      // Respect explicit #heading / #^block jumps (e.g. clicking an Inbox turn link),
      // while ignoring Obsidian's persisted cursor line/scroll history on normal file open.
      const eph = view.leaf.getEphemeralState() as
        | { subpath?: string }
        | undefined;
      if (eph?.subpath) {
        return;
      }

      if (view.getMode() === "preview") {
        const scroller = view.containerEl.querySelector<HTMLElement>(
          ".markdown-preview-view"
        );
        const sizer = scroller?.querySelector<HTMLElement>(
          ".markdown-preview-sizer"
        );
        if (!scroller || !sizer) return;
        bindInterruptListeners(scroller);
        const blocks = Array.from(sizer.children).filter(
          (el): el is HTMLElement =>
            el instanceof HTMLElement &&
            !el.classList.contains("markdown-preview-pusher") &&
            !el.classList.contains("mod-footer") &&
            el.getBoundingClientRect().height > 0
        );
        const lastEl = blocks[blocks.length - 1];
        if (!lastEl) return;
        const delta =
          lastEl.getBoundingClientRect().bottom -
          (scroller.getBoundingClientRect().bottom - BOTTOM_MARGIN);
        if (Math.abs(delta) > 2) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        }
        return;
      }

      const editor = view.editor;
      const lastLine = editor.lastLine();
      const docText = editor.getValue();
      const draft = findDraftZone(docText);

      // Ignore trailing blank lines when finding the visual end of the document
      let lastNonEmptyLine = lastLine;
      while (
        lastNonEmptyLine > 0 &&
        editor.getLine(lastNonEmptyLine).trim() === ""
      ) {
        lastNonEmptyLine--;
      }

      // Place cursor on the blank draft line right below `## @me` so user can type immediately
      const cursorLine =
        draft && draft.headingLine + 2 < draft.gateLine
          ? draft.headingLine + 2
          : draft
            ? Math.min(lastLine, draft.headingLine + 1)
            : lastNonEmptyLine;

      if (isInitial) {
        editor.setCursor({
          line: cursorLine,
          ch: editor.getLine(cursorLine).length,
        });
      }

      const anchorLine = draft
        ? Math.max(draft.gateLine, lastNonEmptyLine)
        : lastNonEmptyLine;

      const cm = (editor as unknown as { cm?: EditorView }).cm;
      if (!cm?.scrollDOM) {
        editor.scrollIntoView(
          {
            from: { line: Math.max(0, anchorLine - 20), ch: 0 },
            to: { line: anchorLine, ch: 0 },
          },
          false
        );
        return;
      }

      bindInterruptListeners(cm.scrollDOM);

      const cmAnchorLine = cm.state.doc.line(
        Math.min(cm.state.doc.lines, anchorLine + 1)
      );
      const anchorPos = cmAnchorLine.to;

      // Align the visual bottom of `.ap-inline-bar` (or the anchor line) to BOTTOM_MARGIN
      // above the viewport bottom so `## @me` stays pinned at the bottom and recent Agent
      // messages fill the upper ~80% of the viewport (never scrolling into Obsidian's 50vh overscroll).
      const alignAnchorToBottom = () => {
        if (userInterrupted) return;
        const scroller = cm.scrollDOM;
        const scrollerRect = scroller.getBoundingClientRect();
        if (scrollerRect.height <= 0) return;

        const bar = scroller.querySelector<HTMLElement>(".ap-inline-bar");
        const barRect = bar?.getBoundingClientRect();
        let anchorBottom: number | null =
          barRect && barRect.height > 0 ? barRect.bottom : null;

        if (anchorBottom === null) {
          const coords = cm.coordsAtPos(anchorPos);
          if (coords) {
            anchorBottom = coords.bottom;
          }
        }
        if (anchorBottom === null) return;

        const targetBottom = scrollerRect.bottom - BOTTOM_MARGIN;
        const delta = anchorBottom - targetBottom;
        if (Math.abs(delta) > 2) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        }
      };

      // Phase 1: ask CM6 to mount & measure lines around the bottom draft zone
      if (isInitial || !cm.scrollDOM.querySelector(".ap-inline-bar")) {
        cm.dispatch({
          effects: EditorView.scrollIntoView(anchorPos, {
            y: "end",
            yMargin: BOTTOM_MARGIN + 48,
          }),
        });
      }

      // Phase 2: pin the rendered bottom edge (`.ap-inline-bar` / gate line) precisely to bottom
      window.requestAnimationFrame(() => {
        alignAnchorToBottom();
        window.requestAnimationFrame(() => alignAnchorToBottom());
      });
    };

    // Run after initial mount and settle once more after Obsidian finishes layout/height measurements
    timers.push(window.setTimeout(() => scrollNow(true), 50));
    timers.push(window.setTimeout(() => scrollNow(false), 180));
    timers.push(window.setTimeout(() => scrollNow(false), 340));
  }

  private async markOpenedThreadAsRead(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    const content = await this.app.vault.read(file);
    const { data } = splitFrontmatter(content);
    if (
      (data.type === "agent-thread" || data.type === "agent-room") &&
      data.status === "unread"
    ) {
      await this.vaultBridge.process(file.path, (doc) =>
        updateFrontmatter(doc, { status: "idle" })
      );
      this.contacts.upsertFromDocument(
        file.path,
        await this.vaultBridge.read(file.path)
      );
      this.refreshStatusBar();
    }
  }

  private async openInbox(): Promise<void> {
    await this.ensureWorkspaceFiles(false);
    await this.openFile(this.settings.inboxPath);
  }

  private async openFile(filePath: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
  }

  private getRemoteOwnerLabelForFile(filePath: string): string | null {
    const contact = this.contacts.getByFilePath(filePath);
    const decision = evaluateHostOwnership({
      device: this.deviceConfig,
      defaultHostId: this.settings.defaultHostId,
      knownHosts: this.settings.knownHosts,
      targetHostId: contact?.hostId,
      targetHostName: contact?.host,
      targetThreadId: contact?.threadId || undefined,
    });
    if (decision.action === "run") return null;
    return decision.ownerLabel || t("notice.defaultOwnerHost");
  }

  private getRemoteRunningOwnerForFile(filePath: string): string | null {
    const remoteOwner = this.getRemoteOwnerLabelForFile(filePath);
    if (!remoteOwner) return null;
    const file = this.app.vault.getAbstractFileByPath(filePath);
    const fmStatus =
      file instanceof TFile
        ? this.app.metadataCache.getFileCache(file)?.frontmatter?.status
        : undefined;
    const contactStatus = this.contacts.getByFilePath(filePath)?.status;
    if (fmStatus === "running" || contactStatus === "running") {
      return remoteOwner;
    }
    return null;
  }

  private async registerLocalHostInVault(): Promise<void> {
    if (this.deviceConfig.role !== "runner") return;
    let dirty = false;
    const known = { ...(this.settings.knownHosts ?? {}) };
    const existing = known[this.deviceConfig.hostId];
    if (
      !existing ||
      existing.hostName !== this.deviceConfig.hostName ||
      Date.now() - existing.lastSeenAt > 3600_000
    ) {
      known[this.deviceConfig.hostId] = toKnownHostRecord(
        this.deviceConfig,
        this.deviceHints
      );
      this.settings.knownHosts = known;
      dirty = true;
    }
    if (!this.settings.defaultHostId) {
      this.settings.defaultHostId = this.deviceConfig.hostId;
      dirty = true;
    }
    if (dirty) {
      await this.saveSettings();
    }
  }

  private async backfillLocalLegacyThreadHosts(): Promise<void> {
    if (this.deviceConfig.role === "client") return;
    for (const contact of this.contacts.listAll(false)) {
      if (!contact.filePath || contact.hostId || contact.host) continue;
      if (!contact.threadId) continue;
      const adapter = this.getAdapter(contact.provider);
      const owns = await adapter.hasLocalThread?.(contact.threadId).catch(() => false);
      if (!owns) continue;
      if (!(await this.vaultBridge.exists(contact.filePath))) continue;
      await this.vaultBridge.process(contact.filePath, (doc) =>
        updateFrontmatter(doc, {
          host: this.deviceConfig.hostName,
          host_id: this.deviceConfig.hostId,
        })
      );
      this.contacts.upsertFromDocument(
        contact.filePath,
        await this.vaultBridge.read(contact.filePath)
      );
    }
  }

  private async claimThreadToThisHost(
    file: TFile,
    oldThreadId: string,
    provider: ProviderId
  ): Promise<void> {
    const adapter = this.getAdapter(provider);
    const hasLocal = oldThreadId
      ? await (adapter.hasLocalThread?.(oldThreadId).catch(() => false) ?? Promise.resolve(false))
      : false;

    await this.vaultBridge.process(file.path, (doc) => {
      const patch: Record<string, unknown> = {
        host: this.deviceConfig.hostName,
        host_id: this.deviceConfig.hostId,
        updated: formatTimestamp(),
      };
      if (oldThreadId && !hasLocal) {
        patch.forked_from = oldThreadId;
        patch.thread_id = "";
      }
      return updateFrontmatter(doc, patch);
    });
    this.contacts.upsertFromDocument(
      file.path,
      await this.vaultBridge.read(file.path)
    );
    this.refreshStatusBar();
    this.refreshActiveEditorWidgets();
    new Notice(
      hasLocal
        ? `已将本会话归属切换为本机 (${this.deviceConfig.hostName})`
        : `已接管到本机 (${this.deviceConfig.hostName})，下一轮将自动携带近期历史续建会话`
    );
  }

  async saveDeviceConfig(): Promise<void> {
    saveLocalDeviceConfig(this.deviceConfig);
    await this.registerLocalHostInVault();
    this.refreshActiveEditorWidgets();
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as PersistedPluginData | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(raw?.settings ?? {}) };
    this.savedReceiptsCache = raw?.receipts ?? {};
  }

  async saveSettings(): Promise<void> {
    await this.persistPluginData();
  }

  private async persistPluginData(): Promise<void> {
    // Store ONLY Vault-shared settings in synced data.json (device paths & receipts live in localStorage)
    const sharedSettings: AgentPostSettings = {
      ...this.settings,
      codexPath: "",
      agyPath: "",
      claudePath: "",
      workbuddyPath: "",
    };
    const payload: PersistedPluginData = {
      settings: sharedSettings,
    };
    await this.saveData(payload);
  }
}

/**
 * Detects an unconfigured stub note created by Obsidian Bases' built-in `+ New` button
 * (has `type: agent-thread` or `agent-room` injected from view filters, no provider/thread_id, empty body).
 */
function isBasesEmptyStub(content: string): boolean {
  const { hasFrontmatter, data, body } = splitFrontmatter(content);
  if (!hasFrontmatter) return false;
  if (data.type !== "agent-thread" && data.type !== "agent-room") return false;
  if (data.provider || data.thread_id || data.handle) return false;
  return body.trim() === "";
}

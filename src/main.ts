import {
  Editor,
  editorInfoField,
  editorLivePreviewField,
  getLanguage,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  TAbstractFile,
  TFile,
} from "obsidian";
import {
  AgentAdapter,
  AgentPostSettings,
  DEFAULT_SETTINGS,
  KnownHostRecord,
  LocalDeviceConfig,
  ProviderId,
  ReceiptRecord,
  RuntimeStatus,
} from "./types";
import { AgentPostSettingTab } from "./settings";
import {
  registerObsidianLanguageProvider,
  setUiLocalePreference,
  t,
} from "./i18n";
import { ObsidianVaultBridge } from "./infra/obsidianVaultBridge";
import { ContactsRegistry } from "./registry/contacts";
import { ReceiptStore } from "./registry/receipts";
import {
  DeviceRuntimeHints,
  evaluateHostOwnership,
  loadLocalDeviceConfig,
  loadLocalQueueState,
  loadLocalReceipts,
  saveLocalDeviceConfig,
  saveLocalQueueState,
  saveLocalReceipts,
  toKnownHostRecord,
} from "./registry/device";
import { createMobileNoopAdapters } from "./adapters/noop";
import { InboxService } from "./engine/inboxService";
import { PersistedQueueState, QueueStore } from "./engine/queueStore";
import { RelayEngine } from "./engine/relay";
import { ExternalSyncEngine } from "./engine/sync";
import { renderAgentHubBase } from "./protocol/bases";
import {
  appendToDraftZone,
  findNearestTurnHeading,
  formatQuotedSelectionSnippet,
  formatTimestamp,
  renderInitialInbox,
  renderNewRoomDocument,
  renderNewThreadDocument,
  switchDraftGateTarget,
  updateRoomParticipants,
} from "./protocol/formatter";
import { splitFrontmatter, updateFrontmatter } from "./protocol/frontmatter";
import { findDraftZone } from "./protocol/markdown";
import {
  findLatestPendingAction,
  PendingActionDecision,
  PendingActionRecord,
} from "./protocol/pendingAction";
import { ALL_PROVIDER_IDS, PROVIDER_CATALOG } from "./protocol/providers";
import { RenameService } from "./services/renameService";
import { AgentMentionSuggest } from "./ui/mentionSuggest";
import {
  createThreadActionBarExtension,
  refreshThreadWidgetEffect,
  refreshTurnFoldEffect,
} from "./ui/threadWidget";
import { AgentDocScrollController } from "./ui/editor/scrollController";
import { FileExplorerStatusDecorator } from "./ui/fileExplorerBadges";
import { AgentPropertiesDecorator } from "./ui/propertiesCleaner";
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

export default class AgentPostPlugin extends Plugin {
  readonly isMobileClient = Boolean(Platform?.isMobile);
  settings: AgentPostSettings = { ...DEFAULT_SETTINGS };
  deviceConfig!: LocalDeviceConfig;
  private deviceHints: DeviceRuntimeHints = {};
  private vaultBridge!: ObsidianVaultBridge;
  private contacts!: ContactsRegistry;
  private receipts!: ReceiptStore;
  private queueStore!: QueueStore;
  private adapters!: Record<ProviderId, AgentAdapter>;
  private disposeDesktopAdapters?: () => void;
  private inboxService!: InboxService;
  private relay!: RelayEngine;
  private syncEngine!: ExternalSyncEngine;
  private renameService!: RenameService;
  private scrollController!: AgentDocScrollController;
  private fileExplorerBadges!: FileExplorerStatusDecorator;
  private propertiesDecorator!: AgentPropertiesDecorator;
  private statusBarEl: HTMLElement | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private syncTimerId: number | null = null;
  private externalRunPollTimerId: number | null = null;
  private savedReceiptsCache: Record<string, ReceiptRecord> = {};
  private internalCreates = new Set<string>();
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
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Lazy-load Desktop Node adapters only behind Platform.isMobile check so mobile WebView never loads Node built-ins.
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
        // New executable paths and arbitrary ACP commands must only come from device storage.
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

    this.queueStore = new QueueStore({
      load: async () => loadLocalQueueState<PersistedQueueState>(vaultKey),
      save: async (state) => saveLocalQueueState(vaultKey, state),
    });
    await this.queueStore.init();

    this.adapters = adapters;
    this.scrollController = new AgentDocScrollController(this.app);
    this.inboxService = new InboxService(
      this.vaultBridge,
      this.contacts,
      () => this.settings
    );
    this.renameService = new RenameService(
      this.app,
      this.vaultBridge,
      this.contacts,
      () => this.settings,
      () => this.refreshStatusBar()
    );

    this.relay = new RelayEngine(
      this.vaultBridge,
      this.contacts,
      this.receipts,
      this.adapters,
      () => this.settings,
      {
        onActiveRunsChange: () => {
          this.refreshStatusBar();
          this.refreshActiveEditorWidgets();
          this.notifyActiveRunListeners();
        },
        onRunProgress: () => {
          // High-frequency streaming/tool ticks update live DOM in place
          // without triggering full CM6 StateField rebuilds or File Explorer rescans.
          this.notifyActiveRunListeners();
        },
        onNotice: (msg) => new Notice(msg, 6000),
        onRegistryUpdated: () => this.refreshStatusBar(),
        onDocumentCommitted: (fp, reason) => {
          const active = this.app.workspace.getActiveFile();
          if (active?.path === fp) {
            window.setTimeout(() => {
              this.scrollController.scrollActiveAgentDocToBottom(
                fp,
                reason !== "reply"
              );
            }, 60);
            window.setTimeout(() => {
              this.scrollController.scrollActiveAgentDocToBottom(fp, false);
            }, 190);
          }
        },
      },
      () => this.deviceConfig,
      this.inboxService,
      undefined,
      undefined,
      this.queueStore
    );

    this.syncEngine = new ExternalSyncEngine(
      this.vaultBridge,
      this.contacts,
      this.adapters,
      this.relay.runs,
      () => this.settings,
      () => this.deviceConfig,
      this.inboxService
    );

    this.fileExplorerBadges = new FileExplorerStatusDecorator(
      this.app,
      this.contacts,
      (fp) => this.relay.getActiveRunAffectingFile(fp),
      (fp) => this.syncEngine.getExternalRunForFile(fp),
      () => this.settings,
      (fp) => void this.openAndFocusPendingAction(fp)
    );
    this.propertiesDecorator = new AgentPropertiesDecorator(
      this.app,
      this.contacts
    );

    // 1. Settings tab
    this.addSettingTab(new AgentPostSettingTab(this.app, this));

    // 2. Native `@` autocomplete across the entire Vault
    this.registerEditorSuggest(new AgentMentionSuggest(this.app, this.contacts));

    // 3. Minimal CM6 footer action bar ONLY on agent-thread / agent-room docs
    this.registerEditorExtension(
      createThreadActionBarExtension({
        getActiveFilePath: () => this.app.workspace.getActiveFile()?.path ?? null,
        editorInfoField,
        getActiveRun: (fp) => this.relay.getActiveRunAffectingFile(fp),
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
        onResolvePendingAction: (fp, actionId, decision) =>
          void this.handleResolvePendingAction(fp, actionId, decision),
        onInspectPendingAction: (fp, action) =>
          void this.handleInspectPendingAction(fp, action),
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
          if (f instanceof TFile && f.extension === "md") {
            await this.renameService.handleFileRenamed(f, oldPath);
          } else {
            this.contacts.removeFile(oldPath);
            this.refreshStatusBar();
          }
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
      const lastWidgetMetaSig = new Map<string, string>();
      this.registerEvent(
        this.app.metadataCache.on("changed", (file) => {
          if (file instanceof TFile && file.extension === "md") {
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
            if (fm?.type === "agent-thread" || fm?.type === "agent-room") {
              this.fileExplorerBadges.scheduleRefresh();
              const sig = `${String(fm.type ?? "")}|${String(fm.status ?? "")}|${String(fm.host_id ?? "")}|${String(fm.host ?? "")}`;
              const prevSig = lastWidgetMetaSig.get(file.path);
              lastWidgetMetaSig.set(file.path, sig);
              // Only refresh editor action-bar widgets when frontmatter status/host actually
              // changed — ordinary body typing & iOS CJK IME commits fire `metadataCache.on("changed")`
              // and must never trigger synthetic CM6 dispatches mid-composition.
              if (
                prevSig !== undefined &&
                prevSig !== sig &&
                this.app.workspace.getActiveFile()?.path === file.path
              ) {
                this.refreshActiveEditorWidgets();
              }
            }
          }
        })
      );
      this.registerEvent(
        this.app.workspace.on("layout-change", () => {
          this.fileExplorerBadges.scheduleRefresh();
          this.propertiesDecorator.refresh();
        })
      );
      this.registerEvent(
        this.app.workspace.on("file-open", (file) => {
          if (file) {
            void this.markOpenedThreadAsRead(file);
            void this.scrollController.maybeScrollAgentDocToBottom(file);
            window.setTimeout(() => this.propertiesDecorator.refresh(), 60);
          }
        })
      );

      this.fileExplorerBadges.refresh();
      this.propertiesDecorator.refresh();

      // Sync any stale bottom checkbox handles after renames; only Desktop runners
      // backfill local thread ownership, scan pending triggers, or poll local CLI sessions.
      await this.renameService.syncAllStaleDraftGateHandles();
      if (!this.isMobileClient) {
        void this.backfillLocalLegacyThreadHosts();
        void (async () => {
          await this.relay.recoverPersistedQueue();
          await this.relay.processAllPendingFiles({ skipRebuild: true });
        })();
        this.restartSyncTimer();
        this.startExternalRunPollTimer();
      }
    });
  }

  onunload(): void {
    this.fileExplorerBadges?.destroy();
    this.propertiesDecorator?.destroy();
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

  private getAdapter(provider: ProviderId): AgentAdapter {
    return this.adapters[provider];
  }

  async detectRuntimes(): Promise<RuntimeStatus[]> {
    return Promise.all(
      ALL_PROVIDER_IDS.map((pid) => this.adapters[pid].detectRuntime())
    );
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
        this.notifyActiveRunListeners();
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

  private notifyActiveRunListeners(): void {
    for (const listener of Array.from(this.activeRunListeners)) {
      try {
        listener();
      } catch {
        // ignore stale listener
      }
    }
  }

  refreshStatusBar(): void {
    this.fileExplorerBadges?.scheduleRefresh();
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

  private dispatchEffectToMarkdownLeaves(effect: unknown): void {
    const leaves = this.app.workspace.getLeavesOfType?.("markdown") ?? [];
    let deferred = false;
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const cm = (
        view.editor as unknown as {
          cm?: { composing?: boolean; dispatch: (tr: unknown) => void };
        }
      ).cm;
      if (!cm) continue;
      // Never dispatch external effects into an active CM6 editor mid-IME composition
      // (on iOS WKWebView, dispatching while composing breaks Pinyin -> Hanzi & Live Preview).
      if (cm.composing) {
        deferred = true;
        continue;
      }
      try {
        cm.dispatch({ effects: effect });
      } catch {
        // ignore if editor is closing
      }
    }
    if (deferred) {
      window.setTimeout(() => this.dispatchEffectToMarkdownLeaves(effect), 350);
    }
  }

  private refreshActiveEditorWidgets(): void {
    this.dispatchEffectToMarkdownLeaves(refreshThreadWidgetEffect.of());
  }

  refreshTurnFoldWidgets(): void {
    this.dispatchEffectToMarkdownLeaves(refreshTurnFoldEffect.of());
  }

  private openQuickLauncher(stubFile?: TFile): void {
    const cleanupStub = async () => {
      if (!stubFile) return;
      try {
        if (this.app.vault.getAbstractFileByPath(stubFile.path) instanceof TFile) {
          const cur = await this.app.vault.read(stubFile);
          if (isBasesEmptyStub(cur)) {
            await this.app.fileManager.trashFile(stubFile);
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
      async ({ title, participants }) => {
        await this.vaultBridge.ensureFolder(this.settings.roomsFolder);
        const safeName = title.replace(/[\\/:*?"<>|]/g, "-");
        const path = `${this.settings.roomsFolder}/${safeName}.md`;
        const content = renderNewRoomDocument({
          title,
          participants,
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
    const existingHandles = new Set<string>();
    for (const pid of ALL_PROVIDER_IDS) {
      existingHandles.add(pid.toLowerCase());
      for (const alias of PROVIDER_CATALOG[pid].builtinAliases) {
        existingHandles.add(alias.toLowerCase());
      }
    }
    for (const c of this.contacts.listAll(false)) {
      if (c.threadId) {
        existingThreadMap.set(`${c.provider}:${c.threadId}`, c.handle);
      }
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

  private async fetchMergedExternalThreads(limit = 300, silent = false) {
    if (!silent) {
      new Notice("正在读取本机外部 Agent 会话...");
    }
    const perProvider = await Promise.all(
      ALL_PROVIDER_IDS.map((pid) =>
        this.adapters[pid].listExternalThreads(limit).catch(() => [])
      )
    );
    const merged = perProvider
      .flat()
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (!silent && merged.length === 0) {
      new Notice(
        "未检测到本机外部会话，请先在设置中检查 Agent CLI 路径配置。"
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
          this.runUiAsync(async () => {
            if (this.relay.getActiveRunAffectingFile(file.path)) {
              new Notice("当前会话正在运行中，请先等待完成或停止后再换绑。");
              return;
            }
            const merged = await this.fetchMergedExternalThreads(80, true);
            new ExternalThreadPickerModal(this.app, merged, (chosen) => {
              this.runUiAsync(async () => {
                if (this.relay.getActiveRunAffectingFile(file.path)) {
                  new Notice("当前会话正在运行中，请先停止后再换绑。");
                  return;
                }
                let newCursor: string | undefined;
                try {
                  const adapter = this.getAdapter(chosen.provider);
                  const latest = await adapter.fetchExternalTurns(chosen, undefined, 1);
                  if (latest.length > 0) {
                    newCursor = latest[latest.length - 1].id;
                  }
                } catch {
                  // Clear stale cursor if new session cannot be probed yet
                }
                await this.vaultBridge.process(file.path, (doc) =>
                  updateFrontmatter(doc, {
                    provider: chosen.provider,
                    thread_id: chosen.externalId,
                    app_source: chosen.provider === "agy" ? chosen.appSource ?? "cli" : undefined,
                    last_synced_turn: newCursor,
                    envelope_hash: undefined,
                    host: this.deviceConfig.hostName,
                    host_id: this.deviceConfig.hostId,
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
              });
            }).open();
          });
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
        if (!view || !file || !this.relay.getActiveRunAffectingFile(file.path)) {
          new Notice(t("notice.noActiveRun"));
          return;
        }
        this.scrollController.focusBottomDraftLine(file.path);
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
      this.scrollController.scrollActiveAgentDocToBottom(file.path, false);
      this.scrollController.focusLineBelowDraftContent(file.path);
    }, 60);
    window.setTimeout(() => {
      this.scrollController.scrollActiveAgentDocToBottom(file.path, false);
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
      (contact) => {
        this.runUiAsync(async () => {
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
            this.scrollController.scrollActiveAgentDocToBottom(contact.filePath, false);
            this.scrollController.focusLineBelowDraftContent(contact.filePath);
          }, 120);
          new Notice(`已引用到 @${contact.handle} 草稿区，补充问题后按 ⌘↵ 发送`);
        });
      }
    ).open();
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
        Boolean(this.relay.getActiveRunAffectingFile(filePath)) ||
        Boolean(this.getRemoteRunningOwnerForFile(filePath));
      new Notice(
        isRunning ? t("notice.emptySteerDraft") : t("notice.emptyDraft")
      );
      this.scrollController.focusBottomDraftLine(filePath);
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
    window.setTimeout(
      () => this.scrollController.focusBottomDraftLine(filePath),
      140
    );
    await runPromise;
  }

  private openSwitchTargetPicker(filePath: string): void {
    new ContactPickerModal(
      this.app,
      this.contacts.listAll(true),
      t("modal.switchTargetPlaceholder"),
      (contact) => {
        this.runUiAsync(async () => {
          if (!(await this.vaultBridge.exists(filePath))) return;
          await this.vaultBridge.process(filePath, (doc) =>
            switchDraftGateTarget(doc, contact.handle)
          );
          new Notice(t("notice.targetSwitched", { handle: contact.handle }));
        });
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
    const roomTitle =
      filePath.split("/").pop()?.replace(/\.md$/i, "") ?? filePath;

    new ManageRoomParticipantsModal(
      this.app,
      roomTitle,
      currentParticipants,
      this.contacts.listAll(true),
      async ({ participants }) => {
        await this.vaultBridge.process(filePath, (doc) =>
          updateRoomParticipants(doc, participants)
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
    const now = Date.now();
    // Prune stale create timestamps so the map never grows unbounded over long sessions
    for (const [p, ts] of this.recentExternalCreates.entries()) {
      if (now - ts > 10_000) this.recentExternalCreates.delete(p);
    }
    if (!this.internalCreates.has(file.path) && this.isAgentHubActive()) {
      this.recentExternalCreates.set(file.path, now);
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
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            const cm = (
              view?.editor as unknown as {
                cm?: { hasFocus?: boolean; composing?: boolean };
              }
            )?.cm;
            // On iOS/Android, auto-save fires `vault.on("modify")` while the user is typing/composing.
            // Do not dispatch CM6 refresh effects into an actively focused mobile editor.
            if (!cm?.hasFocus && !cm?.composing) {
              this.refreshActiveEditorWidgets();
            }
            if (view?.file?.path === fp && view.getMode() === "preview") {
              window.setTimeout(
                () => this.scrollController.scrollActiveAgentDocToBottom(fp, false),
                120
              );
            }
          }
          return;
        }
        const activePath = await this.renameService.syncSingleStaleDraftGate(fp);
        await this.relay.processFile(activePath);
        this.refreshStatusBar();
      })();
    }, Math.max(250, this.settings.debounceMs));

    this.debounceTimers.set(fp, timer);
  }

  private openRenameAgentModal(file: TFile, currentHandle: string): void {
    new RenameAgentModal(this.app, currentHandle, async (newHandle) => {
      await this.renameService.renameAgentFileAndHandle(file, newHandle);
    }).open();
  }

  private maybeInterceptBasesStub(file: TFile, content: string): void {
    if (this.internalCreates.has(file.path)) return;
    if (this.activeStubModalPath === file.path) return;
    const createdAt = this.recentExternalCreates.get(file.path);
    if (!createdAt || Date.now() - createdAt > 4000) {
      this.recentExternalCreates.delete(file.path);
      return;
    }
    if (!this.isAgentHubActive()) return;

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

  private isAgentHubActive(): boolean {
    const active = this.app.workspace.getActiveFile();
    return active?.path === this.settings.basePath;
  }

  private runUiAsync(action: () => Promise<void>): void {
    void action().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Agent Post 操作失败：${msg}`);
    });
  }

  private clearDebounce(filePath: string): void {
    const existing = this.debounceTimers.get(filePath);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(filePath);
    }
  }

  private async markOpenedThreadAsRead(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    if (await this.inboxService.markReadIfUnread(file.path)) {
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

  private async openAndFocusPendingAction(filePath: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return;
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    const content = await this.app.vault.read(file);
    const pending = findLatestPendingAction(content);

    window.setTimeout(() => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || view.file?.path !== filePath) return;
      if (pending) {
        const targetLine = Math.max(0, pending.lineIndex - 2);
        view.editor.scrollIntoView(
          {
            from: { line: targetLine, ch: 0 },
            to: { line: pending.lineIndex, ch: 0 },
          },
          true
        );
      } else {
        this.scrollController.scrollActiveAgentDocToBottom(filePath, false);
      }
      this.refreshActiveEditorWidgets();
    }, 80);
  }

  private async handleResolvePendingAction(
    filePath: string,
    actionId: string,
    decision: PendingActionDecision
  ): Promise<void> {
    const res = await this.relay.resolvePendingAction(
      filePath,
      actionId,
      decision,
      { runImmediately: false }
    );
    this.refreshActiveEditorWidgets();
    this.fileExplorerBadges.scheduleRefresh();
    this.refreshStatusBar();

    if (!res.applied) {
      new Notice(t("action.alreadyHandled"));
      return;
    }

    const target = res.action?.target ?? "";
    if (decision === "approve") {
      new Notice(t("action.approvedNotice", { target }));
    } else if (decision === "dismiss") {
      new Notice(t("action.dismissedNotice"));
    } else if (decision === "confirm_done") {
      new Notice(t("action.confirmedDoneNotice"));
    } else if (decision === "explicit_retry") {
      new Notice(t("action.retriedNotice", { target }));
    }

    if (
      (decision === "approve" || decision === "explicit_retry") &&
      !this.isMobileClient &&
      this.deviceConfig.role === "runner" &&
      !this.settings.paused
    ) {
      void this.relay.processFile(filePath);
    }
  }

  private async handleInspectPendingAction(
    filePath: string,
    action: PendingActionRecord
  ): Promise<void> {
    await this.openAndFocusPendingAction(filePath);
    const job = action.jobId ? this.queueStore.getJob(action.jobId) : undefined;
    const summary = t("action.detailsNotice", {
      target: action.target,
      job: action.jobId ?? "n/a",
      chain: action.chainId ?? "n/a",
    });
    const extra = job?.error ? `\n${job.error}` : "";
    new Notice(`${summary}${extra}`, 9000);
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as PersistedPluginData | null;
    const saved = raw?.settings;
    const permissionMode = saved?.permissionMode ?? DEFAULT_SETTINGS.permissionMode;
    this.settings = {
      ...DEFAULT_SETTINGS, ...saved,
      defaultThreadPermission: saved?.defaultThreadPermission ?? permissionMode,
      inlineMentionPermission: saved?.inlineMentionPermission ?? permissionMode,
    };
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
      opencodePath: "",
      dshPath: "",
      acpCommand: "",
    };
    const payload: PersistedPluginData = {
      settings: sharedSettings,
    };
    await this.saveData(payload);
  }
}

/**
 * Strictly detects an unconfigured stub note created by Obsidian Bases' built-in `+ New` button:
 * frontmatter contains ONLY `type: agent-thread` or `type: agent-room` (no other business fields
 * such as `participants`, `description`, `handle`, `provider`, `thread_id`, `tags`) and an empty body.
 */
export function isBasesEmptyStub(content: string): boolean {
  const { hasFrontmatter, data, body } = splitFrontmatter(content);
  if (!hasFrontmatter) return false;
  if (data.type !== "agent-thread" && data.type !== "agent-room") return false;
  for (const [k, v] of Object.entries(data)) {
    if (k === "type") continue;
    if (
      v !== undefined &&
      v !== null &&
      v !== "" &&
      !(Array.isArray(v) && v.length === 0)
    ) {
      return false;
    }
  }
  return body.trim() === "";
}

import {
  App,
  FuzzySuggestModal,
  Modal,
  Notice,
  Setting,
} from "obsidian";
import {
  AgentContact,
  ExternalThreadSummary,
  KnownHostRecord,
  ProviderId,
  RelayMode,
  SyncMode,
} from "../types";
import { t } from "../i18n";
import { normalizeHandle, validateHandle } from "../protocol/markdown";

export interface NewAgentModalResult {
  handle: string;
  provider: ProviderId;
  description: string;
  aliases: string[];
  hostId?: string;
  hostName?: string;
}

export class NewNamedAgentModal extends Modal {
  private handle = "";
  private provider: ProviderId;
  private description = "";
  private aliasesRaw = "";
  private selectedHostId: string;

  constructor(
    app: App,
    defaultProvider: ProviderId,
    private hostOptions: KnownHostRecord[],
    defaultHostId: string,
    private onSubmit: (result: NewAgentModalResult) => Promise<void>
  ) {
    super(app);
    this.provider = defaultProvider;
    this.selectedHostId = defaultHostId || hostOptions[0]?.hostId || "";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: t("modal.newAgentHeading") });

    new Setting(contentEl)
      .setName(t("modal.handleName"))
      .setDesc(t("modal.handleDesc"))
      .addText((tInput) =>
        tInput.setPlaceholder("Architect").onChange((v) => {
          this.handle = normalizeHandle(v);
        })
      );

    new Setting(contentEl)
      .setName(t("modal.provider"))
      .addDropdown((d) =>
        d
          .addOption("codex", "Codex")
          .addOption("agy", "Antigravity (agy)")
          .addOption("claude", "Claude Code (claude)")
          .addOption("workbuddy", "WorkBuddy / CodeBuddy")
          .setValue(this.provider)
          .onChange((v) => {
            this.provider = v as ProviderId;
          })
      );

    if (this.hostOptions.length > 0) {
      new Setting(contentEl)
        .setName(t("modal.host"))
        .setDesc(t("modal.hostDesc"))
        .addDropdown((d) => {
          for (const h of this.hostOptions) {
            d.addOption(h.hostId, `${h.hostName} (${h.platform})`);
          }
          if (this.selectedHostId) {
            d.setValue(this.selectedHostId);
          }
          d.onChange((v) => {
            this.selectedHostId = v;
          });
        });
    }

    new Setting(contentEl)
      .setName(t("modal.roleDesc"))
      .setDesc(t("modal.roleDescHint"))
      .addText((tInput) =>
        tInput.setPlaceholder("Architecture & code review").onChange((v) => {
          this.description = v.trim();
        })
      );

    new Setting(contentEl)
      .setName(t("modal.aliases"))
      .addText((tInput) =>
        tInput.setPlaceholder("arch, lead").onChange((v) => {
          this.aliasesRaw = v;
        })
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t("modal.createBtn"))
        .setCta()
        .onClick(async () => {
          const check = validateHandle(this.handle);
          if (!check.ok) {
            new Notice(check.error ?? "请填写一个有效的 @handle 名称");
            return;
          }
          const aliases = this.aliasesRaw
            .split(/[,，]/)
            .map((s) => normalizeHandle(s))
            .filter(Boolean);
          const chosenHost = this.hostOptions.find(
            (h) => h.hostId === this.selectedHostId
          );
          this.close();
          await this.onSubmit({
            handle: check.normalized,
            provider: this.provider,
            description: this.description,
            aliases,
            hostId: chosenHost?.hostId,
            hostName: chosenHost?.hostName,
          });
        })
    );
  }
}

export class ExternalThreadPickerModal extends FuzzySuggestModal<ExternalThreadSummary> {
  constructor(
    app: App,
    private threads: ExternalThreadSummary[],
    private onChoose: (item: ExternalThreadSummary) => void
  ) {
    super(app);
    this.setPlaceholder("搜索本机 Codex / Antigravity / Claude Code / WorkBuddy 会话并绑定为命名 Agent...");
  }

  getItems(): ExternalThreadSummary[] {
    return this.threads;
  }

  getItemText(item: ExternalThreadSummary): string {
    return `${item.provider} ${item.title} ${item.externalId}`;
  }

  renderSuggestion(
    match: { item: ExternalThreadSummary },
    el: HTMLElement
  ): void {
    const item = match.item;
    el.addClass("ap-picker-item");
    const top = el.createDiv({ cls: "ap-suggest-top" });
    top.createSpan({
      text:
        item.provider === "codex"
          ? "Codex"
          : item.provider === "claude"
            ? "Claude"
            : item.provider === "workbuddy"
              ? "WorkBuddy"
              : item.appSource === "desktop-app"
                ? "AGY App"
                : "AGY CLI",
      cls: `ap-badge ap-badge-${item.provider}`,
    });
    top.createSpan({ text: item.title, cls: "ap-picker-title" });
    const dt = new Date(item.updatedAt).toLocaleString();
    el.createDiv({
      text: `${dt} · ${item.externalId.slice(0, 14)}…`,
      cls: "ap-suggest-desc",
    });
  }

  onChooseItem(item: ExternalThreadSummary): void {
    this.onChoose(item);
  }
}

export interface BindThreadOptions {
  handle: string;
  description: string;
  aliases: string[];
  syncMode: SyncMode;
}

export class BindThreadNameModal extends Modal {
  private handle: string;
  private description: string;
  private aliasesRaw = "";
  private syncMode: SyncMode = "recent";

  constructor(
    app: App,
    private summary: ExternalThreadSummary,
    private onConfirm: (opts: BindThreadOptions) => Promise<void>
  ) {
    super(app);
    this.handle = suggestHandleFromTitle(summary.title);
    this.description = summary.title.slice(0, 60);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "绑定外部会话为命名 Agent" });
    contentEl.createEl("p", {
      text: `来源：${this.summary.provider.toUpperCase()}${
        this.summary.appSource === "desktop-app"
          ? " (Desktop App — 首次追问将自动带上下文 Fork 至 agy CLI 续聊)"
          : ""
      } · ${this.summary.externalId}`,
      cls: "setting-item-description",
    });

    new Setting(contentEl)
      .setName("命名 (@handle)")
      .setDesc("之后在任意笔记里直接 @这个名字 即可路由到该会话")
      .addText((t) =>
        t.setValue(this.handle).onChange((v) => {
          this.handle = normalizeHandle(v);
        })
      );

    new Setting(contentEl)
      .setName("角色备注")
      .addText((t) =>
        t.setValue(this.description).onChange((v) => {
          this.description = v.trim();
        })
      );

    new Setting(contentEl)
      .setName("别名（逗号分隔，选填）")
      .addText((t) =>
        t.setPlaceholder("例如 老师, zpd").onChange((v) => {
          this.aliasesRaw = v;
        })
      );

    new Setting(contentEl)
      .setName("历史消息同步范围")
      .addDropdown((d) =>
        d
          .addOption("recent", "导入最近 10 条历史消息（推荐）")
          .addOption("append_from_now", "仅从现在起追加新消息（最清爽）")
          .addOption("full", "导入最近 40 条完整历史")
          .setValue(this.syncMode)
          .onChange((v) => {
            this.syncMode = v as SyncMode;
          })
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("确认绑定并生成文档")
        .setCta()
        .onClick(async () => {
          const check = validateHandle(this.handle);
          if (!check.ok) {
            new Notice(check.error ?? "请填写有效的 @handle");
            return;
          }
          const aliases = this.aliasesRaw
            .split(/[,，]/)
            .map((s) => normalizeHandle(s))
            .filter(Boolean);
          this.close();
          await this.onConfirm({
            handle: check.normalized,
            description: this.description,
            aliases,
            syncMode: this.syncMode,
          });
        })
    );
  }
}

export class ContactPickerModal extends FuzzySuggestModal<AgentContact> {
  constructor(
    app: App,
    private contacts: AgentContact[],
    placeholder: string,
    private onChoose: (contact: AgentContact) => void
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getItems(): AgentContact[] {
    return this.contacts;
  }

  getItemText(item: AgentContact): string {
    return `@${item.handle} ${item.aliases.join(" ")} ${item.description} ${item.provider}`;
  }

  renderSuggestion(match: { item: AgentContact }, el: HTMLElement): void {
    const c = match.item;
    const top = el.createDiv({ cls: "ap-suggest-top" });
    top.createSpan({ text: `@${c.handle}`, cls: "ap-suggest-handle" });
    top.createSpan({
      text:
        c.provider === "codex"
          ? "Codex"
          : c.provider === "agy"
            ? "AGY"
            : c.provider === "claude"
              ? "Claude"
              : "WorkBuddy",
      cls: `ap-badge ap-badge-${c.provider}`,
    });
    if (c.description) {
      el.createDiv({ text: c.description, cls: "ap-suggest-desc" });
    }
  }

  onChooseItem(item: AgentContact): void {
    this.onChoose(item);
  }
}

export class NewRoomModal extends Modal {
  private title = "";
  private selected = new Set<string>();
  private autoBounded = false;

  constructor(
    app: App,
    private contacts: AgentContact[],
    private onSubmit: (opts: {
      title: string;
      participants: string[];
      autoBounded: boolean;
    }) => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: t("modal.newRoomHeading") });

    new Setting(contentEl)
      .setName(t("modal.roomTopic"))
      .addText((input) =>
        input.setPlaceholder(t("modal.roomTopicPlaceholder")).onChange((v) => {
          this.title = v.trim();
        })
      );

    contentEl.createEl("h4", { text: t("modal.roomPickAgents") });
    const named = this.contacts.filter((c) => !c.isBuiltin);
    if (named.length === 0) {
      contentEl.createEl("p", {
        text: t("modal.roomNoAgents"),
        cls: "setting-item-description",
      });
    } else {
      for (const c of named) {
        new Setting(contentEl)
          .setName(`@${c.handle} (${c.provider})`)
          .setDesc(c.description || c.filePath)
          .addToggle((toggle) =>
            toggle.setValue(false).onChange((v) => {
              if (v) this.selected.add(c.handle);
              else this.selected.delete(c.handle);
            })
          );
      }
    }

    new Setting(contentEl)
      .setName(t("modal.autoRelay"))
      .setDesc(t("modal.autoRelayDesc"))
      .addToggle((toggle) =>
        toggle.setValue(false).onChange((v) => {
          this.autoBounded = v;
        })
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t("modal.createRoomBtn"))
        .setCta()
        .onClick(async () => {
          const title = this.title || `多Agent讨论 ${new Date().toISOString().slice(0, 10)}`;
          const participants =
            this.selected.size > 0
              ? Array.from(this.selected)
              : ["codex", "agy"];
          this.close();
          await this.onSubmit({
            title,
            participants,
            autoBounded: this.autoBounded,
          });
        })
    );
  }
}

function suggestHandleFromTitle(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}_-]+/gu, "")
    .slice(0, 16);
  return cleaned || "Agent";
}

export type QuickActionChoice =
  | "bind-external"
  | "batch-import"
  | "new-thread"
  | "new-room";

/**
 * Clean launcher modal shown when clicking Obsidian Bases' `+ New` button
 * inside Agent Hub.base, or from the left Ribbon icon.
 */
export class QuickCreateOrBindModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private onChoose: (choice: QuickActionChoice) => void,
    private onCancel?: () => void,
    private isMobile = false
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: t("modal.quickTitle") });
    contentEl.createEl("p", {
      text: this.isMobile ? t("modal.quickDescMobile") : t("modal.quickDesc"),
      cls: "setting-item-description",
    });

    if (!this.isMobile) {
      new Setting(contentEl)
        .setName(t("modal.bindOneTitle"))
        .setDesc(t("modal.bindOneDesc"))
        .addButton((b) =>
          b
            .setButtonText(t("modal.bindOneBtn"))
            .setCta()
            .onClick(() => {
              this.decided = true;
              this.close();
              this.onChoose("bind-external");
            })
        );

      new Setting(contentEl)
        .setName(t("modal.batchTitle"))
        .setDesc(t("modal.batchDesc"))
        .addButton((b) =>
          b.setButtonText(t("modal.batchBtn")).onClick(() => {
            this.decided = true;
            this.close();
            this.onChoose("batch-import");
          })
        );
    }

    new Setting(contentEl)
      .setName(t("modal.newThreadTitle"))
      .setDesc(t("modal.newThreadDesc"))
      .addButton((b) => {
        b.setButtonText(t("modal.newThreadBtn"));
        if (this.isMobile) b.setCta();
        b.onClick(() => {
          this.decided = true;
          this.close();
          this.onChoose("new-thread");
        });
      });

    new Setting(contentEl)
      .setName(t("modal.newRoomTitle"))
      .setDesc(t("modal.newRoomDesc"))
      .addButton((b) =>
        b.setButtonText(t("modal.newRoomBtn")).onClick(() => {
          this.decided = true;
          this.close();
          this.onChoose("new-room");
        })
      );
  }

  onClose(): void {
    if (!this.decided) {
      this.onCancel?.();
    }
  }
}

export interface BatchImportSelection {
  summary: ExternalThreadSummary;
  handle: string;
}

/**
 * Multi-select modal for batch-importing external Codex / Antigravity threads:
 * supports search, provider filtering, 1-click presets (last 24h / top 5 / top 10),
 * inline @handle customization, and automatic skipping of already-bound threads.
 */
export class BatchImportThreadsModal extends Modal {
  private selectedIds = new Set<string>();
  private handleDrafts = new Map<string, string>();
  private providerFilter: "all" | ProviderId = "all";
  private searchQuery = "";
  private syncMode: SyncMode = "recent";
  private listEl!: HTMLElement;
  private submitBtn!: HTMLButtonElement;

  constructor(
    app: App,
    private threads: ExternalThreadSummary[],
    private existingThreadMap: Map<string, string>, // threadId -> existing @handle
    private existingHandles: Set<string>, // lowercase existing handles
    private onImport: (
      selections: BatchImportSelection[],
      syncMode: SyncMode
    ) => Promise<void>
  ) {
    super(app);
    // Pre-generate collision-free default @handles for every unbound thread
    const taken = new Set(existingHandles);
    for (const t of threads) {
      if (existingThreadMap.has(t.externalId)) continue;
      const base = suggestHandleFromTitle(t.title);
      let candidate = base;
      let idx = 2;
      while (taken.has(candidate.toLowerCase())) {
        candidate = `${base}_${idx++}`;
      }
      taken.add(candidate.toLowerCase());
      this.handleDrafts.set(t.externalId, candidate);
    }
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("ap-batch-modal");
    contentEl.empty();
    contentEl.createEl("h2", { text: "批量导入外部会话" });

    // Row 1: Search + Provider filter + Sync range
    const controls = contentEl.createDiv({ cls: "ap-batch-controls" });
    const searchInput = controls.createEl("input", {
      type: "text",
      placeholder: "搜索会话标题或平台...",
      cls: "ap-batch-search",
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value.trim().toLowerCase();
      this.renderList();
    });

    const provSelect = controls.createEl("select", { cls: "dropdown" });
    provSelect.createEl("option", { value: "all", text: "全部平台" });
    provSelect.createEl("option", { value: "codex", text: "仅 Codex" });
    provSelect.createEl("option", { value: "agy", text: "仅 Antigravity" });
    provSelect.createEl("option", { value: "claude", text: "仅 Claude Code" });
    provSelect.createEl("option", { value: "workbuddy", text: "仅 WorkBuddy" });
    provSelect.addEventListener("change", () => {
      this.providerFilter = provSelect.value as "all" | ProviderId;
      this.renderList();
    });

    const syncSelect = controls.createEl("select", { cls: "dropdown" });
    syncSelect.createEl("option", { value: "recent", text: "导入最近 10 条历史" });
    syncSelect.createEl("option", { value: "append_from_now", text: "仅从现在起追加" });
    syncSelect.createEl("option", { value: "full", text: "导入最近 40 条历史" });
    syncSelect.value = this.syncMode;
    syncSelect.addEventListener("change", () => {
      this.syncMode = syncSelect.value as SyncMode;
    });

    // Row 2: Quick preset buttons
    const presets = contentEl.createDiv({ cls: "ap-batch-presets" });
    const addPresetBtn = (label: string, onClick: () => void) => {
      const b = presets.createEl("button", { text: label, cls: "ap-inline-btn" });
      b.type = "button";
      b.addEventListener("click", onClick);
    };

    addPresetBtn("近 24h 活跃", () => {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      this.selectedIds.clear();
      for (const t of this.getFilteredUnbound()) {
        if (t.updatedAt >= cutoff) this.selectedIds.add(t.externalId);
      }
      this.renderList();
    });

    addPresetBtn("最近 5 条", () => {
      this.selectedIds.clear();
      for (const t of this.getFilteredUnbound().slice(0, 5)) {
        this.selectedIds.add(t.externalId);
      }
      this.renderList();
    });

    addPresetBtn("最近 10 条", () => {
      this.selectedIds.clear();
      for (const t of this.getFilteredUnbound().slice(0, 10)) {
        this.selectedIds.add(t.externalId);
      }
      this.renderList();
    });

    addPresetBtn("清空勾选", () => {
      this.selectedIds.clear();
      this.renderList();
    });

    // Row 3: Scrollable list
    this.listEl = contentEl.createDiv({ cls: "ap-batch-list" });

    // Row 4: Footer action bar
    const footer = contentEl.createDiv({ cls: "ap-batch-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => this.close());

    this.submitBtn = footer.createEl("button", {
      text: "批量导入 (0)",
      cls: "mod-cta",
    });
    this.submitBtn.type = "button";
    this.submitBtn.addEventListener("click", async () => {
      const chosen = this.collectValidSelections();
      if (!chosen) return;
      this.submitBtn.disabled = true;
      this.submitBtn.setText(`正在导入 ${chosen.length} 条...`);
      this.close();
      await this.onImport(chosen, this.syncMode);
    });

    this.renderList();
  }

  private getFilteredThreads(): ExternalThreadSummary[] {
    return this.threads.filter((t) => {
      if (this.providerFilter !== "all" && t.provider !== this.providerFilter) {
        return false;
      }
      if (this.searchQuery) {
        const hay = `${t.title} ${t.provider} ${t.externalId}`.toLowerCase();
        if (!hay.includes(this.searchQuery)) return false;
      }
      return true;
    });
  }

  private getFilteredUnbound(): ExternalThreadSummary[] {
    return this.getFilteredThreads().filter(
      (t) => !this.existingThreadMap.has(t.externalId)
    );
  }

  private renderList(): void {
    this.listEl.empty();
    const visible = this.getFilteredThreads().slice(0, 120);
    if (visible.length === 0) {
      this.listEl.createDiv({
        text: "没有匹配的外部会话",
        cls: "ap-batch-empty",
      });
      this.updateSubmitLabel();
      return;
    }

    for (const item of visible) {
      const boundHandle = this.existingThreadMap.get(item.externalId);
      const row = this.listEl.createDiv({
        cls: `ap-batch-row${boundHandle ? " is-bound" : ""}`,
      });

      const cb = row.createEl("input", { type: "checkbox" });
      cb.disabled = Boolean(boundHandle);
      cb.checked = !boundHandle && this.selectedIds.has(item.externalId);
      cb.addEventListener("change", () => {
        if (cb.checked) this.selectedIds.add(item.externalId);
        else this.selectedIds.delete(item.externalId);
        this.updateSubmitLabel();
      });

      const info = row.createDiv({ cls: "ap-batch-info" });
      const top = info.createDiv({ cls: "ap-suggest-top" });
      top.createSpan({
        text:
          item.provider === "codex"
            ? "Codex"
            : item.provider === "claude"
              ? "Claude"
              : item.provider === "workbuddy"
                ? "WorkBuddy"
                : item.appSource === "desktop-app"
                  ? "AGY App"
                  : "AGY CLI",
        cls: `ap-badge ap-badge-${item.provider}`,
      });
      top.createSpan({ text: item.title, cls: "ap-batch-title" });
      info.createDiv({
        text: `${formatRelativeTime(item.updatedAt)} · ${new Date(
          item.updatedAt
        ).toLocaleString()}`,
        cls: "ap-suggest-desc",
      });

      if (boundHandle) {
        row.createSpan({
          text: `已绑定 @${boundHandle}`,
          cls: "ap-batch-bound-tag",
        });
      } else {
        const handleWrap = row.createDiv({ cls: "ap-batch-handle-wrap" });
        handleWrap.createSpan({ text: "@", cls: "ap-batch-at" });
        const input = handleWrap.createEl("input", {
          type: "text",
          cls: "ap-batch-handle-input",
          value: this.handleDrafts.get(item.externalId) ?? "",
          placeholder: "handle",
        });
        input.addEventListener("input", () => {
          this.handleDrafts.set(item.externalId, normalizeHandle(input.value));
          if (input.value.trim() && !this.selectedIds.has(item.externalId)) {
            this.selectedIds.add(item.externalId);
            cb.checked = true;
            this.updateSubmitLabel();
          }
        });
      }
    }

    this.updateSubmitLabel();
  }

  private updateSubmitLabel(): void {
    const count = this.selectedIds.size;
    this.submitBtn.setText(`批量导入 (${count})`);
    this.submitBtn.disabled = count === 0;
  }

  private collectValidSelections(): BatchImportSelection[] | null {
    const byId = new Map(this.threads.map((t) => [t.externalId, t]));
    const used = new Set(this.existingHandles);
    const out: BatchImportSelection[] = [];

    for (const id of this.selectedIds) {
      const summary = byId.get(id);
      if (!summary) continue;
      const check = validateHandle(this.handleDrafts.get(id) ?? "");
      if (!check.ok) {
        new Notice(
          `会话「${summary.title.slice(0, 20)}」名称不合法：${check.error}`
        );
        return null;
      }
      const handle = check.normalized;
      const key = handle.toLowerCase();
      if (used.has(key)) {
        new Notice(`存在重复的 @${handle}，请修改后再导入`);
        return null;
      }
      used.add(key);
      out.push({ summary, handle });
    }

    if (out.length === 0) {
      new Notice("请先勾选至少一条会话");
      return null;
    }
    return out;
  }
}

function formatRelativeTime(tsMs: number): string {
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.round(diffHr / 24)} 天前`;
}

export class RenameAgentModal extends Modal {
  private nextHandle: string;

  constructor(
    app: App,
    private currentHandle: string,
    private onConfirm: (newHandle: string) => Promise<void>
  ) {
    super(app);
    this.nextHandle = currentHandle;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", {
      text: t("modal.renameTitle", { handle: this.currentHandle }),
    });
    contentEl.createEl("p", {
      text: t("modal.renameDesc"),
      cls: "setting-item-description",
    });

    let submitFn!: () => Promise<void>;

    new Setting(contentEl)
      .setName(t("modal.renameField"))
      .addText((tInput) => {
        tInput.setValue(this.currentHandle).onChange((v) => {
          this.nextHandle = normalizeHandle(v);
        });
        tInput.inputEl.focus();
        tInput.inputEl.select();
        tInput.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submitFn();
          }
        });
      });

    submitFn = async () => {
      const check = validateHandle(this.nextHandle);
      if (!check.ok) {
        new Notice(check.error ?? "Invalid @handle");
        return;
      }
      if (check.normalized === this.currentHandle) {
        this.close();
        return;
      }
      this.close();
      await this.onConfirm(check.normalized);
    };

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t("modal.renameBtn"))
        .setCta()
        .onClick(() => void submitFn())
    );
  }
}

export class ManageRoomParticipantsModal extends Modal {
  private selected: Set<string>;
  private autoBounded: boolean;

  constructor(
    app: App,
    private roomTitle: string,
    private currentParticipants: string[],
    currentRelayMode: RelayMode,
    private contacts: AgentContact[],
    private onSave: (opts: {
      participants: string[];
      relayMode: RelayMode;
    }) => Promise<void>
  ) {
    super(app);
    this.selected = new Set(currentParticipants);
    this.autoBounded = currentRelayMode === "auto-bounded";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", {
      text: t("modal.manageRoomTitle", { title: this.roomTitle }),
    });
    contentEl.createEl("p", {
      text: t("modal.manageRoomDesc"),
      cls: "setting-item-description",
    });

    const knownLower = new Set(
      this.contacts.map((c) => c.handle.toLowerCase())
    );
    const staleMembers = this.currentParticipants.filter(
      (p) => !knownLower.has(p.toLowerCase())
    );

    if (staleMembers.length > 0) {
      contentEl.createEl("h4", { text: "通讯录中已改名或不存在的旧成员" });
      for (const stale of staleMembers) {
        new Setting(contentEl)
          .setName(`@${stale} (未找到对应 Agent)`)
          .setDesc("可能是旧名称或已删除，建议取消勾选并改选新名称")
          .addToggle((t) =>
            t.setValue(this.selected.has(stale)).onChange((v) => {
              if (v) this.selected.add(stale);
              else this.selected.delete(stale);
            })
          );
      }
    }

    const named = this.contacts.filter((c) => !c.isBuiltin);
    const builtins = this.contacts.filter((c) => c.isBuiltin);

    contentEl.createEl("h4", { text: t("modal.manageRoomNamed") });
    if (named.length === 0) {
      contentEl.createEl("p", {
        text: "通讯录里暂无命名 Agent，可先在下方邀请通用 @codex / @agy。",
        cls: "setting-item-description",
      });
    } else {
      for (const c of named) {
        const isSelected = this.hasSelected(c.handle);
        new Setting(contentEl)
          .setName(`@${c.handle} (${c.provider})`)
          .setDesc(c.description || c.filePath)
          .addToggle((t) =>
            t.setValue(isSelected).onChange((v) => {
              this.setSelected(c.handle, v);
            })
          );
      }
    }

    if (builtins.length > 0) {
      contentEl.createEl("h4", { text: t("modal.manageRoomBuiltins") });
      for (const c of builtins) {
        const isSelected = this.hasSelected(c.handle);
        new Setting(contentEl)
          .setName(`@${c.handle}`)
          .setDesc(c.description)
          .addToggle((t) =>
            t.setValue(isSelected).onChange((v) => {
              this.setSelected(c.handle, v);
            })
          );
      }
    }

    new Setting(contentEl)
      .setName(t("modal.autoRelay"))
      .setDesc(t("modal.autoRelayDesc"))
      .addToggle((tToggle) =>
        tToggle.setValue(this.autoBounded).onChange((v) => {
          this.autoBounded = v;
        })
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t("modal.saveMembersBtn"))
        .setCta()
        .onClick(async () => {
          const list = Array.from(this.selected);
          if (list.length === 0) {
            new Notice("请至少保留一位讨论室成员");
            return;
          }
          this.close();
          await this.onSave({
            participants: list,
            relayMode: this.autoBounded ? "auto-bounded" : "human-gated",
          });
        })
    );
  }

  private hasSelected(handle: string): boolean {
    const key = handle.toLowerCase();
    for (const s of this.selected) {
      if (s.toLowerCase() === key) return true;
    }
    return false;
  }

  private setSelected(handle: string, checked: boolean): void {
    const key = handle.toLowerCase();
    for (const s of Array.from(this.selected)) {
      if (s.toLowerCase() === key) this.selected.delete(s);
    }
    if (checked) this.selected.add(handle);
  }
}

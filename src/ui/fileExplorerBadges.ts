import { App, TFile } from "obsidian";
import { ActiveRunState } from "../engine/relay";
import { ExternalActiveRun } from "../engine/sync";
import { t } from "../i18n";
import { isProviderId, PROVIDER_CATALOG } from "../protocol/providers";
import { ContactsRegistry } from "../registry/contacts";
import { AgentPostSettings, ProviderId, ThreadStatus } from "../types";

export interface ThreadBadgeInput {
  docType: "agent-thread" | "agent-room";
  status: ThreadStatus;
  provider?: ProviderId;
  handle?: string;
  description?: string;
  activeRun?: Pick<ActiveRunState, "statusText" | "stage">;
}

export interface ThreadBadgeSpec {
  effectiveStatus: ThreadStatus;
  statusLabel: string;
  badgeText: string;
  badgeVariant: "running" | "unread" | "waiting" | "error" | "draft" | "provider";
  tooltip: string;
  renderSig: string;
}

export interface FolderRollupCounts {
  running: number;
  unread: number;
  waiting: number;
  error: number;
  total: number;
}

export interface FolderBadgePill {
  kind: "running" | "unread" | "waiting" | "error";
  count: number;
  label: string;
}

export interface FileExplorerSortItemLike {
  file?: { path?: string };
}

interface FileExplorerFolderLike {
  path?: string;
  isRoot?: () => boolean;
}

interface FileExplorerViewLike {
  containerEl: HTMLElement;
  ready?: boolean;
  getSortedFolderItems?: (
    folder: FileExplorerFolderLike
  ) => FileExplorerSortItemLike[];
  sort?: () => void;
  requestSort?: () => void;
}

/**
 * Pure helper that moves the configured Agent Post root folder to index 0
 * in the File Explorer's root-level sorted item list without mutating the input.
 */
export function pinRootFolderFirst<T extends FileExplorerSortItemLike>(
  items: T[],
  rootFolder: string,
  enabled: boolean
): T[] {
  if (!enabled || !rootFolder || items.length <= 1) return items;
  const idx = items.findIndex((item) => item?.file?.path === rootFolder);
  if (idx <= 0) return items;
  const next = items.slice();
  const [pinned] = next.splice(idx, 1);
  next.unshift(pinned);
  return next;
}

const VALID_STATUSES = new Set<ThreadStatus>([
  "draft",
  "queued",
  "running",
  "waiting",
  "unread",
  "idle",
  "error",
]);

const AP_OWN_CLASSES = [
  "ap-nav-status-icon",
  "ap-nav-status-badge",
  "ap-nav-folder-badges",
];

function isOurInjectedNode(node: Node): boolean {
  if (!node.instanceOf(HTMLElement)) return false;
  return AP_OWN_CLASSES.some((cls) => node.classList.contains(cls));
}

export function normalizeThreadStatus(raw: unknown): ThreadStatus {
  if (typeof raw === "string" && VALID_STATUSES.has(raw as ThreadStatus)) {
    return raw as ThreadStatus;
  }
  return "idle";
}

/**
 * Pure helper mapping an Agent Thread / Room's live + frontmatter state
 * to its File Explorer icon, compact right-side badge, and hover tooltip.
 */
export function resolveThreadBadgeSpec(input: ThreadBadgeInput): ThreadBadgeSpec {
  const effectiveStatus: ThreadStatus = input.activeRun
    ? "running"
    : normalizeThreadStatus(input.status);

  const platformName =
    input.docType === "agent-room"
      ? "Room"
      : input.provider
        ? PROVIDER_CATALOG[input.provider].displayName
        : "Agent";

  const platformTag =
    input.docType === "agent-room"
      ? "ROOM"
      : input.provider
        ? PROVIDER_CATALOG[input.provider].explorerTag
        : "AGENT";

  let statusLabel = t("badge.idle");
  let badgeText = platformTag;
  let badgeVariant: ThreadBadgeSpec["badgeVariant"] = "provider";

  switch (effectiveStatus) {
    case "running":
      statusLabel = input.activeRun?.statusText
        ? t("badge.runningTooltip", { text: input.activeRun.statusText })
        : t("badge.running");
      badgeText = t("badge.running");
      badgeVariant = "running";
      break;
    case "queued":
      statusLabel = t("badge.queuedTooltip");
      badgeText = t("badge.queued");
      badgeVariant = "running";
      break;
    case "unread":
      statusLabel = t("badge.unreadTooltip");
      badgeText = t("badge.unread");
      badgeVariant = "unread";
      break;
    case "waiting":
      statusLabel = t("badge.waitingTooltip");
      badgeText = t("badge.waiting");
      badgeVariant = "waiting";
      break;
    case "error":
      statusLabel = t("badge.errorTooltip");
      badgeText = t("badge.error");
      badgeVariant = "error";
      break;
    case "draft":
      statusLabel = t("badge.draftTooltip");
      badgeText = t("badge.draft");
      badgeVariant = "draft";
      break;
    case "idle":
    default:
      statusLabel = t("badge.idle");
      badgeText = platformTag;
      badgeVariant = "provider";
      break;
  }

  const tooltipParts: string[] = [];
  if (input.handle) {
    tooltipParts.push(
      input.docType === "agent-room" ? input.handle : `@${input.handle}`
    );
  }
  tooltipParts.push(platformName, statusLabel);
  if (input.description) {
    tooltipParts.push(input.description);
  }
  const tooltip = tooltipParts.join(" · ");
  const renderSig = `${effectiveStatus}|${badgeText}|${badgeVariant}|${tooltip}`;

  return {
    effectiveStatus,
    statusLabel,
    badgeText,
    badgeVariant,
    tooltip,
    renderSig,
  };
}

/**
 * Pure helper computing compact rollup pills for a parent folder (e.g. Threads / Rooms / Agent Post).
 */
export function buildFolderBadgePills(
  counts: FolderRollupCounts
): { pills: FolderBadgePill[]; tooltip: string; sig: string } {
  const pills: FolderBadgePill[] = [];
  const parts: string[] = [];

  if (counts.running > 0) {
    const lbl = t("badge.running");
    pills.push({ kind: "running", count: counts.running, label: lbl });
    parts.push(`${counts.running} ${lbl}`);
  }
  if (counts.unread > 0) {
    const lbl = t("badge.unread");
    pills.push({ kind: "unread", count: counts.unread, label: lbl });
    parts.push(`${counts.unread} ${lbl}`);
  }
  if (counts.waiting > 0) {
    const lbl = t("badge.waiting");
    pills.push({ kind: "waiting", count: counts.waiting, label: lbl });
    parts.push(`${counts.waiting} ${lbl}`);
  }
  if (counts.error > 0) {
    const lbl = t("badge.error");
    pills.push({ kind: "error", count: counts.error, label: lbl });
    parts.push(`${counts.error} ${lbl}`);
  }

  const tooltip =
    parts.length > 0
      ? t("folder.tooltipActive", { parts: parts.join(" · "), total: counts.total })
      : t("folder.tooltipCalm", { total: counts.total });
  const sig = pills.map((p) => `${p.kind}:${p.count}`).join(",") + `|${counts.total}`;

  return { pills, tooltip, sig };
}

/**
 * Decorates Obsidian's native File Explorer items for Agent Post threads, rooms,
 * parent folders (Threads / Rooms / Agent Post), and Agent Inbox with compact
 * live status icons & corner badges.
 */
export class FileExplorerStatusDecorator {
  private observers = new Map<HTMLElement, MutationObserver>();
  private patchedExplorers = new Map<
    FileExplorerViewLike,
    {
      hadOwn: boolean;
      original: NonNullable<FileExplorerViewLike["getSortedFolderItems"]>;
    }
  >();
  private lastPinSig: string | null = null;
  private rafId: number | null = null;
  private destroyed = false;

  constructor(
    private app: App,
    private contacts: ContactsRegistry,
    private getActiveRun: (filePath: string) => ActiveRunState | undefined,
    private getExternalRun: (filePath: string) => ExternalActiveRun | undefined,
    private getSettings: () => AgentPostSettings,
    private onBadgeClick?: (filePath: string, status: ThreadStatus) => void
  ) {}

  scheduleRefresh(): void {
    if (this.destroyed || this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      if (!this.destroyed) {
        this.refresh();
      }
    });
  }

  refresh(): void {
    if (this.destroyed) return;
    const settings = this.getSettings();
    this.syncPinnedRootFolder(settings);
    this.attachObserversToExplorerLeaves();

    const { fileSpecs, folderCounts, totalAttention } = this.collectStatusSnapshot(settings);

    const leaves = this.app.workspace.getLeavesOfType("file-explorer");
    for (const leaf of leaves) {
      const root = leaf.view.containerEl;

      // 1. Decorate Agent Thread / Room files & Agent Inbox
      const fileTitles = root.querySelectorAll<HTMLElement>(".nav-file-title[data-path]");
      for (const titleEl of Array.from(fileTitles)) {
        const path = titleEl.getAttribute("data-path");
        if (!path) continue;

        const spec = fileSpecs.get(path);
        if (spec) {
          this.applyFileBadge(titleEl, path, spec);
        } else if (path === settings.inboxPath) {
          this.applyInboxBadge(titleEl, totalAttention);
        } else if (titleEl.dataset.apRenderSig) {
          this.clearElementBadges(titleEl);
        }
      }

      // 2. Decorate parent folders (Threads / Rooms / Agent Post) with rollup badges
      //    and apply a subtle divider under the pinned Agent Post root folder.
      //    NOTE: Actual top-pinning is done via File Explorer's native getSortedFolderItems
      //    hook (never CSS flex/order, which breaks Obsidian's virtualized tree layout).
      const folderTitles = root.querySelectorAll<HTMLElement>(
        ".nav-folder-title[data-path]"
      );
      for (const folderEl of Array.from(folderTitles)) {
        const path = folderEl.getAttribute("data-path");
        if (!path) continue;
        const counts = folderCounts.get(path);
        if (counts) {
          this.applyFolderBadge(folderEl, counts);
        } else if (folderEl.dataset.apRenderSig) {
          this.clearElementBadges(folderEl);
        }

        const folderItem = folderEl.parentElement;
        if (folderItem) {
          const shouldMarkPinned =
            settings.pinRootFolderTop && path === settings.rootFolder;
          if (shouldMarkPinned) {
            folderItem.classList.add("ap-pinned-root-folder");
          } else if (folderItem.classList.contains("ap-pinned-root-folder")) {
            folderItem.classList.remove("ap-pinned-root-folder");
          }
        }
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const obs of this.observers.values()) {
      obs.disconnect();
    }
    this.observers.clear();

    for (const [view, saved] of this.patchedExplorers.entries()) {
      try {
        if (saved.hadOwn) {
          view.getSortedFolderItems = saved.original;
        } else {
          delete view.getSortedFolderItems;
        }
        if (view.containerEl?.isConnected) {
          if (view.ready && typeof view.sort === "function") {
            view.sort();
          } else {
            view.requestSort?.();
          }
        }
      } catch {
        // Ignore teardown errors on detached views
      }
    }
    this.patchedExplorers.clear();
    this.lastPinSig = null;

    const leaves = this.app.workspace.getLeavesOfType("file-explorer");
    for (const leaf of leaves) {
      const decorated = leaf.view.containerEl.querySelectorAll<HTMLElement>(
        "[data-ap-render-sig], [data-ap-status]"
      );
      for (const el of Array.from(decorated)) {
        this.clearElementBadges(el);
      }
      for (const el of Array.from(
        leaf.view.containerEl.querySelectorAll<HTMLElement>(
          ".ap-pinned-root-folder"
        )
      )) {
        el.classList.remove("ap-pinned-root-folder");
      }
      for (const el of Array.from(
        leaf.view.containerEl.querySelectorAll<HTMLElement>(
          ".ap-pinned-root-parent"
        )
      )) {
        el.classList.remove("ap-pinned-root-parent");
      }
    }
  }

  /**
   * Patches Obsidian's File Explorer `getSortedFolderItems` method so that the
   * Agent Post root folder is genuinely placed at index 0 in Obsidian's internal
   * virtualized tree (`infinityScroll.rootEl.vChildren`), avoiding any CSS
   * `display: flex` / `order` mismatch that can cause child folders to render blank.
   */
  private syncPinnedRootFolder(settings: AgentPostSettings): void {
    const pinSig = `${settings.pinRootFolderTop ? "1" : "0"}|${settings.rootFolder}`;
    const pinConfigChanged = this.lastPinSig !== null && this.lastPinSig !== pinSig;
    const activeViews = new Set<FileExplorerViewLike>();

    const leaves = this.app.workspace.getLeavesOfType("file-explorer");
    for (const leaf of leaves) {
      const view = leaf.view as unknown as FileExplorerViewLike;
      if (!view || typeof view.getSortedFolderItems !== "function") continue;
      activeViews.add(view);

      let newlyPatched = false;
      if (!this.patchedExplorers.has(view)) {
        const original = view.getSortedFolderItems;
        const hadOwn = Object.prototype.hasOwnProperty.call(
          view,
          "getSortedFolderItems"
        );
        this.patchedExplorers.set(view, { hadOwn, original });
        view.getSortedFolderItems = (folder: FileExplorerFolderLike) => {
          const items = original.call(view, folder);
          const isRoot =
            typeof folder?.isRoot === "function"
              ? folder.isRoot()
              : folder?.path === "" || folder?.path === "/";
          if (!isRoot) return items;
          const current = this.getSettings();
          return pinRootFolderFirst(
            items,
            current.rootFolder,
            current.pinRootFolderTop
          );
        };
        newlyPatched = true;
      }

      if (newlyPatched || pinConfigChanged) {
        try {
          if (view.ready && typeof view.sort === "function") {
            view.sort();
          } else {
            view.requestSort?.();
          }
        } catch {
          // Ignore transient sort errors during workspace initialization
        }
      }
    }

    for (const view of Array.from(this.patchedExplorers.keys())) {
      if (!activeViews.has(view) || !view.containerEl?.isConnected) {
        this.patchedExplorers.delete(view);
      }
    }
    this.lastPinSig = pinSig;
  }

  private attachObserversToExplorerLeaves(): void {
    const activeContainers = new Set<HTMLElement>();
    const leaves = this.app.workspace.getLeavesOfType("file-explorer");

    for (const leaf of leaves) {
      const container =
        leaf.view.containerEl.querySelector<HTMLElement>(".nav-files-container") ??
        leaf.view.containerEl;
      activeContainers.add(container);

      if (!this.observers.has(container)) {
        const observer = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const n of Array.from(m.addedNodes)) {
              if (!isOurInjectedNode(n)) {
                this.scheduleRefresh();
                return;
              }
            }
            for (const n of Array.from(m.removedNodes)) {
              if (!isOurInjectedNode(n)) {
                this.scheduleRefresh();
                return;
              }
            }
          }
        });
        observer.observe(container, { childList: true, subtree: true });
        this.observers.set(container, observer);
      }
    }

    // Prune observers for closed File Explorer leaves
    for (const [el, obs] of this.observers.entries()) {
      if (!activeContainers.has(el) || !el.isConnected) {
        obs.disconnect();
        this.observers.delete(el);
      }
    }
  }

  private collectStatusSnapshot(settings: AgentPostSettings): {
    fileSpecs: Map<string, ThreadBadgeSpec>;
    folderCounts: Map<string, FolderRollupCounts>;
    totalAttention: FolderRollupCounts;
  } {
    const fileSpecs = new Map<string, ThreadBadgeSpec>();
    const watchedFolders = Array.from(
      new Set([settings.threadsFolder, settings.roomsFolder, settings.rootFolder].filter(Boolean))
    );
    const folderCounts = new Map<string, FolderRollupCounts>();
    for (const folder of watchedFolders) {
      folderCounts.set(folder, {
        running: 0,
        unread: 0,
        waiting: 0,
        error: 0,
        total: 0,
      });
    }
    const totalAttention: FolderRollupCounts = {
      running: 0,
      unread: 0,
      waiting: 0,
      error: 0,
      total: 0,
    };

    const mdFiles = this.app.vault.getMarkdownFiles();
    for (const file of mdFiles) {
      const info = this.resolveFileInfo(file);
      if (!info) continue;

      const spec = resolveThreadBadgeSpec(info);
      fileSpecs.set(file.path, spec);

      this.tallyStatus(totalAttention, spec.effectiveStatus);
      for (const folder of watchedFolders) {
        if (file.path.startsWith(`${folder}/`)) {
          const bucket = folderCounts.get(folder);
          if (bucket) this.tallyStatus(bucket, spec.effectiveStatus);
        }
      }
    }

    return { fileSpecs, folderCounts, totalAttention };
  }

  private tallyStatus(bucket: FolderRollupCounts, status: ThreadStatus): void {
    bucket.total++;
    if (status === "running" || status === "queued") bucket.running++;
    else if (status === "unread") bucket.unread++;
    else if (status === "waiting") bucket.waiting++;
    else if (status === "error") bucket.error++;
  }

  private resolveFileInfo(file: TFile): ThreadBadgeInput | null {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const contact = this.contacts.getByFilePath(file.path);

    const rawType = fm?.type ?? (contact ? "agent-thread" : undefined);
    if (rawType !== "agent-thread" && rawType !== "agent-room") {
      return null;
    }

    const rawProvider = fm?.provider ?? contact?.provider;
    const provider: ProviderId | undefined = isProviderId(rawProvider)
      ? rawProvider
      : undefined;

    const status = normalizeThreadStatus(fm?.status ?? contact?.status);
    const handle =
      (typeof fm?.handle === "string" && fm.handle.trim()) ||
      contact?.handle ||
      file.basename;
    const description =
      (typeof fm?.description === "string" && fm.description.trim()) ||
      contact?.description ||
      "";
    const localRun = this.getActiveRun(file.path);
    const extRun = localRun ? undefined : this.getExternalRun(file.path);
    const activeRun = localRun
      ? localRun.filePath !== file.path
        ? {
            stage: localRun.stage,
            statusText: `[${localRun.filePath.split("/").pop()?.replace(/\.md$/i, "") ?? localRun.filePath}] ${localRun.statusText}`,
          }
        : localRun
      : extRun
        ? { stage: extRun.stage, statusText: extRun.statusText }
        : undefined;

    return {
      docType: rawType,
      status,
      provider,
      handle,
      description,
      activeRun,
    };
  }

  private applyFileBadge(
    titleEl: HTMLElement,
    filePath: string,
    spec: ThreadBadgeSpec
  ): void {
    const hasIcon = Boolean(titleEl.querySelector(":scope > .ap-nav-status-icon"));
    const hasBadge = Boolean(titleEl.querySelector(":scope > .ap-nav-status-badge"));
    if (hasIcon && hasBadge && titleEl.dataset.apRenderSig === spec.renderSig) {
      return;
    }

    this.clearElementBadges(titleEl);
    titleEl.dataset.apStatus = spec.effectiveStatus;
    titleEl.dataset.apRenderSig = spec.renderSig;

    // 1. Left status indicator before filename
    const iconEl = createSpan({
      cls: `ap-nav-status-icon ap-nav-status-${spec.effectiveStatus}`,
      attr: { "aria-label": spec.tooltip },
    });

    const contentEl = titleEl.querySelector(":scope > .nav-file-title-content");
    if (contentEl) {
      titleEl.insertBefore(iconEl, contentEl);
    } else {
      titleEl.prepend(iconEl);
    }

    // 2. Right-side compact status / platform tag (clickable for `waiting` / `error` to jump straight to pending action!)
    const isActionableBadge =
      Boolean(this.onBadgeClick) &&
      (spec.effectiveStatus === "waiting" || spec.effectiveStatus === "error");
    const badgeEl = titleEl.createSpan({
      cls: `ap-nav-status-badge ap-nav-badge-${spec.badgeVariant}${
        isActionableBadge ? " ap-nav-badge-clickable" : ""
      }`,
      text: spec.badgeText,
      attr: { "aria-label": spec.tooltip },
    });
    if (isActionableBadge) {
      badgeEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.onBadgeClick?.(filePath, spec.effectiveStatus);
      });
    }
  }

  private applyInboxBadge(
    titleEl: HTMLElement,
    counts: FolderRollupCounts
  ): void {
    const attentionCount = counts.unread + counts.waiting + counts.error;
    if (attentionCount <= 0) {
      if (titleEl.dataset.apRenderSig) this.clearElementBadges(titleEl);
      return;
    }

    const variant: ThreadBadgeSpec["badgeVariant"] =
      counts.error > 0
        ? "error"
        : counts.waiting > 0
          ? "waiting"
          : "unread";
    const { tooltip } = buildFolderBadgePills(counts);
    const sig = `inbox|${attentionCount}|${variant}|${tooltip}`;

    const hasBadge = Boolean(titleEl.querySelector(":scope > .ap-nav-status-badge"));
    if (hasBadge && titleEl.dataset.apRenderSig === sig) {
      return;
    }

    this.clearElementBadges(titleEl);
    titleEl.dataset.apStatus = variant;
    titleEl.dataset.apRenderSig = sig;

    titleEl.createSpan({
      cls: `ap-nav-status-badge ap-nav-badge-${variant} ap-nav-inbox-count`,
      text: String(attentionCount),
      attr: { "aria-label": t("folder.inboxAria", { tooltip }) },
    });
  }

  private applyFolderBadge(
    folderEl: HTMLElement,
    counts: FolderRollupCounts
  ): void {
    const { pills, tooltip, sig } = buildFolderBadgePills(counts);
    if (pills.length === 0) {
      if (folderEl.dataset.apRenderSig) this.clearElementBadges(folderEl);
      return;
    }

    const hasWrap = Boolean(folderEl.querySelector(":scope > .ap-nav-folder-badges"));
    if (hasWrap && folderEl.dataset.apRenderSig === sig) {
      return;
    }

    this.clearElementBadges(folderEl);
    folderEl.dataset.apRenderSig = sig;

    // Build off-DOM first so attaching the container triggers only one MutationObserver entry
    // that `isOurInjectedNode` immediately ignores.
    const wrap = createSpan({
      cls: "ap-nav-folder-badges",
      attr: { "aria-label": tooltip },
    });

    for (const pill of pills) {
      const pillEl = wrap.createSpan({
        cls: `ap-nav-folder-pill ap-nav-pill-${pill.kind}`,
      });
      pillEl.createSpan({
        cls: `ap-nav-pill-dot ap-nav-status-${pill.kind}`,
      });
      pillEl.appendText(String(pill.count));
    }

    folderEl.appendChild(wrap);
  }

  private clearElementBadges(el: HTMLElement): void {
    for (const cls of AP_OWN_CLASSES) {
      const existing = el.querySelectorAll(`:scope > .${cls}`);
      for (const node of Array.from(existing)) {
        node.remove();
      }
    }
    delete el.dataset.apStatus;
    delete el.dataset.apRenderSig;
  }
}

import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";
import { EditorState, RangeSetBuilder, StateField } from "@codemirror/state";
import { ActiveRunState } from "../../engine/relay";
import { ExternalActiveRun } from "../../engine/sync";
import { t } from "../../i18n";
import { UNCHECKED_DRAFT_GATE_RE } from "../../protocol/markdown";
import {
  findLatestPendingAction,
  PendingActionDecision,
  PendingActionRecord,
} from "../../protocol/pendingAction";
import {
  bindButtonTap,
  refreshThreadWidgetEffect,
  resolveEditorFilePath,
  ThreadWidgetCallbacks,
} from "./types";

class DraftActionBarWidget extends WidgetType {
  private readonly isRunning: boolean;
  private readonly isExternalRunning: boolean;
  private readonly runReceiptKey: string;
  private readonly remoteOwnerLabel: string | null;
  private readonly remoteRunningOwner: string | null;
  private readonly isMobile: boolean;
  private readonly pendingAction: PendingActionRecord | null;
  private readonly pendingActionSig: string;
  private cleanupFns = new WeakMap<HTMLElement, () => void>();

  constructor(
    private filePath: string,
    private isRoom: boolean,
    run: ActiveRunState | undefined,
    extRun: ExternalActiveRun | undefined,
    remoteOwnerLabel: string | null,
    remoteRunningOwner: string | null,
    isMobile: boolean,
    pendingAction: PendingActionRecord | null,
    private callbacks: ThreadWidgetCallbacks
  ) {
    super();
    this.isRunning = Boolean(run);
    this.isExternalRunning = !run && Boolean(extRun);
    this.runReceiptKey =
      run?.receiptKey ?? (extRun ? `ext:${extRun.threadId}` : "");
    this.remoteOwnerLabel = remoteOwnerLabel;
    this.remoteRunningOwner = remoteRunningOwner;
    this.isMobile = isMobile;
    this.pendingAction = pendingAction;
    this.pendingActionSig = pendingAction
      ? `${pendingAction.actionId}|${pendingAction.state}|${pendingAction.reason}|${pendingAction.target}`
      : "";
  }

  /**
   * Compare ONLY structural run identity so live progress ticks / statusText updates
   * update the status text in-place without flashing the CM6 block widget.
   */
  eq(other: DraftActionBarWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.isRoom === other.isRoom &&
      this.isRunning === other.isRunning &&
      this.isExternalRunning === other.isExternalRunning &&
      this.runReceiptKey === other.runReceiptKey &&
      this.remoteOwnerLabel === other.remoteOwnerLabel &&
      this.remoteRunningOwner === other.remoteRunningOwner &&
      this.isMobile === other.isMobile &&
      this.pendingActionSig === other.pendingActionSig
    );
  }

  toDOM(): HTMLElement {
    const host = createDiv({ cls: "ap-inline-bar-host" });

    if (!this.isRunning && this.pendingAction) {
      this.renderPendingActionBanner(host, this.pendingAction);
    }

    const wrap = host.createDiv();

    if (this.isRunning) {
      this.renderRunningBar(host, wrap);
      return host;
    }

    if (this.isExternalRunning) {
      this.renderExternalRunningBar(host, wrap);
      return host;
    }

    if (this.remoteRunningOwner) {
      this.renderRemoteRunningBar(wrap);
      return host;
    }

    this.renderIdleBar(wrap);
    return host;
  }

  private renderPendingActionBanner(
    host: HTMLElement,
    action: PendingActionRecord
  ): void {
    const variantCls =
      action.reason === "needs_reconcile"
        ? "ap-pending-action-reconcile"
        : "ap-pending-action-waiting";
    const banner = host.createDiv({
      cls: `ap-pending-action-banner ${variantCls}`,
    });

    const titleText =
      action.reason === "max_hops"
        ? t("action.maxHopsTitle", {
            hop: Math.max(1, action.hop - 1),
            target: action.target,
          })
        : action.reason === "manual_approval"
          ? t("action.manualTitle", { target: action.target })
          : t("action.reconcileTitle", { target: action.target });

    banner.createDiv({ cls: "ap-pending-action-title", text: titleText });

    const actionsRow = banner.createDiv({ cls: "ap-bar-actions" });
    let submitted = false;
    const lockAndResolve = (
      decision: PendingActionDecision,
      btns: HTMLButtonElement[]
    ) => {
      if (submitted) return;
      submitted = true;
      for (const b of btns) b.disabled = true;
      this.callbacks.onResolvePendingAction?.(
        this.filePath,
        action.actionId,
        decision
      );
    };

    if (action.reason === "max_hops") {
      const continueBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
        text: t("action.continueRelay"),
        attr: { type: "button" },
      });
      const endBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn",
        text: t("action.endRelay"),
        attr: { type: "button" },
      });
      const btns = [continueBtn, endBtn];
      bindButtonTap(continueBtn, () => lockAndResolve("approve", btns));
      bindButtonTap(endBtn, () => lockAndResolve("dismiss", btns));
    } else if (action.reason === "manual_approval") {
      const allowBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
        text: t("action.allow"),
        attr: { type: "button" },
      });
      const rejectBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn",
        text: t("action.reject"),
        attr: { type: "button" },
      });
      const btns = [allowBtn, rejectBtn];
      bindButtonTap(allowBtn, () => lockAndResolve("approve", btns));
      bindButtonTap(rejectBtn, () => lockAndResolve("dismiss", btns));
    } else {
      const detailsBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn",
        text: t("action.viewDetails"),
        attr: { type: "button" },
      });
      const confirmBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
        text: t("action.confirmDone"),
        attr: { type: "button" },
      });
      const retryBtn = actionsRow.createEl("button", {
        cls: "ap-inline-btn ap-inline-btn-danger",
        text: t("action.explicitRetry"),
        attr: { type: "button" },
      });
      const lockBtns = [confirmBtn, retryBtn];
      bindButtonTap(detailsBtn, () =>
        this.callbacks.onInspectPendingAction?.(this.filePath, action)
      );
      bindButtonTap(confirmBtn, () => lockAndResolve("confirm_done", lockBtns));
      bindButtonTap(retryBtn, () => lockAndResolve("explicit_retry", lockBtns));
    }
  }

  destroy(dom: HTMLElement): void {
    const cleanup = this.cleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      this.cleanupFns.delete(dom);
    }
  }

  ignoreEvent(): boolean {
    return true;
  }

  private renderRunningBar(host: HTMLElement, wrap: HTMLElement): void {
    wrap.className = "ap-inline-bar ap-inline-bar-running";

    const statusRow = wrap.createDiv({ cls: "ap-bar-status-row" });
    statusRow.createSpan({ cls: "ap-bar-spinner" });
    const status = statusRow.createSpan({ cls: "ap-inline-status" });

    const metaGroup = statusRow.createDiv({ cls: "ap-bar-meta" });
    const elapsed = metaGroup.createSpan({ cls: "ap-bar-elapsed" });
    const modePill = metaGroup.createSpan({ cls: "ap-steer-mode-pill" });

    const actionRow = wrap.createDiv({ cls: "ap-bar-action-row" });
    actionRow.createSpan({
      cls: "ap-inline-hint",
      text: t("bar.hintRunning"),
    });

    const btnGroup = actionRow.createDiv({ cls: "ap-bar-actions" });

    const stopBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn ap-inline-btn-danger",
      text: t("bar.stop"),
      attr: { type: "button" },
    });

    const steerBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
      text: t("bar.steer"),
      attr: { type: "button" },
    });
    bindButtonTap(steerBtn, () => this.callbacks.onTriggerSend(this.filePath));

    const syncLiveState = () => {
      const cur = this.callbacks.getActiveRun(this.filePath);
      if (!cur) return;
      const elapsedSec = Math.max(
        1,
        Math.round((Date.now() - cur.startedAt) / 1000)
      );
      const source = cur.filePath !== this.filePath
        ? cur.filePath.split("/").pop()?.replace(/\.md$/i, "")
        : undefined;
      status.textContent = source ? `${source} · ${cur.statusText}` : cur.statusText;
      status.setAttribute("title", status.textContent);
      elapsed.textContent = formatElapsed(elapsedSec);

      if (cur.steerController) {
        modePill.toggleClass("ap-hidden", false);
        const isNative = cur.steerController.mode === "native";
        modePill.textContent = isNative
          ? t("bar.steerNative")
          : t("bar.steerRedirect");
        modePill.setAttribute(
          "aria-label",
          isNative ? t("bar.steerNativeAria") : t("bar.steerRedirectAria")
        );
      } else {
        modePill.toggleClass("ap-hidden", true);
      }
    };

    syncLiveState();

    let unsubscribe: (() => void) | undefined;
    let ticker: number | null = null;
    const teardown = () => {
      if (ticker !== null) {
        window.clearInterval(ticker);
        ticker = null;
      }
      unsubscribe?.();
      unsubscribe = undefined;
    };

    if (this.callbacks.subscribeActiveRuns) {
      unsubscribe = this.callbacks.subscribeActiveRuns(() => {
        if (!wrap.isConnected) {
          teardown();
          return;
        }
        syncLiveState();
      });
    }

    ticker = window.setInterval(() => {
      if (!wrap.isConnected) {
        teardown();
        return;
      }
      syncLiveState();
    }, 1000);

    this.cleanupFns.set(host, teardown);

    bindButtonTap(stopBtn, () => {
      teardown();
      this.callbacks.onCancelRun(this.filePath);
    });
  }

  private renderExternalRunningBar(host: HTMLElement, wrap: HTMLElement): void {
    wrap.className = "ap-inline-bar ap-inline-bar-external";

    const left = wrap.createDiv({ cls: "ap-bar-status-row" });
    left.createSpan({ cls: "ap-bar-spinner" });
    const status = left.createSpan({ cls: "ap-inline-status" });

    const renderExtStatus = () => {
      const cur = this.callbacks.getExternalRun?.(this.filePath);
      if (!cur) return;
      status.textContent = t("bar.externalSuffix", { text: cur.statusText });
    };
    renderExtStatus();

    if (this.callbacks.subscribeActiveRuns) {
      let unsubscribe: (() => void) | undefined;
      const teardown = () => {
        unsubscribe?.();
        unsubscribe = undefined;
      };
      unsubscribe = this.callbacks.subscribeActiveRuns(() => {
        if (!wrap.isConnected) {
          teardown();
          return;
        }
        renderExtStatus();
      });
      this.cleanupFns.set(host, teardown);
    }

    const sendBtn = wrap.createEl("button", {
      cls: "ap-inline-btn",
      text: t("bar.forceSend"),
      attr: { type: "button" },
    });
    bindButtonTap(sendBtn, () => this.callbacks.onTriggerSend(this.filePath));
  }

  private renderRemoteRunningBar(wrap: HTMLElement): void {
    wrap.className =
      "ap-inline-bar ap-inline-bar-running ap-inline-bar-remote-running";

    const statusRow = wrap.createDiv({ cls: "ap-bar-status-row" });
    statusRow.createSpan({ cls: "ap-bar-spinner" });
    statusRow.createSpan({
      cls: "ap-inline-status",
      text: t("bar.hintRemoteRunning", {
        host: this.remoteRunningOwner ?? "",
      }),
    });

    const actionRow = wrap.createDiv({ cls: "ap-bar-action-row" });
    const btnGroup = actionRow.createDiv({ cls: "ap-bar-actions" });

    const steerBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
      text: this.isMobile
        ? t("bar.steerRemoteMobile", { host: this.remoteRunningOwner ?? "" })
        : t("bar.steerRemote", { host: this.remoteRunningOwner ?? "" }),
      attr: { type: "button" },
    });
    bindButtonTap(steerBtn, () => this.callbacks.onTriggerSend(this.filePath));

    const switchBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn",
      text: this.isRoom ? t("bar.onlyOne") : t("bar.switchAgent"),
      attr: { type: "button" },
    });
    bindButtonTap(switchBtn, () => this.callbacks.onSwitchTarget(this.filePath));
  }

  private renderIdleBar(wrap: HTMLElement): void {
    wrap.className = "ap-inline-bar ap-inline-bar-idle";

    const btnGroup = wrap.createDiv({ cls: "ap-bar-actions" });

    const sendBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn ap-inline-btn-primary mod-cta",
      text: this.remoteOwnerLabel
        ? this.isMobile
          ? t("bar.sendRemoteMobile", { host: this.remoteOwnerLabel })
          : t("bar.sendRemote", { host: this.remoteOwnerLabel })
        : this.isMobile
          ? t("bar.sendMobile")
          : t("bar.send"),
      attr: { type: "button" },
    });
    bindButtonTap(sendBtn, () => this.callbacks.onTriggerSend(this.filePath));

    if (this.isRoom && this.callbacks.onManageRoomParticipants) {
      const membersBtn = btnGroup.createEl("button", {
        cls: "ap-inline-btn",
        text: t("bar.manageMembers"),
        attr: { type: "button" },
      });
      bindButtonTap(membersBtn, () =>
        this.callbacks.onManageRoomParticipants?.(this.filePath)
      );
    }

    const switchBtn = btnGroup.createEl("button", {
      cls: "ap-inline-btn",
      text: this.isRoom ? t("bar.onlyOne") : t("bar.switchAgent"),
      attr: { type: "button" },
    });
    bindButtonTap(switchBtn, () => this.callbacks.onSwitchTarget(this.filePath));

    wrap.createSpan({
      cls: "ap-inline-hint",
      text: this.remoteOwnerLabel
        ? this.isMobile
          ? t("bar.hintRemoteMobile", { host: this.remoteOwnerLabel })
          : t("bar.hintRemote", { host: this.remoteOwnerLabel })
        : t("bar.hintIdle"),
    });
  }
}

function formatElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

interface ActionBarFieldState {
  decorations: DecorationSet;
  gateLineFrom: number | null;
  fmEndOffset: number;
  pendingActionLineTo: number | null;
}

function findFrontmatterEndOffset(doc: EditorState["doc"]): number {
  if (doc.lines < 2 || doc.line(1).text.trim() !== "---") return 0;
  const maxLines = Math.min(doc.lines, 40);
  for (let ln = 2; ln <= maxLines; ln++) {
    if (doc.line(ln).text.trim() === "---") {
      return doc.line(ln).to;
    }
  }
  return 0;
}

function buildActionBarState(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks
): ActionBarFieldState {
  const filePath = resolveEditorFilePath(state, callbacks);
  if (!filePath) {
    return {
      decorations: Decoration.none,
      gateLineFrom: null,
      fmEndOffset: 0,
      pendingActionLineTo: null,
    };
  }

  const doc = state.doc;
  const headText = doc.sliceString(0, Math.min(600, doc.length));
  const isThread = headText.includes("type: agent-thread");
  const isRoom = headText.includes("type: agent-room");
  if (!isThread && !isRoom) {
    return {
      decorations: Decoration.none,
      gateLineFrom: null,
      fmEndOffset: 0,
      pendingActionLineTo: null,
    };
  }

  const fmEndOffset = findFrontmatterEndOffset(doc);
  const run = callbacks.getActiveRun(filePath);
  const extRun = run ? undefined : callbacks.getExternalRun?.(filePath);
  const remoteOwnerLabel =
    !run && !extRun ? callbacks.getRemoteOwnerLabel?.(filePath) ?? null : null;
  const remoteRunningOwner =
    !run && !extRun ? callbacks.getRemoteRunningOwner?.(filePath) ?? null : null;
  const isMobile = Boolean(callbacks.isMobile?.());
  const tailOffset = doc.length > 24000 ? doc.length - 24000 : 0;
  const pendingAction =
    !run && !extRun
      ? findLatestPendingAction(
          tailOffset > 0 ? doc.sliceString(tailOffset, doc.length) : doc.toString()
        )
      : null;
  let pendingActionLineTo: number | null = null;
  if (pendingAction) {
    const startLineNum = tailOffset > 0 ? doc.lineAt(tailOffset).number : 1;
    const absLineNum = Math.min(doc.lines, startLineNum + pendingAction.lineIndex);
    pendingActionLineTo = doc.line(absLineNum).to;
  }
  const builder = new RangeSetBuilder<Decoration>();

  let targetLineNum = -1;
  for (let ln = doc.lines; ln >= 1; ln--) {
    const text = doc.line(ln).text;
    if (UNCHECKED_DRAFT_GATE_RE.test(text)) {
      targetLineNum = ln;
      break;
    }
    if (ln < doc.lines - 80) break;
  }

  if (targetLineNum === -1 && (run || extRun || pendingAction)) {
    targetLineNum = doc.lines;
  }

  if (targetLineNum !== -1) {
    const line = doc.line(targetLineNum);
    builder.add(
      line.to,
      line.to,
      Decoration.widget({
        widget: new DraftActionBarWidget(
          filePath,
          isRoom,
          run,
          extRun,
          remoteOwnerLabel,
          remoteRunningOwner,
          isMobile,
          pendingAction,
          callbacks
        ),
        block: true,
        side: 1,
      })
    );
    return {
      decorations: builder.finish(),
      gateLineFrom: line.from,
      fmEndOffset,
      pendingActionLineTo,
    };
  }

  return {
    decorations: builder.finish(),
    gateLineFrom: null,
    fmEndOffset,
    pendingActionLineTo,
  };
}

export function createActionBarField(callbacks: ThreadWidgetCallbacks) {
  return StateField.define<ActionBarFieldState>({
    create(state) {
      return buildActionBarState(state, callbacks);
    },
    update(prev, tr) {
      const wantsRefresh = tr.effects.some((e) =>
        e.is(refreshThreadWidgetEffect)
      );
      if (wantsRefresh) {
        return buildActionBarState(tr.state, callbacks);
      }
      if (!tr.docChanged) {
        return prev;
      }

      // Fast-path during normal typing & iOS/macOS CJK IME composition:
      // if all edits are strictly between frontmatter (and any pending action line) and the
      // existing bottom gate line without introducing checkbox/action markers, map the existing
      // block widget in O(1) instead of rebuilding the DecorationSet on every composition event.
      if (prev.gateLineFrom !== null) {
        const gateFrom = prev.gateLineFrom;
        const safeUpperBound = Math.max(
          prev.fmEndOffset,
          prev.pendingActionLineTo ?? 0
        );
        let safeToMap = true;
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          if (!safeToMap) return;
          if (fromA <= safeUpperBound || toA >= gateFrom) {
            safeToMap = false;
            return;
          }
          const ins = inserted.toString();
          if (
            ins.includes("[ ]") ||
            ins.includes("[x]") ||
            ins.includes("[X]") ||
            ins.includes("ap:action=")
          ) {
            safeToMap = false;
          }
        });
        if (safeToMap) {
          return {
            decorations: prev.decorations.map(tr.changes),
            gateLineFrom: tr.changes.mapPos(gateFrom),
            fmEndOffset: prev.fmEndOffset,
            pendingActionLineTo: prev.pendingActionLineTo,
          };
        }
      }

      return buildActionBarState(tr.state, callbacks);
    },
    provide: (field) =>
      EditorView.decorations.from(field, (s) => s.decorations),
  });
}

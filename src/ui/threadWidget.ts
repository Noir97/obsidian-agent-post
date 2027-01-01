import {
  Decoration,
  DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import {
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import { ActiveRunState } from "../engine/relay";
import { ExternalActiveRun } from "../engine/sync";
import { t } from "../i18n";
import { UNCHECKED_DRAFT_GATE_RE } from "../protocol/markdown";

export const refreshThreadWidgetEffect = StateEffect.define<void>();

export interface ThreadWidgetCallbacks {
  getActiveFilePath: () => string | null;
  getActiveRun: (filePath: string) => ActiveRunState | undefined;
  getExternalRun?: (filePath: string) => ExternalActiveRun | undefined;
  getRemoteOwnerLabel?: (filePath: string) => string | null;
  getRemoteRunningOwner?: (filePath: string) => string | null;
  isMobile?: () => boolean;
  livePreviewField?: StateField<boolean>;
  subscribeActiveRuns?: (listener: () => void) => () => void;
  onTriggerSend: (filePath: string) => void;
  onCancelRun: (filePath: string) => void;
  onSwitchTarget: (filePath: string) => void;
  onManageRoomParticipants?: (filePath: string) => void;
}

/**
 * Binds button activation cleanly across Desktop mouse (mousedown without stealing
 * CodeMirror focus, deduplicated against trailing click) and Mobile touch (click).
 */
function bindButtonTap(btn: HTMLButtonElement, fn: () => void): void {
  let handled = false;
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    handled = true;
    fn();
    window.setTimeout(() => {
      handled = false;
    }, 400);
  });
  btn.addEventListener("click", (e) => {
    if (handled) return;
    e.preventDefault();
    fn();
  });
}

class DraftActionBarWidget extends WidgetType {
  private readonly isRunning: boolean;
  private readonly isExternalRunning: boolean;
  private readonly runReceiptKey: string;
  private readonly remoteOwnerLabel: string | null;
  private readonly remoteRunningOwner: string | null;
  private readonly isMobile: boolean;

  constructor(
    private filePath: string,
    private isRoom: boolean,
    run: ActiveRunState | undefined,
    extRun: ExternalActiveRun | undefined,
    remoteOwnerLabel: string | null,
    remoteRunningOwner: string | null,
    isMobile: boolean,
    private callbacks: ThreadWidgetCallbacks
  ) {
    super();
    this.isRunning = Boolean(run);
    this.isExternalRunning = !run && Boolean(extRun);
    this.runReceiptKey = run?.receiptKey ?? (extRun ? `ext:${extRun.threadId}` : "");
    this.remoteOwnerLabel = remoteOwnerLabel;
    this.remoteRunningOwner = remoteRunningOwner;
    this.isMobile = isMobile;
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
      this.isMobile === other.isMobile
    );
  }

  toDOM(): HTMLElement {
    // Outer host wrapper absorbs CodeMirror 6's `display: block` rule on block widgets,
    // keeping our inner `.ap-inline-bar` flex layout 100% intact across all Obsidian themes.
    const host = document.createElement("div");
    host.className = "ap-inline-bar-host";

    const wrap = document.createElement("div");
    host.appendChild(wrap);

    if (this.isRunning) {
      wrap.className = "ap-inline-bar ap-inline-bar-running";

      // Row 1: live spinner + truncated status text + elapsed timer + steer mode pill
      const statusRow = document.createElement("div");
      statusRow.className = "ap-bar-status-row";

      const spinner = document.createElement("span");
      spinner.className = "ap-bar-spinner";
      statusRow.appendChild(spinner);

      const status = document.createElement("span");
      status.className = "ap-inline-status";
      statusRow.appendChild(status);

      const metaGroup = document.createElement("div");
      metaGroup.className = "ap-bar-meta";

      const elapsed = document.createElement("span");
      elapsed.className = "ap-bar-elapsed";
      metaGroup.appendChild(elapsed);

      const modePill = document.createElement("span");
      modePill.className = "ap-steer-mode-pill";
      metaGroup.appendChild(modePill);

      statusRow.appendChild(metaGroup);
      wrap.appendChild(statusRow);

      // Row 2: calm hint on left + right-aligned action buttons (never wraps awkwardly)
      const actionRow = document.createElement("div");
      actionRow.className = "ap-bar-action-row";

      const hint = document.createElement("span");
      hint.className = "ap-inline-hint";
      hint.textContent = t("bar.hintRunning");
      actionRow.appendChild(hint);

      const btnGroup = document.createElement("div");
      btnGroup.className = "ap-bar-actions";

      const stopBtn = document.createElement("button");
      stopBtn.className = "ap-inline-btn ap-inline-btn-danger";
      stopBtn.textContent = t("bar.stop");
      stopBtn.type = "button";
      btnGroup.appendChild(stopBtn);

      const steerBtn = document.createElement("button");
      steerBtn.className = "ap-inline-btn ap-inline-btn-primary mod-cta";
      steerBtn.textContent = t("bar.steer");
      steerBtn.type = "button";
      bindButtonTap(steerBtn, () => this.callbacks.onTriggerSend(this.filePath));
      btnGroup.appendChild(steerBtn);

      actionRow.appendChild(btnGroup);
      wrap.appendChild(actionRow);

      const syncLiveState = () => {
        const cur = this.callbacks.getActiveRun(this.filePath);
        if (!cur) return;
        const elapsedSec = Math.max(
          1,
          Math.round((Date.now() - cur.startedAt) / 1000)
        );
        status.textContent = cur.statusText;
        status.setAttribute("title", cur.statusText);
        elapsed.textContent = formatElapsed(elapsedSec);

        if (cur.steerController) {
          modePill.style.display = "";
          const isNative = cur.steerController.mode === "native";
          modePill.textContent = isNative
            ? t("bar.steerNative")
            : t("bar.steerRedirect");
          modePill.setAttribute(
            "aria-label",
            isNative ? t("bar.steerNativeAria") : t("bar.steerRedirectAria")
          );
        } else {
          modePill.style.display = "none";
        }
      };

      syncLiveState();

      let unsubscribe: (() => void) | undefined;
      if (this.callbacks.subscribeActiveRuns) {
        unsubscribe = this.callbacks.subscribeActiveRuns(() => {
          if (!wrap.isConnected) {
            unsubscribe?.();
            return;
          }
          syncLiveState();
        });
      }

      const ticker = window.setInterval(() => {
        if (!wrap.isConnected) {
          window.clearInterval(ticker);
          unsubscribe?.();
          return;
        }
        syncLiveState();
      }, 1000);

      bindButtonTap(stopBtn, () => {
        window.clearInterval(ticker);
        unsubscribe?.();
        this.callbacks.onCancelRun(this.filePath);
      });

      return host;
    }

    if (this.isExternalRunning) {
      wrap.className = "ap-inline-bar ap-inline-bar-external";

      const left = document.createElement("div");
      left.className = "ap-bar-status-row";

      const spinner = document.createElement("span");
      spinner.className = "ap-bar-spinner";
      left.appendChild(spinner);

      const status = document.createElement("span");
      status.className = "ap-inline-status";
      left.appendChild(status);

      const renderExtStatus = () => {
        const cur = this.callbacks.getExternalRun?.(this.filePath);
        if (!cur) return;
        status.textContent = t("bar.externalSuffix", { text: cur.statusText });
      };
      renderExtStatus();
      wrap.appendChild(left);

      let unsubscribe: (() => void) | undefined;
      if (this.callbacks.subscribeActiveRuns) {
        unsubscribe = this.callbacks.subscribeActiveRuns(() => {
          if (!wrap.isConnected) {
            unsubscribe?.();
            return;
          }
          renderExtStatus();
        });
      }

      const sendBtn = document.createElement("button");
      sendBtn.className = "ap-inline-btn";
      sendBtn.textContent = t("bar.forceSend");
      sendBtn.type = "button";
      bindButtonTap(sendBtn, () => this.callbacks.onTriggerSend(this.filePath));
      wrap.appendChild(sendBtn);

      return host;
    }

    // Remote host is currently executing this thread (observed via synced frontmatter `status: running`)
    if (this.remoteRunningOwner) {
      wrap.className = "ap-inline-bar ap-inline-bar-running ap-inline-bar-remote-running";

      const statusRow = document.createElement("div");
      statusRow.className = "ap-bar-status-row";

      const spinner = document.createElement("span");
      spinner.className = "ap-bar-spinner";
      statusRow.appendChild(spinner);

      const status = document.createElement("span");
      status.className = "ap-inline-status";
      status.textContent = t("bar.hintRemoteRunning", {
        host: this.remoteRunningOwner,
      });
      statusRow.appendChild(status);
      wrap.appendChild(statusRow);

      const actionRow = document.createElement("div");
      actionRow.className = "ap-bar-action-row";

      const btnGroup = document.createElement("div");
      btnGroup.className = "ap-bar-actions";

      const steerBtn = document.createElement("button");
      steerBtn.className = "ap-inline-btn ap-inline-btn-primary mod-cta";
      steerBtn.textContent = this.isMobile
        ? t("bar.steerRemoteMobile", { host: this.remoteRunningOwner })
        : t("bar.steerRemote", { host: this.remoteRunningOwner });
      steerBtn.type = "button";
      bindButtonTap(steerBtn, () => this.callbacks.onTriggerSend(this.filePath));
      btnGroup.appendChild(steerBtn);

      const switchBtn = document.createElement("button");
      switchBtn.className = "ap-inline-btn";
      switchBtn.textContent = this.isRoom ? t("bar.onlyOne") : t("bar.switchAgent");
      switchBtn.type = "button";
      bindButtonTap(switchBtn, () => this.callbacks.onSwitchTarget(this.filePath));
      btnGroup.appendChild(switchBtn);

      actionRow.appendChild(btnGroup);
      wrap.appendChild(actionRow);

      return host;
    }

    // Idle state: airy, single-row bar with crisp primary CTA + secondary switcher
    wrap.className = "ap-inline-bar ap-inline-bar-idle";

    const btnGroup = document.createElement("div");
    btnGroup.className = "ap-bar-actions";

    const sendBtn = document.createElement("button");
    sendBtn.className = "ap-inline-btn ap-inline-btn-primary mod-cta";
    sendBtn.textContent = this.remoteOwnerLabel
      ? this.isMobile
        ? t("bar.sendRemoteMobile", { host: this.remoteOwnerLabel })
        : t("bar.sendRemote", { host: this.remoteOwnerLabel })
      : this.isMobile
        ? t("bar.sendMobile")
        : t("bar.send");
    sendBtn.type = "button";
    bindButtonTap(sendBtn, () => this.callbacks.onTriggerSend(this.filePath));
    btnGroup.appendChild(sendBtn);

    if (this.isRoom && this.callbacks.onManageRoomParticipants) {
      const membersBtn = document.createElement("button");
      membersBtn.className = "ap-inline-btn";
      membersBtn.textContent = t("bar.manageMembers");
      membersBtn.type = "button";
      bindButtonTap(membersBtn, () =>
        this.callbacks.onManageRoomParticipants?.(this.filePath)
      );
      btnGroup.appendChild(membersBtn);
    }

    const switchBtn = document.createElement("button");
    switchBtn.className = "ap-inline-btn";
    switchBtn.textContent = this.isRoom ? t("bar.onlyOne") : t("bar.switchAgent");
    switchBtn.type = "button";
    bindButtonTap(switchBtn, () => this.callbacks.onSwitchTarget(this.filePath));
    btnGroup.appendChild(switchBtn);

    wrap.appendChild(btnGroup);

    const hint = document.createElement("span");
    hint.className = "ap-inline-hint";
    hint.textContent = this.remoteOwnerLabel
      ? this.isMobile
        ? t("bar.hintRemoteMobile", { host: this.remoteOwnerLabel })
        : t("bar.hintRemote", { host: this.remoteOwnerLabel })
      : t("bar.hintIdle");
    wrap.appendChild(hint);

    return host;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function formatElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function buildDecorationsFromState(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks
): DecorationSet {
  const filePath = callbacks.getActiveFilePath();
  if (!filePath) return Decoration.none;

  const doc = state.doc;
  const headText = doc.sliceString(0, Math.min(600, doc.length));
  const isThread = headText.includes("type: agent-thread");
  const isRoom = headText.includes("type: agent-room");
  if (!isThread && !isRoom) {
    return Decoration.none;
  }

  const run = callbacks.getActiveRun(filePath);
  const extRun = run ? undefined : callbacks.getExternalRun?.(filePath);
  const remoteOwnerLabel =
    !run && !extRun ? callbacks.getRemoteOwnerLabel?.(filePath) ?? null : null;
  const remoteRunningOwner =
    !run && !extRun ? callbacks.getRemoteRunningOwner?.(filePath) ?? null : null;
  const isMobile = Boolean(callbacks.isMobile?.());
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

  if (targetLineNum === -1 && (run || extRun)) {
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
          callbacks
        ),
        block: true,
        side: 1,
      })
    );
  }

  return builder.finish();
}

export type ScrollGuardAction = "noop" | "pin-bottom" | "restore-scroll";

/**
 * Pure decision helper for keeping viewport scroll stable when an Agent Thread / Room
 * receives an external, programmatic, or iCloud-synced document update (on Desktop or Mobile).
 */
export function classifyExternalUpdateScrollAction(opts: {
  isAgentDoc: boolean;
  docChanged: boolean;
  isUserEdit: boolean;
  wasNearBottom: boolean;
  wasCursorNearBottom: boolean;
  prevScrollTop: number;
}): ScrollGuardAction {
  if (!opts.isAgentDoc || !opts.docChanged || opts.isUserEdit) {
    return "noop";
  }
  if (opts.wasNearBottom || opts.wasCursorNearBottom) {
    return "pin-bottom";
  }
  if (opts.prevScrollTop > 120) {
    return "restore-scroll";
  }
  return "noop";
}

function isAgentDocState(state: EditorState): boolean {
  const headText = state.doc.sliceString(0, Math.min(600, state.doc.length));
  return (
    headText.includes("type: agent-thread") ||
    headText.includes("type: agent-room")
  );
}

function computeIsNearBottom(view: EditorView): boolean {
  const scroller = view.scrollDOM;
  if (!scroller) return false;
  const scrollerRect = scroller.getBoundingClientRect();
  if (scrollerRect.height <= 0) return false;

  // 1. If the bottom `.ap-inline-bar` is rendered and inside/near the visible viewport, we are at the bottom.
  const bar =
    scroller.querySelector<HTMLElement>(".ap-inline-bar-host") ??
    scroller.querySelector<HTMLElement>(".ap-inline-bar");
  if (bar) {
    const barRect = bar.getBoundingClientRect();
    if (
      barRect.height > 0 &&
      barRect.top <= scrollerRect.bottom + 240 &&
      barRect.bottom >= scrollerRect.top - 120
    ) {
      return true;
    }
  }

  // 2. Fallback: scrollTop is within ~1 viewport (Obsidian adds up to ~50vh bottom overscroll padding) of scrollHeight.
  const remaining = scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
  const threshold = Math.max(360, scrollerRect.height * 0.85);
  return scroller.scrollTop > 0 && remaining <= threshold;
}

function createExternalUpdateScrollGuard() {
  return ViewPlugin.fromClass(
    class {
      private lastScrollTop = 0;
      private wasNearBottom = false;
      private lastNearBottomAt = 0;
      private lastUserScrollAt = 0;
      private restoring = false;
      private timers: number[] = [];
      private userInterrupted = false;
      private onScrollBound: () => void;
      private onUserTouchOrWheelBound: () => void;

      constructor(private view: EditorView) {
        this.onScrollBound = () => {
          if (this.restoring) return;
          this.captureScrollSnapshot();
        };
        this.onUserTouchOrWheelBound = () => {
          this.lastUserScrollAt = Date.now();
          if (this.timers.length > 0) {
            this.userInterrupted = true;
            this.clearTimers();
          }
        };
        this.view.scrollDOM?.addEventListener("scroll", this.onScrollBound, {
          passive: true,
        });
        this.view.scrollDOM?.addEventListener(
          "wheel",
          this.onUserTouchOrWheelBound,
          { passive: true }
        );
        this.view.scrollDOM?.addEventListener(
          "touchstart",
          this.onUserTouchOrWheelBound,
          { passive: true }
        );
        this.captureScrollSnapshot();
      }

      update(update: ViewUpdate): void {
        const isAgentDoc = isAgentDocState(update.state);
        if (!isAgentDoc) return;

        if (!update.docChanged) {
          if (!this.restoring) {
            this.captureScrollSnapshot();
          }
          return;
        }

        const isUserEdit = update.transactions.some(
          (tr) =>
            tr.isUserEvent("input") ||
            tr.isUserEvent("delete") ||
            tr.isUserEvent("undo") ||
            tr.isUserEvent("redo") ||
            tr.isUserEvent("move")
        );

        const prevDoc = update.startState.doc;
        const prevCursorLine = prevDoc.lineAt(
          update.startState.selection.main.head
        ).number;
        const wasCursorNearBottom =
          prevDoc.lines <= 30 || prevCursorLine >= prevDoc.lines - 25;

        const now = Date.now();
        const snappedToTopWithoutUserInput =
          (this.view.scrollDOM?.scrollTop ?? 0) < 20 &&
          now - this.lastUserScrollAt > 800 &&
          now - this.lastNearBottomAt < 2000;

        const action = classifyExternalUpdateScrollAction({
          isAgentDoc,
          docChanged: update.docChanged,
          isUserEdit,
          wasNearBottom: this.wasNearBottom || snappedToTopWithoutUserInput,
          wasCursorNearBottom,
          prevScrollTop: this.lastScrollTop,
        });

        if (action === "pin-bottom") {
          this.schedulePinToBottom();
        } else if (action === "restore-scroll") {
          this.scheduleRestoreScroll(this.lastScrollTop);
        }
      }

      destroy(): void {
        this.clearTimers();
        this.view.scrollDOM?.removeEventListener("scroll", this.onScrollBound);
        this.view.scrollDOM?.removeEventListener(
          "wheel",
          this.onUserTouchOrWheelBound
        );
        this.view.scrollDOM?.removeEventListener(
          "touchstart",
          this.onUserTouchOrWheelBound
        );
      }

      private captureScrollSnapshot(): void {
        const scroller = this.view.scrollDOM;
        if (!scroller) return;
        const nearBottom = computeIsNearBottom(this.view);
        if (nearBottom) {
          this.lastNearBottomAt = Date.now();
        }
        // If scrollTop suddenly snapped to 0 without user wheel/touch input, preserve
        // previous scrollTop/wasNearBottom briefly so an immediately following docChanged
        // transaction can still recognize where the user was.
        const now = Date.now();
        if (
          scroller.scrollTop < 20 &&
          this.lastScrollTop > 120 &&
          now - this.lastUserScrollAt > 800
        ) {
          return;
        }
        this.lastScrollTop = scroller.scrollTop;
        this.wasNearBottom = nearBottom;
      }

      private clearTimers(): void {
        for (const id of this.timers) {
          window.clearTimeout(id);
        }
        this.timers.length = 0;
        this.restoring = false;
      }

      private schedulePinToBottom(): void {
        this.clearTimers();
        this.userInterrupted = false;
        this.restoring = true;

        const pinOnce = (dispatchScrollIntoView: boolean) => {
          if (this.userInterrupted) return;
          const scroller = this.view.scrollDOM;
          if (!scroller || !scroller.isConnected) return;

          const doc = this.view.state.doc;
          let targetPos = doc.length;
          for (let ln = doc.lines; ln >= Math.max(1, doc.lines - 80); ln--) {
            const line = doc.line(ln);
            if (UNCHECKED_DRAFT_GATE_RE.test(line.text)) {
              targetPos = line.to;
              break;
            }
          }

          if (
            dispatchScrollIntoView ||
            !scroller.querySelector(".ap-inline-bar")
          ) {
            try {
              this.view.dispatch({
                effects: EditorView.scrollIntoView(targetPos, {
                  y: "end",
                  yMargin: 48,
                }),
              });
            } catch {
              // ignore if view is mid-update
            }
          }

          window.requestAnimationFrame(() => {
            if (this.userInterrupted || !scroller.isConnected) return;
            const bar =
              scroller.querySelector<HTMLElement>(".ap-inline-bar-host") ??
              scroller.querySelector<HTMLElement>(".ap-inline-bar");
            const barRect = bar?.getBoundingClientRect();
            const scrollerRect = scroller.getBoundingClientRect();
            if (barRect && barRect.height > 0 && scrollerRect.height > 0) {
              const delta = barRect.bottom - (scrollerRect.bottom - 28);
              if (Math.abs(delta) > 2) {
                scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
              }
            }
            this.lastScrollTop = scroller.scrollTop;
            this.wasNearBottom = true;
          });
        };

        // Run across multiple settle ticks because Obsidian Mobile & Desktop
        // may finish re-measuring folded callouts/tables 100-450ms after iCloud sync.
        this.timers.push(window.setTimeout(() => pinOnce(true), 20));
        this.timers.push(window.setTimeout(() => pinOnce(true), 120));
        this.timers.push(window.setTimeout(() => pinOnce(false), 300));
        this.timers.push(
          window.setTimeout(() => {
            pinOnce(false);
            this.restoring = false;
          }, 560)
        );
      }

      private scheduleRestoreScroll(targetTop: number): void {
        this.clearTimers();
        this.userInterrupted = false;
        this.restoring = true;

        const restoreOnce = () => {
          if (this.userInterrupted) return;
          const scroller = this.view.scrollDOM;
          if (!scroller || !scroller.isConnected) return;
          // Only intervene if Obsidian snapped scrollTop back near line 1
          if (scroller.scrollTop < 40 && targetTop > 120) {
            scroller.scrollTop = targetTop;
            this.lastScrollTop = scroller.scrollTop;
          }
        };

        this.timers.push(window.setTimeout(restoreOnce, 30));
        this.timers.push(window.setTimeout(restoreOnce, 140));
        this.timers.push(
          window.setTimeout(() => {
            restoreOnce();
            this.restoring = false;
          }, 320)
        );
      }
    }
  );
}

const STANDALONE_PROTOCOL_META_LINE_RE = /^\s*%%\s*ap:[^%\n]+%%\s*$/;
const INLINE_PROTOCOL_STAMP_RE = /[ \t]*%%\s*ap:(?:done|sent|running|error)=[^%\n]+%%/g;

export interface HiddenMetaRange {
  from: number;
  to: number;
  kind: "line" | "inline";
}

/**
 * Pure helper locating Agent Post's machine-only `%% ap:... %%` metadata lines
 * and inline receipt stamps so Live Preview can hide them cleanly without modifying
 * the underlying Markdown file (and without hiding user `%% @handle ... %%` comments).
 */
export function findHiddenProtocolMetaRanges(docText: string): HiddenMetaRange[] {
  const ranges: HiddenMetaRange[] = [];
  let offset = 0;
  const lines = docText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineFrom = offset;
    const lineTo = offset + line.length;
    const hasTrailingNewline = i < lines.length - 1;

    if (STANDALONE_PROTOCOL_META_LINE_RE.test(line)) {
      if (hasTrailingNewline) {
        ranges.push({ from: lineFrom, to: lineTo + 1, kind: "line" });
      } else if (lineFrom > 0) {
        ranges.push({ from: lineFrom - 1, to: lineTo, kind: "line" });
      } else if (lineTo > lineFrom) {
        ranges.push({ from: lineFrom, to: lineTo, kind: "line" });
      }
    } else if (line.includes("%%") && line.includes("ap:")) {
      INLINE_PROTOCOL_STAMP_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_PROTOCOL_STAMP_RE.exec(line)) !== null) {
        ranges.push({
          from: lineFrom + m.index,
          to: lineFrom + m.index + m[0].length,
          kind: "inline",
        });
      }
    }

    offset = lineTo + (hasTrailingNewline ? 1 : 0);
  }
  return ranges;
}

function buildHiddenProtocolMetaDecorations(
  state: EditorState,
  livePreviewField?: StateField<boolean>
): DecorationSet {
  // Only hide in Live Preview; keep raw Markdown 100% visible in Source Mode.
  const isLivePreview =
    livePreviewField !== undefined
      ? state.field(livePreviewField, false) === true
      : false;
  if (!isLivePreview) return Decoration.none;

  const doc = state.doc;
  const sel = state.selection.main;
  const builder = new RangeSetBuilder<Decoration>();

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const text = line.text;
    if (!text.includes("%%") || !text.includes("ap:")) continue;

    if (STANDALONE_PROTOCOL_META_LINE_RE.test(text)) {
      const from = line.from;
      const to = ln < doc.lines ? line.to + 1 : line.to;
      if (to > from) {
        builder.add(from, to, Decoration.replace({}));
      }
      continue;
    }

    INLINE_PROTOCOL_STAMP_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_PROTOCOL_STAMP_RE.exec(text)) !== null) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      // Reveal inline stamp if cursor is explicitly inside it
      if (sel.from <= to && sel.to >= from) continue;
      if (to > from) {
        builder.add(from, to, Decoration.replace({}));
      }
    }
  }

  return builder.finish();
}

function createHiddenProtocolMetaField(livePreviewField?: StateField<boolean>) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildHiddenProtocolMetaDecorations(state, livePreviewField);
    },
    update(decorations, tr) {
      if (
        tr.docChanged ||
        tr.selection ||
        (livePreviewField !== undefined &&
          tr.startState.field(livePreviewField, false) !==
            tr.state.field(livePreviewField, false))
      ) {
        return buildHiddenProtocolMetaDecorations(tr.state, livePreviewField);
      }
      return decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

/**
 * CodeMirror 6 StateField (required by CM6 for block decorations) rendering
 * a minimal action bar below the bottom checkbox gate of agent-thread / agent-room docs
 * (unified native Markdown `## @me` draft zone for both normal send and mid-turn Steering),
 * plus a Live Preview decorator hiding machine-only `%% ap:... %%` metadata lines,
 * plus a universal external/sync scroll guard that prevents Obsidian Desktop & Mobile from
 * snapping scrollTop back to line 1 when replies or iCloud syncs update the active Thread.
 */
export function createThreadActionBarExtension(
  callbacks: ThreadWidgetCallbacks
) {
  const widgetField = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorationsFromState(state, callbacks);
    },
    update(decorations, tr) {
      const wantsRefresh = tr.effects.some((e) =>
        e.is(refreshThreadWidgetEffect)
      );
      if (tr.docChanged || wantsRefresh) {
        return buildDecorationsFromState(tr.state, callbacks);
      }
      return decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const sendKeymap = Prec.highest(
    keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => {
          const headText = view.state.doc.sliceString(
            0,
            Math.min(600, view.state.doc.length)
          );
          if (
            !headText.includes("type: agent-thread") &&
            !headText.includes("type: agent-room")
          ) {
            return false;
          }
          const filePath = callbacks.getActiveFilePath();
          if (!filePath) return false;
          callbacks.onTriggerSend(filePath);
          return true;
        },
      },
    ])
  );

  return [
    widgetField,
    createHiddenProtocolMetaField(callbacks.livePreviewField),
    sendKeymap,
    createExternalUpdateScrollGuard(),
  ];
}

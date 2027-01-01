import {
  Decoration,
  DecorationSet,
  EditorView,
  keymap,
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

/**
 * CodeMirror 6 StateField (required by CM6 for block decorations) rendering
 * a minimal action bar below the bottom checkbox gate of agent-thread / agent-room docs
 * (unified native Markdown `## @me` draft zone for both normal send and mid-turn Steering).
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

  return [widgetField, sendKeymap];
}

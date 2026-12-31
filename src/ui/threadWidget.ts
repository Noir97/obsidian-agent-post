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
import { UNCHECKED_DRAFT_GATE_RE } from "../protocol/markdown";

export const refreshThreadWidgetEffect = StateEffect.define<void>();

export interface ThreadWidgetCallbacks {
  getActiveFilePath: () => string | null;
  getActiveRun: (filePath: string) => ActiveRunState | undefined;
  getExternalRun?: (filePath: string) => ExternalActiveRun | undefined;
  subscribeActiveRuns?: (listener: () => void) => () => void;
  onTriggerSend: (filePath: string) => void;
  onCancelRun: (filePath: string) => void;
  onSwitchTarget: (filePath: string) => void;
}

class DraftActionBarWidget extends WidgetType {
  private readonly isRunning: boolean;
  private readonly isExternalRunning: boolean;
  private readonly runReceiptKey: string;

  constructor(
    private filePath: string,
    run: ActiveRunState | undefined,
    extRun: ExternalActiveRun | undefined,
    private callbacks: ThreadWidgetCallbacks
  ) {
    super();
    this.isRunning = Boolean(run);
    this.isExternalRunning = !run && Boolean(extRun);
    this.runReceiptKey = run?.receiptKey ?? (extRun ? `ext:${extRun.threadId}` : "");
  }

  /**
   * Compare ONLY structural run identity so live progress ticks / statusText updates
   * update the status text in-place without flashing the CM6 block widget.
   */
  eq(other: DraftActionBarWidget): boolean {
    return (
      this.filePath === other.filePath &&
      this.isRunning === other.isRunning &&
      this.isExternalRunning === other.isExternalRunning &&
      this.runReceiptKey === other.runReceiptKey
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ap-inline-bar";

    if (this.isRunning) {
      const steerBtn = document.createElement("button");
      steerBtn.className = "ap-inline-btn ap-inline-btn-primary";
      steerBtn.textContent = "中途纠偏 (⌘↵)";
      steerBtn.type = "button";
      steerBtn.onmousedown = (e) => {
        e.preventDefault();
        this.callbacks.onTriggerSend(this.filePath);
      };
      wrap.appendChild(steerBtn);

      const status = document.createElement("span");
      status.className = "ap-inline-status";
      wrap.appendChild(status);

      const modePill = document.createElement("span");
      modePill.className = "ap-steer-mode-pill";
      wrap.appendChild(modePill);

      const stopBtn = document.createElement("button");
      stopBtn.className = "ap-inline-btn ap-inline-btn-danger ap-stop-btn";
      stopBtn.textContent = "停止";
      stopBtn.type = "button";
      wrap.appendChild(stopBtn);

      const syncLiveState = () => {
        const cur = this.callbacks.getActiveRun(this.filePath);
        if (!cur) return;
        const elapsedSec = Math.max(
          1,
          Math.round((Date.now() - cur.startedAt) / 1000)
        );
        status.textContent = `⏳ ${cur.statusText} (${elapsedSec}s)`;

        if (cur.steerController) {
          modePill.style.display = "";
          const isNative = cur.steerController.mode === "native";
          modePill.textContent = isNative ? "原生 Steer" : "转向 Steer";
          modePill.setAttribute(
            "aria-label",
            isNative
              ? "在上方 ## @me 写纠偏内容（支持贴图/双链），按 ⌘+Enter 或勾选复选框直接原生注入，不中断当前任务"
              : "在上方 ## @me 写纠偏内容（支持贴图/双链），按 ⌘+Enter 或勾选复选框中止当前步骤并在同会话转向"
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

      // Live 1s ticker so long multi-step runs never look frozen
      const ticker = window.setInterval(() => {
        if (!wrap.isConnected) {
          window.clearInterval(ticker);
          unsubscribe?.();
          return;
        }
        syncLiveState();
      }, 1000);

      stopBtn.onmousedown = (e) => {
        e.preventDefault();
        window.clearInterval(ticker);
        unsubscribe?.();
        this.callbacks.onCancelRun(this.filePath);
      };

      return wrap;
    }

    if (this.isExternalRunning) {
      const status = document.createElement("span");
      status.className = "ap-inline-status";
      const renderExtStatus = () => {
        const cur = this.callbacks.getExternalRun?.(this.filePath);
        if (!cur) return;
        status.textContent = `⏳ ${cur.statusText} · 完成后自动同步`;
      };
      renderExtStatus();
      wrap.appendChild(status);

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
      sendBtn.textContent = "仍要发送 (⌘↵)";
      sendBtn.type = "button";
      sendBtn.onmousedown = (e) => {
        e.preventDefault();
        this.callbacks.onTriggerSend(this.filePath);
      };
      wrap.appendChild(sendBtn);

      return wrap;
    }

    const sendBtn = document.createElement("button");
    sendBtn.className = "ap-inline-btn ap-inline-btn-primary";
    sendBtn.textContent = "确认发送 (⌘↵)";
    sendBtn.type = "button";
    sendBtn.onmousedown = (e) => {
      e.preventDefault();
      this.callbacks.onTriggerSend(this.filePath);
    };
    wrap.appendChild(sendBtn);

    const switchBtn = document.createElement("button");
    switchBtn.className = "ap-inline-btn";
    switchBtn.textContent = "切换 @Agent";
    switchBtn.type = "button";
    switchBtn.onmousedown = (e) => {
      e.preventDefault();
      this.callbacks.onSwitchTarget(this.filePath);
    };
    wrap.appendChild(switchBtn);

    const hint = document.createElement("span");
    hint.className = "ap-inline-hint";
    hint.textContent = "勾选上方复选框或按 ⌘+Enter 派发 · 写草稿期间绝不误触发";
    wrap.appendChild(hint);

    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorationsFromState(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks
): DecorationSet {
  const filePath = callbacks.getActiveFilePath();
  if (!filePath) return Decoration.none;

  const doc = state.doc;
  const headText = doc.sliceString(0, Math.min(600, doc.length));
  if (
    !headText.includes("type: agent-thread") &&
    !headText.includes("type: agent-room")
  ) {
    return Decoration.none;
  }

  const run = callbacks.getActiveRun(filePath);
  const extRun = run ? undefined : callbacks.getExternalRun?.(filePath);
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
        widget: new DraftActionBarWidget(filePath, run, extRun, callbacks),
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

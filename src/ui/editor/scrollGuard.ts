import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { UNCHECKED_DRAFT_GATE_RE } from "../../protocol/markdown";
import { isAgentDocState } from "./types";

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

function computeIsNearBottom(view: EditorView): boolean {
  const scroller = view.scrollDOM;
  if (!scroller) return false;
  const scrollerRect = scroller.getBoundingClientRect();
  if (scrollerRect.height <= 0) return false;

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

  const remaining =
    scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
  const threshold = Math.max(360, scrollerRect.height * 0.85);
  return scroller.scrollTop > 0 && remaining <= threshold;
}

export function createExternalUpdateScrollGuard() {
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

        let isUserEdit = update.transactions.some(
          (tr) =>
            tr.isUserEvent("input") ||
            tr.isUserEvent("delete") ||
            tr.isUserEvent("undo") ||
            tr.isUserEvent("redo") ||
            tr.isUserEvent("move")
        );

        // Fallback for Obsidian smart-Enter / list continuation / CJK IME transactions that
        // omit CM6's `userEvent: "input"` annotation while the editor is actively focused.
        if (!isUserEdit && this.view.hasFocus) {
          let totalInserted = 0;
          let totalDeleted = 0;
          let looksProgrammatic = false;
          update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            totalDeleted += toA - fromA;
            const ins = inserted.toString();
            totalInserted += ins.length;
            if (
              ins.includes("%% ap:") ||
              ins.includes("### T") ||
              fromA < 40
            ) {
              looksProgrammatic = true;
            }
          });
          if (
            !looksProgrammatic &&
            totalInserted <= 32 &&
            totalDeleted <= 32
          ) {
            isUserEdit = true;
          }
        }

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

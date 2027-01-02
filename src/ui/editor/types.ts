import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { ActiveRunState } from "../../engine/relay";
import { ExternalActiveRun } from "../../engine/sync";
import {
  PendingActionDecision,
  PendingActionRecord,
} from "../../protocol/pendingAction";

/** Refreshes ONLY the bottom Action Bar widget (run start/end/remote-owner changes). */
export const refreshThreadWidgetEffect = StateEffect.define<void>();
/** Refreshes older-turn history folding (e.g. when `autoCollapseKeepTurns` setting changes). */
export const refreshTurnFoldEffect = StateEffect.define<void>();

export interface EditorInfoLike {
  file?: { path?: string } | null;
}

export interface ThreadWidgetCallbacks {
  getActiveFilePath: () => string | null;
  /** Obsidian's `editorInfoField` so split-pane editors strictly bind to their OWN file, never global activeFile. */
  editorInfoField?: StateField<EditorInfoLike>;
  getActiveRun: (filePath: string) => ActiveRunState | undefined;
  getExternalRun?: (filePath: string) => ExternalActiveRun | undefined;
  getRemoteOwnerLabel?: (filePath: string) => string | null;
  getRemoteRunningOwner?: (filePath: string) => string | null;
  getAutoCollapseKeepTurns?: () => number;
  isMobile?: () => boolean;
  livePreviewField?: StateField<boolean>;
  subscribeActiveRuns?: (listener: () => void) => () => void;
  onTriggerSend: (filePath: string) => void;
  onCancelRun: (filePath: string) => void;
  onSwitchTarget: (filePath: string) => void;
  onManageRoomParticipants?: (filePath: string) => void;
  onResolvePendingAction?: (
    filePath: string,
    actionId: string,
    decision: PendingActionDecision
  ) => void;
  onInspectPendingAction?: (
    filePath: string,
    action: PendingActionRecord
  ) => void;
}

/**
 * Resolves the file path belonging to THIS specific CM6 EditorState.
 * Prefers Obsidian's per-editor `editorInfoField` so split panes never cross-wire,
 * falling back to `callbacks.getActiveFilePath()` only when `editorInfoField` is unavailable.
 */
export function resolveEditorFilePath(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks
): string | null {
  if (callbacks.editorInfoField) {
    const info = state.field(callbacks.editorInfoField, false);
    if (info && "file" in info) {
      return info.file?.path ?? null;
    }
  }
  return callbacks.getActiveFilePath();
}

export function isAgentDocState(state: EditorState): boolean {
  const headText = state.doc.sliceString(0, Math.min(600, state.doc.length));
  return (
    headText.includes("type: agent-thread") ||
    headText.includes("type: agent-room")
  );
}

/**
 * Binds button activation cleanly across Desktop mouse (mousedown without stealing
 * CodeMirror focus, deduplicated against trailing click) and Mobile touch (click).
 */
export function bindButtonTap(btn: HTMLButtonElement, fn: () => void): void {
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

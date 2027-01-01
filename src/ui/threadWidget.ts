import { keymap } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { createActionBarField } from "./editor/actionBar";
import { createHiddenProtocolMetaField } from "./editor/protocolMeta";
import { createExternalUpdateScrollGuard } from "./editor/scrollGuard";
import { createTurnHistoryFoldField } from "./editor/turnCollapse";
import {
  isAgentDocState,
  resolveEditorFilePath,
  ThreadWidgetCallbacks,
} from "./editor/types";

export {
  refreshThreadWidgetEffect,
  refreshTurnFoldEffect,
  resolveEditorFilePath,
} from "./editor/types";
export type { EditorInfoLike, ThreadWidgetCallbacks } from "./editor/types";
export { classifyExternalUpdateScrollAction } from "./editor/scrollGuard";
export type { ScrollGuardAction } from "./editor/scrollGuard";
export { findHiddenProtocolMetaRanges } from "./editor/protocolMeta";
export type { HiddenMetaRange } from "./editor/protocolMeta";
export { computeTurnCollapsePlan } from "./editor/turnCollapse";
export type { TurnCollapsePlan } from "./editor/turnCollapse";

/**
 * Composes all Agent Post CodeMirror 6 extensions:
 * 1. Bottom Action Bar (per-editor file identity via `editorInfoField`)
 * 2. Older-turn history folding (recomputes ONLY on doc/fold changes, never on progress ticks)
 * 3. Live Preview hiding of machine-only `%% ap:... %%` protocol metadata
 * 4. High-priority `Mod-Enter` send keymap bound to THIS editor's own file
 * 5. External/iCloud-sync scroll guard preventing snap-to-top
 */
export function createThreadActionBarExtension(
  callbacks: ThreadWidgetCallbacks
) {
  const widgetField = createActionBarField(callbacks);
  const turnFoldField = createTurnHistoryFoldField(callbacks);

  const sendKeymap = Prec.highest(
    keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => {
          if (!isAgentDocState(view.state)) {
            return false;
          }
          const filePath = resolveEditorFilePath(view.state, callbacks);
          if (!filePath) return false;
          callbacks.onTriggerSend(filePath);
          return true;
        },
      },
    ])
  );

  return [
    widgetField,
    turnFoldField,
    createHiddenProtocolMetaField(callbacks.livePreviewField, turnFoldField),
    sendKeymap,
    createExternalUpdateScrollGuard(),
  ];
}

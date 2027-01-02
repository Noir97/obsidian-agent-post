import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { EditorState, RangeSetBuilder, StateField } from "@codemirror/state";
import type { TurnFoldFieldState } from "./turnCollapse";

const STANDALONE_PROTOCOL_META_LINE_RE = /^\s*%%\s*ap:[^%\n]+%%\s*$/;
const INLINE_PROTOCOL_STAMP_RE =
  /[ \t]*%%\s*ap:(?:done|sent|running|error)=[^%\n]+%%/g;

export interface HiddenMetaRange {
  from: number;
  to: number;
  kind: "line" | "inline";
}

/**
 * Pure helper locating Agent Post's machine-only `%% ap:... %%` metadata lines
 * and inline receipt stamps so Live Preview can hide them cleanly without modifying
 * the underlying Markdown file (and without hiding user `%% @handle ... %%` comments).
 *
 * Shared directly by BOTH production CM6 rendering and unit tests (SSOT).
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
      if (lineTo > lineFrom) {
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

function selectionTouchesMetaLine(state: EditorState): boolean {
  const { from, to } = state.selection.main;
  const startLn = state.doc.lineAt(from).number;
  const endLn = state.doc.lineAt(to).number;
  // Cap scan if user selected the whole document
  if (endLn - startLn > 40) return true;
  for (let ln = startLn; ln <= endLn; ln++) {
    const text = state.doc.line(ln).text;
    if (text.includes("%%") && text.includes("ap:")) return true;
  }
  return false;
}

function changesMayAffectMeta(
  startState: EditorState,
  endState: EditorState,
  changes: import("@codemirror/state").ChangeSet
): boolean {
  let affected = false;
  changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (affected) return;
    const insText = inserted.toString();
    if (insText.includes("%%") || insText.includes("ap:")) {
      affected = true;
      return;
    }
    const startLnA = startState.doc.lineAt(fromA).number;
    const endLnA = startState.doc.lineAt(toA).number;
    if (endLnA - startLnA > 20) {
      affected = true;
      return;
    }
    for (let ln = startLnA; ln <= endLnA; ln++) {
      const text = startState.doc.line(ln).text;
      if (text.includes("%%") && text.includes("ap:")) {
        affected = true;
        return;
      }
    }
    const startLnB = endState.doc.lineAt(fromB).number;
    const endLnB = endState.doc.lineAt(toB).number;
    if (endLnB - startLnB > 20) {
      affected = true;
      return;
    }
    for (let ln = startLnB; ln <= endLnB; ln++) {
      const text = endState.doc.line(ln).text;
      if (text.includes("%%") && text.includes("ap:")) {
        affected = true;
        return;
      }
    }
  });
  return affected;
}

function buildHiddenProtocolMetaDecorations(
  state: EditorState,
  livePreviewField?: StateField<boolean>,
  collapsedRanges?: Array<{ from: number; to: number }>
): DecorationSet {
  const isLivePreview =
    livePreviewField !== undefined
      ? state.field(livePreviewField, false) === true
      : false;
  if (!isLivePreview) return Decoration.none;

  const sel = state.selection.main;
  const builder = new RangeSetBuilder<Decoration>();
  const hiddenLineDeco = Decoration.line({ class: "ap-hidden-meta-line" });
  const doc = state.doc;

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    // Skip lines already covered by collapsed history or synced-turn block replace
    if (
      collapsedRanges &&
      collapsedRanges.some((r) => line.from >= r.from && line.to <= r.to)
    ) {
      continue;
    }
    const text = line.text;
    if (!text.includes("%%") || !text.includes("ap:")) continue;

    if (STANDALONE_PROTOCOL_META_LINE_RE.test(text)) {
      // Reveal standalone meta line only if cursor is explicitly on it
      if (sel.from <= line.to && sel.to >= line.from) continue;
      // Use Decoration.line (never cross-newline Decoration.replace) so CM6 / Live Preview
      // never merges adjacent lines or corrupts Markdown line rendering on Enter.
      builder.add(line.from, line.from, hiddenLineDeco);
    } else {
      INLINE_PROTOCOL_STAMP_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_PROTOCOL_STAMP_RE.exec(text)) !== null) {
        const from = line.from + m.index;
        const to = from + m[0].length;
        if (sel.from <= to && sel.to >= from) continue;
        if (to > from) {
          builder.add(from, to, Decoration.replace({}));
        }
      }
    }
  }

  return builder.finish();
}

function sameRanges(
  a: Array<{ from: number; to: number }> | undefined,
  b: Array<{ from: number; to: number }> | undefined
): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    if (a![i].from !== b![i].from || a![i].to !== b![i].to) return false;
  }
  return true;
}

export function createHiddenProtocolMetaField(
  livePreviewField?: StateField<boolean>,
  turnFoldField?: StateField<TurnFoldFieldState>
) {
  return StateField.define<DecorationSet>({
    create(state) {
      const collapsed = turnFoldField
        ? state.field(turnFoldField, false)?.collapsedRanges ?? []
        : [];
      return buildHiddenProtocolMetaDecorations(state, livePreviewField, collapsed);
    },
    update(decorations, tr) {
      const prevCollapsed = turnFoldField
        ? tr.startState.field(turnFoldField, false)?.collapsedRanges ?? []
        : [];
      const nextCollapsed = turnFoldField
        ? tr.state.field(turnFoldField, false)?.collapsedRanges ?? []
        : [];
      const foldChanged = !sameRanges(prevCollapsed, nextCollapsed);
      const lpChanged =
        livePreviewField !== undefined &&
        tr.startState.field(livePreviewField, false) !==
          tr.state.field(livePreviewField, false);

      if (foldChanged || lpChanged) {
        return buildHiddenProtocolMetaDecorations(
          tr.state,
          livePreviewField,
          nextCollapsed
        );
      }

      const selMayChange =
        Boolean(tr.selection) &&
        (selectionTouchesMetaLine(tr.startState) ||
          selectionTouchesMetaLine(tr.state));

      if (tr.docChanged) {
        if (
          selMayChange ||
          changesMayAffectMeta(tr.startState, tr.state, tr.changes)
        ) {
          return buildHiddenProtocolMetaDecorations(
            tr.state,
            livePreviewField,
            nextCollapsed
          );
        }
        return decorations.map(tr.changes);
      }

      if (selMayChange) {
        return buildHiddenProtocolMetaDecorations(
          tr.state,
          livePreviewField,
          nextCollapsed
        );
      }
      return decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

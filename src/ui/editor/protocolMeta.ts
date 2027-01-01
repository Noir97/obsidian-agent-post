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
  livePreviewField?: StateField<boolean>,
  collapsedRange?: { from: number; to: number } | null
): DecorationSet {
  const isLivePreview =
    livePreviewField !== undefined
      ? state.field(livePreviewField, false) === true
      : false;
  if (!isLivePreview) return Decoration.none;

  const sel = state.selection.main;
  const ranges = findHiddenProtocolMetaRanges(state.doc.toString());
  const builder = new RangeSetBuilder<Decoration>();

  for (const r of ranges) {
    // Skip ranges already covered by collapsed older-turns block replace to prevent overlapping decorations
    if (
      collapsedRange &&
      r.from >= collapsedRange.from &&
      r.to <= collapsedRange.to
    ) {
      continue;
    }
    // Reveal inline receipt stamp if cursor is explicitly inside it
    if (r.kind === "inline" && sel.from <= r.to && sel.to >= r.from) {
      continue;
    }
    if (r.to > r.from) {
      builder.add(r.from, r.to, Decoration.replace({}));
    }
  }

  return builder.finish();
}

export function createHiddenProtocolMetaField(
  livePreviewField?: StateField<boolean>,
  turnFoldField?: StateField<TurnFoldFieldState>
) {
  return StateField.define<DecorationSet>({
    create(state) {
      const collapsed = turnFoldField
        ? state.field(turnFoldField, false)?.collapsedRange ?? null
        : null;
      return buildHiddenProtocolMetaDecorations(state, livePreviewField, collapsed);
    },
    update(decorations, tr) {
      const prevCollapsed = turnFoldField
        ? tr.startState.field(turnFoldField, false)?.collapsedRange ?? null
        : null;
      const nextCollapsed = turnFoldField
        ? tr.state.field(turnFoldField, false)?.collapsedRange ?? null
        : null;
      const foldChanged =
        prevCollapsed?.from !== nextCollapsed?.from ||
        prevCollapsed?.to !== nextCollapsed?.to;
      const lpChanged =
        livePreviewField !== undefined &&
        tr.startState.field(livePreviewField, false) !==
          tr.state.field(livePreviewField, false);

      if (tr.docChanged || tr.selection || foldChanged || lpChanged) {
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

import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";
import {
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import { t } from "../../i18n";
import {
  bindButtonTap,
  refreshTurnFoldEffect,
  ThreadWidgetCallbacks,
} from "./types";

const TURN_HEADING_LINE_RE = /^###\s+(T\d{3,})\b/;
const expandMoreTurnsEffect = StateEffect.define<number>();
const toggleAllTurnsEffect = StateEffect.define<boolean>();

export interface TurnCollapsePlan {
  from: number;
  to: number;
  firstTurnStart: number;
  hiddenTurnCount: number;
  totalTurnCount: number;
  firstTurnCode: string;
  lastHiddenTurnCode: string;
}

interface TurnGroup {
  code: string;
  startLine: number;
  startOffset: number;
}

/**
 * Single-pass turn-group scanner ignoring fenced code blocks.
 * Consecutive headings sharing the same turn number (`T055 · @me` + `T055 · @Agent`)
 * count as a single turn group.
 */
function scanTurnGroups(docText: string): TurnGroup[] | null {
  const head = docText.slice(0, 600);
  if (
    !head.includes("type: agent-thread") &&
    !head.includes("type: agent-room")
  ) {
    return null;
  }

  const lines = docText.split("\n");
  const groups: TurnGroup[] = [];
  let offset = 0;
  let inFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) inFence = fenceMatch[1][0];
      else if (trimmed.startsWith(inFence.repeat(3))) inFence = null;
    } else if (!inFence) {
      const m = TURN_HEADING_LINE_RE.exec(line);
      if (m) {
        const code = m[1];
        const prev = groups[groups.length - 1];
        if (!prev || prev.code !== code) {
          groups.push({ code, startLine: i, startOffset: offset });
        }
      }
    }
    offset += line.length + 1;
  }
  return groups;
}

function planFromGroups(
  groups: TurnGroup[],
  keepTurns: number
): TurnCollapsePlan | null {
  if (!Number.isFinite(keepTurns) || keepTurns <= 0) return null;
  if (groups.length <= keepTurns) return null;

  const hiddenCount = groups.length - keepTurns;
  const firstHidden = groups[0];
  const lastHidden = groups[hiddenCount - 1];
  const firstVisible = groups[hiddenCount];
  const to = Math.max(firstHidden.startOffset, firstVisible.startOffset - 1);
  if (to <= firstHidden.startOffset) return null;

  return {
    from: firstHidden.startOffset,
    to,
    firstTurnStart: firstHidden.startOffset,
    hiddenTurnCount: hiddenCount,
    totalTurnCount: groups.length,
    firstTurnCode: firstHidden.code,
    lastHiddenTurnCode: lastHidden.code,
  };
}

/**
 * Pure helper computing which older turns in an Agent Thread / Room should be
 * collapsed in Live Preview while keeping the latest `keepTurns` turn groups open.
 */
export function computeTurnCollapsePlan(
  docText: string,
  keepTurns: number
): TurnCollapsePlan | null {
  if (!Number.isFinite(keepTurns) || keepTurns <= 0) return null;
  const groups = scanTurnGroups(docText);
  if (!groups) return null;
  return planFromGroups(groups, keepTurns);
}

class TurnHistoryFoldWidget extends WidgetType {
  constructor(
    private mode: "collapsed" | "expanded",
    private hiddenCount: number,
    private totalCount: number,
    private firstCode: string,
    private lastHiddenCode: string
  ) {
    super();
  }

  eq(other: TurnHistoryFoldWidget): boolean {
    return (
      this.mode === other.mode &&
      this.hiddenCount === other.hiddenCount &&
      this.totalCount === other.totalCount &&
      this.firstCode === other.firstCode &&
      this.lastHiddenCode === other.lastHiddenCode
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const host = createDiv({ cls: "ap-history-fold-host" });
    const bar = host.createDiv({
      cls:
        this.mode === "collapsed"
          ? "ap-history-fold-bar"
          : "ap-history-fold-bar ap-history-fold-bar-expanded",
    });

    const summary = bar.createSpan({ cls: "ap-history-fold-summary" });
    const actions = bar.createDiv({ cls: "ap-history-fold-actions" });

    if (this.mode === "collapsed") {
      summary.textContent = `▸ ${t("history.collapsedSummary", {
        n: this.hiddenCount,
        first: this.firstCode,
        last: this.lastHiddenCode,
      })}`;
      summary.addEventListener("click", (e) => {
        e.preventDefault();
        if (this.hiddenCount <= 10) {
          view.dispatch({ effects: toggleAllTurnsEffect.of(true) });
        } else {
          view.dispatch({ effects: expandMoreTurnsEffect.of(10) });
        }
      });

      if (this.hiddenCount > 10) {
        const moreBtn = actions.createEl("button", {
          cls: "ap-history-fold-btn",
          text: t("history.expandMore", { n: 10 }),
          attr: { type: "button" },
        });
        bindButtonTap(moreBtn, () => {
          view.dispatch({ effects: expandMoreTurnsEffect.of(10) });
        });
      }

      const allBtn = actions.createEl("button", {
        cls: "ap-history-fold-btn",
        text: t("history.expandAll"),
        attr: { type: "button" },
      });
      bindButtonTap(allBtn, () => {
        view.dispatch({ effects: toggleAllTurnsEffect.of(true) });
      });
    } else {
      summary.textContent = `▾ ${t("history.expandedSummary", {
        n: this.totalCount,
      })}`;
      const collapseBtn = actions.createEl("button", {
        cls: "ap-history-fold-btn",
        text: t("history.collapseOlder"),
        attr: { type: "button" },
      });
      bindButtonTap(collapseBtn, () => {
        view.dispatch({ effects: toggleAllTurnsEffect.of(false) });
      });
    }

    return host;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export interface TurnFoldFieldState {
  extraVisibleTurns: number;
  expandedAll: boolean;
  collapsedRange: { from: number; to: number } | null;
  decorations: DecorationSet;
}

function buildExpandedBarDecorations(basePlan: TurnCollapsePlan): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  builder.add(
    basePlan.firstTurnStart,
    basePlan.firstTurnStart,
    Decoration.widget({
      widget: new TurnHistoryFoldWidget(
        "expanded",
        0,
        basePlan.totalTurnCount,
        basePlan.firstTurnCode,
        basePlan.lastHiddenTurnCode
      ),
      block: true,
      side: -1,
    })
  );
  return builder.finish();
}

function computeTurnFoldFieldState(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks,
  extraVisibleTurns: number,
  expandedAll: boolean
): TurnFoldFieldState {
  const isLivePreview =
    callbacks.livePreviewField !== undefined
      ? state.field(callbacks.livePreviewField, false) === true
      : false;
  const baseKeep = callbacks.getAutoCollapseKeepTurns?.() ?? 6;
  if (!isLivePreview || baseKeep <= 0) {
    return {
      extraVisibleTurns,
      expandedAll,
      collapsedRange: null,
      decorations: Decoration.none,
    };
  }

  // Scan turn groups ONCE and derive both basePlan and effectivePlan from it
  const groups = scanTurnGroups(state.doc.toString());
  const basePlan = groups ? planFromGroups(groups, baseKeep) : null;
  if (!basePlan || !groups) {
    return {
      extraVisibleTurns: 0,
      expandedAll: false,
      collapsedRange: null,
      decorations: Decoration.none,
    };
  }

  if (expandedAll) {
    return {
      extraVisibleTurns,
      expandedAll: true,
      collapsedRange: null,
      decorations: buildExpandedBarDecorations(basePlan),
    };
  }

  const effectiveKeep = baseKeep + Math.max(0, extraVisibleTurns);
  const plan = planFromGroups(groups, effectiveKeep);
  if (!plan) {
    return {
      extraVisibleTurns,
      expandedAll: true,
      collapsedRange: null,
      decorations: buildExpandedBarDecorations(basePlan),
    };
  }

  // Auto-expand if user's cursor / Cmd+F / #Txxx wikilink lands inside the collapsed range
  const selHead = state.selection.main.head;
  if (selHead > plan.from && selHead < plan.to) {
    return {
      extraVisibleTurns,
      expandedAll: true,
      collapsedRange: null,
      decorations: buildExpandedBarDecorations(basePlan),
    };
  }

  const builder = new RangeSetBuilder<Decoration>();
  builder.add(
    plan.from,
    plan.to,
    Decoration.replace({
      widget: new TurnHistoryFoldWidget(
        "collapsed",
        plan.hiddenTurnCount,
        plan.totalTurnCount,
        plan.firstTurnCode,
        plan.lastHiddenTurnCode
      ),
      block: true,
    })
  );

  return {
    extraVisibleTurns,
    expandedAll: false,
    collapsedRange: { from: plan.from, to: plan.to },
    decorations: builder.finish(),
  };
}

export function createTurnHistoryFoldField(callbacks: ThreadWidgetCallbacks) {
  return StateField.define<TurnFoldFieldState>({
    create(state) {
      return computeTurnFoldFieldState(state, callbacks, 0, false);
    },
    update(prev, tr) {
      let extra = prev.extraVisibleTurns;
      let expandedAll = prev.expandedAll;
      let forced = false;

      for (const eff of tr.effects) {
        if (eff.is(expandMoreTurnsEffect)) {
          extra += eff.value;
          expandedAll = false;
          forced = true;
        } else if (eff.is(toggleAllTurnsEffect)) {
          expandedAll = eff.value;
          if (!expandedAll) extra = 0;
          forced = true;
        } else if (eff.is(refreshTurnFoldEffect)) {
          forced = true;
        }
      }

      const lpChanged =
        callbacks.livePreviewField !== undefined &&
        tr.startState.field(callbacks.livePreviewField, false) !==
          tr.state.field(callbacks.livePreviewField, false);

      const selJumpedInside =
        Boolean(tr.selection) &&
        prev.collapsedRange !== null &&
        tr.state.selection.main.head > prev.collapsedRange.from &&
        tr.state.selection.main.head < prev.collapsedRange.to;

      // Fast-path: normal typing / pressing Enter in the bottom draft zone strictly below
      // the collapsed history range does not change turn structure — map decorations in O(1)
      // instead of re-scanning the entire document string on every keystroke.
      if (
        !forced &&
        !lpChanged &&
        !selJumpedInside &&
        tr.docChanged &&
        prev.collapsedRange !== null
      ) {
        const collapsedTo = prev.collapsedRange.to;
        let onlyTrailingPlainEdit = true;
        tr.changes.iterChanges((fromA, _toA, _fromB, _toB, inserted) => {
          if (!onlyTrailingPlainEdit) return;
          if (fromA <= collapsedTo) {
            onlyTrailingPlainEdit = false;
            return;
          }
          const ins = inserted.toString();
          if (
            ins.includes("### T") ||
            ins.includes("```") ||
            ins.includes("~~~")
          ) {
            onlyTrailingPlainEdit = false;
          }
        });
        if (onlyTrailingPlainEdit) {
          return {
            ...prev,
            decorations: prev.decorations.map(tr.changes),
          };
        }
      }

      if (forced || tr.docChanged || lpChanged || selJumpedInside) {
        return computeTurnFoldFieldState(
          tr.state,
          callbacks,
          extra,
          selJumpedInside ? true : expandedAll
        );
      }
      return prev;
    },
    provide: (field) =>
      EditorView.decorations.from(field, (s) => s.decorations),
  });
}

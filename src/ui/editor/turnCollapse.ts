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
const DRAFT_SEP_OR_HEADING_RE = /^(?:---|##\s+(?:@me|User|我))\s*$/i;
const ORIGIN_META_RE = /\borigin=(room|external)\b/i;
const SOURCE_LINK_LINE_RE = /^>\s*来源：\[\[([^\]|#]+)/;
const expandMoreTurnsEffect = StateEffect.define<number>();
const toggleAllTurnsEffect = StateEffect.define<boolean>();
const toggleSyncedTurnEffect = StateEffect.define<string>();

export interface TurnCollapsePlan {
  from: number;
  to: number;
  firstTurnStart: number;
  hiddenTurnCount: number;
  totalTurnCount: number;
  firstTurnCode: string;
  lastHiddenTurnCode: string;
}

export interface SyncedTurnFoldRange {
  code: string;
  from: number;
  to: number;
  origin: "room" | "external";
  sourceLabel?: string;
}

interface TurnGroup {
  code: string;
  startLine: number;
  startOffset: number;
  endOffset: number;
  origin: "room" | "external" | null;
  sourceLabel?: string;
}

/**
 * Single-pass turn-group scanner ignoring fenced code blocks.
 * Consecutive headings sharing the same turn number (`T055 · @me` + `T055 · @Agent`)
 * count as a single turn group.
 */
function scanTurnGroups(
  docText: string
): { isThread: boolean; groups: TurnGroup[] } | null {
  const head = docText.slice(0, 600);
  const isThread = head.includes("type: agent-thread");
  const isRoom = head.includes("type: agent-room");
  if (!isThread && !isRoom) {
    return null;
  }

  const lines = docText.split("\n");
  const groups: TurnGroup[] = [];
  let offset = 0;
  let inFence: string | null = null;
  let draftStartOffset = docText.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) inFence = fenceMatch[1][0];
      else if (trimmed.startsWith(inFence.repeat(3))) inFence = null;
    } else if (!inFence) {
      if (
        /^##\s+(?:@me|User|我)\s*$/i.test(trimmed) &&
        groups.length > 0
      ) {
        // Trim back across optional blank lines + `---` separator right before `## @me`
        let sepLine = i;
        for (let k = i - 1; k >= 0; k--) {
          if (lines[k].trim() === "") continue;
          if (/^-{3,}$/.test(lines[k].trim())) sepLine = k;
          break;
        }
        let pos = 0;
        for (let k = 0; k < sepLine; k++) pos += lines[k].length + 1;
        draftStartOffset = Math.max(0, pos - 1);
      }

      const m = TURN_HEADING_LINE_RE.exec(line);
      if (m) {
        const code = m[1];
        const nextLine = lines[i + 1] ?? "";
        const originMatch = ORIGIN_META_RE.exec(nextLine);
        const origin = originMatch
          ? (originMatch[1].toLowerCase() as "room" | "external")
          : null;
        let sourceLabel: string | undefined;
        for (let k = i + 2; k <= Math.min(lines.length - 1, i + 5); k++) {
          const sl = SOURCE_LINK_LINE_RE.exec(lines[k].trim());
          if (sl) {
            sourceLabel = sl[1].split("/").pop()?.trim();
            break;
          }
          if (lines[k].trim() && !lines[k].trim().startsWith("%%")) break;
        }

        const prev = groups[groups.length - 1];
        if (!prev || prev.code !== code) {
          groups.push({
            code,
            startLine: i,
            startOffset: offset,
            endOffset: docText.length,
            origin,
            sourceLabel,
          });
        } else {
          if (!prev.origin && origin) prev.origin = origin;
          if (!prev.sourceLabel && sourceLabel) prev.sourceLabel = sourceLabel;
        }
      }
    }
    offset += line.length + 1;
  }

  for (let i = 0; i < groups.length; i++) {
    const rawEnd =
      i + 1 < groups.length
        ? Math.max(groups[i].startOffset, groups[i + 1].startOffset - 1)
        : Math.min(docText.length, draftStartOffset);
    // Trim trailing newlines before next heading/separator
    let end = rawEnd;
    while (end > groups[i].startOffset && docText[end - 1] === "\n") {
      end--;
    }
    groups[i].endOffset = end;
  }

  // Silence unused constant lint if needed
  void DRAFT_SEP_OR_HEADING_RE;
  return { isThread, groups };
}

/**
 * Pure helper locating visible Room-mirrored (`origin=room`) or externally synced
 * (`origin=external`) turns in an `agent-thread` note so Live Preview can collapse them
 * by default without altering the underlying Markdown file.
 */
export function computeSyncedTurnCollapseRanges(
  docText: string,
  afterOffset = -1
): SyncedTurnFoldRange[] {
  const scanned = scanTurnGroups(docText);
  if (!scanned || !scanned.isThread) return [];
  const out: SyncedTurnFoldRange[] = [];
  for (const g of scanned.groups) {
    if (!g.origin) continue;
    if (g.startOffset <= afterOffset) continue;
    if (g.endOffset <= g.startOffset) continue;
    out.push({
      code: g.code,
      from: g.startOffset,
      to: g.endOffset,
      origin: g.origin,
      sourceLabel: g.sourceLabel,
    });
  }
  return out;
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
  const scanned = scanTurnGroups(docText);
  if (!scanned) return null;
  return planFromGroups(scanned.groups, keepTurns);
}

class SyncedTurnFoldWidget extends WidgetType {
  constructor(
    private mode: "collapsed" | "expanded",
    private code: string,
    private origin: "room" | "external",
    private sourceLabel?: string
  ) {
    super();
  }

  eq(other: SyncedTurnFoldWidget): boolean {
    return (
      this.mode === other.mode &&
      this.code === other.code &&
      this.origin === other.origin &&
      this.sourceLabel === other.sourceLabel
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const host = createDiv({ cls: "ap-history-fold-host" });
    const bar = host.createDiv({
      cls:
        this.mode === "collapsed"
          ? "ap-history-fold-bar ap-synced-fold-bar"
          : "ap-history-fold-bar ap-history-fold-bar-expanded ap-synced-fold-bar",
    });

    const sourceSuffix = this.sourceLabel ? ` · ${this.sourceLabel}` : "";
    const labelKey =
      this.origin === "room" ? "history.syncedRoom" : "history.syncedExternal";
    const summary = bar.createSpan({
      cls: "ap-history-fold-summary",
      text: `${this.mode === "collapsed" ? "▸" : "▾"} ${t(labelKey, {
        code: this.code,
        source: sourceSuffix,
      })}`,
    });
    summary.addEventListener("click", (e) => {
      e.preventDefault();
      view.dispatch({ effects: toggleSyncedTurnEffect.of(this.code) });
    });

    const actions = bar.createDiv({ cls: "ap-history-fold-actions" });
    const btn = actions.createEl("button", {
      cls: "ap-history-fold-btn",
      text:
        this.mode === "collapsed"
          ? t("history.expandOne")
          : t("history.collapseOne"),
      attr: { type: "button" },
    });
    bindButtonTap(btn, () => {
      view.dispatch({ effects: toggleSyncedTurnEffect.of(this.code) });
    });

    return host;
  }

  ignoreEvent(): boolean {
    return true;
  }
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
  expandedSyncedTurns: ReadonlySet<string>;
  collapsedRange: { from: number; to: number } | null;
  collapsedRanges: Array<{ from: number; to: number }>;
  maxCollapsedTo: number;
  decorations: DecorationSet;
}

function computeTurnFoldFieldState(
  state: EditorState,
  callbacks: ThreadWidgetCallbacks,
  extraVisibleTurns: number,
  expandedAll: boolean,
  expandedSyncedTurns: ReadonlySet<string>
): TurnFoldFieldState {
  const isLivePreview =
    callbacks.livePreviewField !== undefined
      ? state.field(callbacks.livePreviewField, false) === true
      : false;
  if (!isLivePreview) {
    return {
      extraVisibleTurns,
      expandedAll,
      expandedSyncedTurns,
      collapsedRange: null,
      collapsedRanges: [],
      maxCollapsedTo: -1,
      decorations: Decoration.none,
    };
  }

  const docText = state.doc.toString();
  const scanned = scanTurnGroups(docText);
  if (!scanned || scanned.groups.length === 0) {
    return {
      extraVisibleTurns: 0,
      expandedAll: false,
      expandedSyncedTurns,
      collapsedRange: null,
      collapsedRanges: [],
      maxCollapsedTo: -1,
      decorations: Decoration.none,
    };
  }

  const { isThread, groups } = scanned;
  const baseKeep = callbacks.getAutoCollapseKeepTurns?.() ?? 6;
  const basePlan = baseKeep > 0 ? planFromGroups(groups, baseKeep) : null;
  const selHead = state.selection.main.head;

  let historyPlan: TurnCollapsePlan | null = null;
  let effectiveExpandedAll = expandedAll;
  if (basePlan && !effectiveExpandedAll) {
    const effectiveKeep = baseKeep + Math.max(0, extraVisibleTurns);
    const candidate = planFromGroups(groups, effectiveKeep);
    if (!candidate || (selHead > candidate.from && selHead < candidate.to)) {
      effectiveExpandedAll = true;
    } else {
      historyPlan = candidate;
    }
  }

  const nextExpandedSynced = new Set(expandedSyncedTurns);
  const builder = new RangeSetBuilder<Decoration>();
  const collapsedRanges: Array<{ from: number; to: number }> = [];

  if (historyPlan) {
    builder.add(
      historyPlan.from,
      historyPlan.to,
      Decoration.replace({
        widget: new TurnHistoryFoldWidget(
          "collapsed",
          historyPlan.hiddenTurnCount,
          historyPlan.totalTurnCount,
          historyPlan.firstTurnCode,
          historyPlan.lastHiddenTurnCode
        ),
        block: true,
      })
    );
    collapsedRanges.push({ from: historyPlan.from, to: historyPlan.to });
  } else if (basePlan) {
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
  }

  // Collapse visible Room-mirrored (`origin=room`) and external-synced (`origin=external`)
  // turns in 1-on-1 Agent Threads by default in Live Preview (click to expand in place).
  if (isThread) {
    const minOffset = historyPlan ? historyPlan.to : -1;
    for (const g of groups) {
      if (!g.origin || g.startOffset <= minOffset || g.endOffset <= g.startOffset) {
        continue;
      }
      if (selHead > g.startOffset && selHead < g.endOffset) {
        nextExpandedSynced.add(g.code);
      }
      if (nextExpandedSynced.has(g.code)) {
        // Avoid colliding with the expanded history bar at the exact same offset
        if (!basePlan || historyPlan || g.startOffset !== basePlan.firstTurnStart) {
          builder.add(
            g.startOffset,
            g.startOffset,
            Decoration.widget({
              widget: new SyncedTurnFoldWidget(
                "expanded",
                g.code,
                g.origin,
                g.sourceLabel
              ),
              block: true,
              side: -1,
            })
          );
        }
      } else {
        builder.add(
          g.startOffset,
          g.endOffset,
          Decoration.replace({
            widget: new SyncedTurnFoldWidget(
              "collapsed",
              g.code,
              g.origin,
              g.sourceLabel
            ),
            block: true,
          })
        );
        collapsedRanges.push({ from: g.startOffset, to: g.endOffset });
      }
    }
  }

  const maxCollapsedTo = collapsedRanges.reduce(
    (max, r) => (r.to > max ? r.to : max),
    -1
  );

  return {
    extraVisibleTurns,
    expandedAll: effectiveExpandedAll,
    expandedSyncedTurns: nextExpandedSynced,
    collapsedRange: historyPlan
      ? { from: historyPlan.from, to: historyPlan.to }
      : null,
    collapsedRanges,
    maxCollapsedTo,
    decorations: builder.finish(),
  };
}

export function createTurnHistoryFoldField(callbacks: ThreadWidgetCallbacks) {
  return StateField.define<TurnFoldFieldState>({
    create(state) {
      return computeTurnFoldFieldState(state, callbacks, 0, false, new Set());
    },
    update(prev, tr) {
      let extra = prev.extraVisibleTurns;
      let expandedAll = prev.expandedAll;
      let expandedSynced = prev.expandedSyncedTurns;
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
        } else if (eff.is(toggleSyncedTurnEffect)) {
          const nextSet = new Set(expandedSynced);
          if (nextSet.has(eff.value)) nextSet.delete(eff.value);
          else nextSet.add(eff.value);
          expandedSynced = nextSet;
          forced = true;
        } else if (eff.is(refreshTurnFoldEffect)) {
          forced = true;
        }
      }

      const lpChanged =
        callbacks.livePreviewField !== undefined &&
        tr.startState.field(callbacks.livePreviewField, false) !==
          tr.state.field(callbacks.livePreviewField, false);

      const selHead = tr.state.selection.main.head;
      const selJumpedInside =
        Boolean(tr.selection) &&
        prev.collapsedRanges.some((r) => selHead > r.from && selHead < r.to);

      // Fast-path: normal typing / pressing Enter in the bottom draft zone strictly below
      // all collapsed ranges does not change turn structure — map decorations in O(1)
      // instead of re-scanning the entire document string on every keystroke.
      if (
        !forced &&
        !lpChanged &&
        !selJumpedInside &&
        tr.docChanged &&
        prev.maxCollapsedTo >= 0
      ) {
        const collapsedTo = prev.maxCollapsedTo;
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
        const jumpInHistory =
          selJumpedInside &&
          prev.collapsedRange !== null &&
          selHead > prev.collapsedRange.from &&
          selHead < prev.collapsedRange.to;
        return computeTurnFoldFieldState(
          tr.state,
          callbacks,
          extra,
          jumpInHistory ? true : expandedAll,
          expandedSynced
        );
      }
      return prev;
    },
    provide: (field) =>
      EditorView.decorations.from(field, (s) => s.decorations),
  });
}

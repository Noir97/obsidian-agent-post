import { App, MarkdownView, TFile } from "obsidian";
import { EditorView } from "@codemirror/view";
import { splitFrontmatter } from "../../protocol/frontmatter";
import { findDraftZone } from "../../protocol/markdown";

/**
 * Unified scroll & cursor controller for Agent Thread / Room views (Reading & Live Preview).
 * Eliminates duplicate scrolling logic scattered across `main.ts`.
 */
export class AgentDocScrollController {
  constructor(private app: App) {}

  focusBottomDraftLine(filePath: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath || view.getMode() === "preview") {
      return;
    }
    const editor = view.editor;
    const draft = findDraftZone(editor.getValue());
    if (!draft) return;
    const lastLine = editor.lastLine();
    const cursorLine =
      draft.headingLine + 2 < draft.gateLine
        ? draft.headingLine + 2
        : Math.min(lastLine, draft.headingLine + 1);
    editor.setCursor({
      line: cursorLine,
      ch: editor.getLine(cursorLine).length,
    });
    editor.focus();
  }

  focusLineBelowDraftContent(filePath: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath || view.getMode() === "preview") {
      return;
    }
    const editor = view.editor;
    const draft = findDraftZone(editor.getValue());
    if (!draft) return;
    // appendToDraftZone leaves 3 blank lines between quote and gate:
    //   gateLine - 3: blank line terminating `>` blockquote
    //   gateLine - 2: clean typing line outside blockquote
    //   gateLine - 1: blank line before checkbox gate
    const targetLine = Math.max(draft.headingLine + 1, draft.gateLine - 2);
    editor.setCursor({
      line: targetLine,
      ch: editor.getLine(targetLine).length,
    });
    editor.focus();
  }

  scrollActiveAgentDocToBottom(
    filePath: string,
    moveCursorToDraft: boolean
  ): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file?.path !== filePath) return;

    if (view.getMode() === "preview") {
      this.scrollPreviewToBottom(view, 44);
      return;
    }

    const editor = view.editor;
    const lastLine = editor.lastLine();
    const draft = findDraftZone(editor.getValue());

    if (moveCursorToDraft && draft) {
      const cursorLine =
        draft.headingLine + 2 < draft.gateLine
          ? draft.headingLine + 2
          : Math.min(lastLine, draft.headingLine + 1);
      editor.setCursor({
        line: cursorLine,
        ch: editor.getLine(cursorLine).length,
      });
    }

    const cm = (editor as unknown as { cm?: EditorView }).cm;
    if (!cm?.scrollDOM) return;

    const anchorLine = draft ? Math.max(draft.gateLine, lastLine) : lastLine;
    const cmLine = cm.state.doc.line(
      Math.min(cm.state.doc.lines, anchorLine + 1)
    );
    cm.dispatch({
      effects: EditorView.scrollIntoView(cmLine.to, { y: "end", yMargin: 48 }),
    });
    window.requestAnimationFrame(() => {
      this.alignCmBottomBar(cm, cmLine.to, 24);
    });
  }

  async maybeScrollAgentDocToBottom(file: TFile): Promise<void> {
    if (file.extension !== "md") return;
    const cache = this.app.metadataCache.getFileCache(file);
    let docType = cache?.frontmatter?.type;
    if (!docType) {
      const content = await this.app.vault.read(file);
      docType = splitFrontmatter(content).data.type;
    }
    if (docType !== "agent-thread" && docType !== "agent-room") return;

    const BOTTOM_MARGIN = 44;
    let userInterrupted = false;
    let boundScroller: HTMLElement | null = null;
    const timers: number[] = [];

    const markInterrupted = () => {
      userInterrupted = true;
      for (const id of timers) window.clearTimeout(id);
      timers.length = 0;
    };

    const bindInterruptListeners = (el: HTMLElement | null) => {
      if (!el || boundScroller === el) return;
      boundScroller = el;
      const opts: AddEventListenerOptions = { once: true, passive: true };
      el.addEventListener("wheel", markInterrupted, opts);
      el.addEventListener("pointerdown", markInterrupted, opts);
      el.addEventListener("touchstart", markInterrupted, opts);
    };

    const scrollNow = (isInitial: boolean) => {
      if (userInterrupted) return;
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || view.file?.path !== file.path) return;

      // Respect explicit #heading / #^block jumps (e.g. clicking an Inbox turn link)
      const eph = view.leaf.getEphemeralState() as
        | { subpath?: string }
        | undefined;
      if (eph?.subpath) return;

      if (view.getMode() === "preview") {
        const scroller = this.scrollPreviewToBottom(view, BOTTOM_MARGIN);
        bindInterruptListeners(scroller);
        return;
      }

      const editor = view.editor;
      const lastLine = editor.lastLine();
      const draft = findDraftZone(editor.getValue());

      let lastNonEmptyLine = lastLine;
      while (
        lastNonEmptyLine > 0 &&
        editor.getLine(lastNonEmptyLine).trim() === ""
      ) {
        lastNonEmptyLine--;
      }

      const cursorLine =
        draft && draft.headingLine + 2 < draft.gateLine
          ? draft.headingLine + 2
          : draft
            ? Math.min(lastLine, draft.headingLine + 1)
            : lastNonEmptyLine;

      if (isInitial) {
        editor.setCursor({
          line: cursorLine,
          ch: editor.getLine(cursorLine).length,
        });
      }

      const anchorLine = draft
        ? Math.max(draft.gateLine, lastNonEmptyLine)
        : lastNonEmptyLine;

      const cm = (editor as unknown as { cm?: EditorView }).cm;
      if (!cm?.scrollDOM) {
        editor.scrollIntoView(
          {
            from: { line: Math.max(0, anchorLine - 20), ch: 0 },
            to: { line: anchorLine, ch: 0 },
          },
          false
        );
        return;
      }

      bindInterruptListeners(cm.scrollDOM);

      const cmAnchorLine = cm.state.doc.line(
        Math.min(cm.state.doc.lines, anchorLine + 1)
      );
      const anchorPos = cmAnchorLine.to;

      if (isInitial || !cm.scrollDOM.querySelector(".ap-inline-bar")) {
        cm.dispatch({
          effects: EditorView.scrollIntoView(anchorPos, {
            y: "end",
            yMargin: BOTTOM_MARGIN + 48,
          }),
        });
      }

      window.requestAnimationFrame(() => {
        if (userInterrupted) return;
        this.alignCmBottomBar(cm, anchorPos, BOTTOM_MARGIN);
        window.requestAnimationFrame(() => {
          if (!userInterrupted) {
            this.alignCmBottomBar(cm, anchorPos, BOTTOM_MARGIN);
          }
        });
      });
    };

    timers.push(window.setTimeout(() => scrollNow(true), 50));
    timers.push(window.setTimeout(() => scrollNow(false), 180));
    timers.push(window.setTimeout(() => scrollNow(false), 340));
  }

  private scrollPreviewToBottom(
    view: MarkdownView,
    bottomMargin: number
  ): HTMLElement | null {
    const scroller = view.containerEl.querySelector<HTMLElement>(
      ".markdown-preview-view"
    );
    const sizer = scroller?.querySelector<HTMLElement>(
      ".markdown-preview-sizer"
    );
    if (!scroller || !sizer) return scroller;
    const blocks = Array.from(sizer.children).filter(
      (el): el is HTMLElement =>
        el.instanceOf(HTMLElement) &&
        !el.classList.contains("markdown-preview-pusher") &&
        !el.classList.contains("mod-footer") &&
        el.getBoundingClientRect().height > 0
    );
    const lastEl = blocks[blocks.length - 1];
    if (!lastEl) return scroller;
    const delta =
      lastEl.getBoundingClientRect().bottom -
      (scroller.getBoundingClientRect().bottom - bottomMargin);
    if (Math.abs(delta) > 2) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    }
    return scroller;
  }

  private alignCmBottomBar(
    cm: EditorView,
    anchorPos: number,
    bottomMargin: number
  ): void {
    const scroller = cm.scrollDOM;
    const scrollerRect = scroller.getBoundingClientRect();
    if (scrollerRect.height <= 0) return;

    const bar =
      scroller.querySelector<HTMLElement>(".ap-inline-bar-host") ??
      scroller.querySelector<HTMLElement>(".ap-inline-bar");
    const barRect = bar?.getBoundingClientRect();
    let anchorBottom: number | null =
      barRect && barRect.height > 0 ? barRect.bottom : null;

    if (anchorBottom === null) {
      const coords = cm.coordsAtPos(anchorPos);
      if (coords) anchorBottom = coords.bottom;
    }
    if (anchorBottom === null) return;

    const delta = anchorBottom - (scrollerRect.bottom - bottomMargin);
    if (Math.abs(delta) > 2) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    }
  }
}

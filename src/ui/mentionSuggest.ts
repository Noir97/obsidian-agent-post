import {
  App,
  Editor,
  EditorPosition,
  EditorSuggest,
  EditorSuggestContext,
  EditorSuggestTriggerInfo,
  TFile,
} from "obsidian";
import { AgentContact } from "../types";
import { ContactsRegistry } from "../registry/contacts";

/**
 * Native Obsidian EditorSuggest triggered whenever the user types `@` in any note,
 * popping up the live Agent Contacts Registry (@认知导师, @架构师, @codex, @agy...).
 */
export class AgentMentionSuggest extends EditorSuggest<AgentContact> {
  constructor(app: App, private contacts: ContactsRegistry) {
    super(app);
  }

  onTrigger(
    cursor: EditorPosition,
    editor: Editor,
    _file: TFile | null
  ): EditorSuggestTriggerInfo | null {
    const linePrefix = editor.getLine(cursor.line).slice(0, cursor.ch);
    // Match `@` at start of line or preceded by whitespace / punctuation (avoid email addresses).
    // Allows internal spaces (e.g. `@PA C` -> `@PA Coder`), closing automatically once no contact matches.
    const match = /(?:^|[\s(\[「（%])@([\p{L}\p{N}_ -]{0,40})$/u.exec(linePrefix);
    if (!match) return null;

    const query = match[1] ?? "";
    if (query.includes(" ")) {
      const q = query.trim().toLowerCase();
      const anyMatch = this.contacts.listAll(true).some(
        (c) =>
          c.handle.toLowerCase().includes(q) ||
          c.aliases.some((a) => a.toLowerCase().includes(q))
      );
      if (!anyMatch) return null;
    }

    const startCh = cursor.ch - query.length - 1;
    return {
      start: { line: cursor.line, ch: startCh },
      end: cursor,
      query,
    };
  }

  getSuggestions(context: EditorSuggestContext): AgentContact[] {
    const q = context.query.trim().toLowerCase();
    const all = this.contacts.listAll(true);
    if (!q) return all;

    return all.filter((c) => {
      if (c.handle.toLowerCase().includes(q)) return true;
      if (c.aliases.some((a) => a.toLowerCase().includes(q))) return true;
      if (c.description.toLowerCase().includes(q)) return true;
      if (c.provider.toLowerCase().includes(q)) return true;
      return false;
    });
  }

  renderSuggestion(contact: AgentContact, el: HTMLElement): void {
    el.addClass("ap-suggest-item");
    const top = el.createDiv({ cls: "ap-suggest-top" });
    top.createSpan({
      text: `@${contact.handle}`,
      cls: "ap-suggest-handle",
    });
    top.createSpan({
      text:
        contact.provider === "codex"
          ? "Codex"
          : contact.provider === "agy"
            ? "AGY"
            : contact.provider === "claude"
              ? "Claude"
              : "WorkBuddy",
      cls: `ap-badge ap-badge-${contact.provider}`,
    });
    if (contact.aliases.length > 0) {
      top.createSpan({
        text: `(${contact.aliases.join(", ")})`,
        cls: "ap-suggest-aliases",
      });
    }

    const sub = contact.description || (contact.threadId ? `Thread: ${contact.threadId.slice(0, 12)}…` : "默认路由");
    el.createDiv({ text: sub, cls: "ap-suggest-desc" });
  }

  selectSuggestion(contact: AgentContact, _evt: MouseEvent | KeyboardEvent): void {
    if (!this.context) return;
    const { editor, start, end } = this.context;
    editor.replaceRange(`@${contact.handle} `, start, end);
  }
}

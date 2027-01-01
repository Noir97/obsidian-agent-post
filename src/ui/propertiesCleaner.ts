import { App, MarkdownView, TFile } from "obsidian";
import { t } from "../i18n";
import { ContactsRegistry } from "../registry/contacts";

/**
 * Machine-managed frontmatter keys hidden by default in Obsidian's Properties panel
 * (Live Preview & Reading View) on Agent Thread / Room notes.
 * Always visible in Source Mode or via the 1-click toggle button in the Properties header.
 */
export const INTERNAL_AGENT_PROPERTY_KEYS = new Set<string>([
  "type",
  "host_id",
  "origin",
  "app_source",
  "forked_from",
  "relay_mode",
  "max_hops",
  "relay_allow",
  "sync_mode",
  "last_synced_turn",
  "next_turn_seq",
  "envelope_hash",
]);

/**
 * Marks open Agent Thread / Room views with `.ap-agent-doc` so CSS cleanly hides
 * machine-only frontmatter properties in Live Preview & Reading View, and injects
 * a subtle 1-click toggle button in the Properties header to inspect them on demand.
 */
export class AgentPropertiesDecorator {
  constructor(
    private app: App,
    private contacts: ContactsRegistry
  ) {}

  refresh(): void {
    const leaves = this.app.workspace.getLeavesOfType?.("markdown") ?? [];
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const file = view.file;
      const isAgent = file ? this.isAgentFile(file) : false;
      const el = view.containerEl;

      if (!isAgent) {
        el.classList.remove("ap-agent-doc", "ap-show-internal-props");
        el.querySelectorAll(".ap-props-toggle-btn").forEach((n) => n.remove());
        continue;
      }

      el.classList.add("ap-agent-doc");
      this.ensureToggleButton(el);
    }
  }

  destroy(): void {
    const leaves = this.app.workspace.getLeavesOfType?.("markdown") ?? [];
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      view.containerEl.classList.remove(
        "ap-agent-doc",
        "ap-show-internal-props"
      );
      view.containerEl
        .querySelectorAll(".ap-props-toggle-btn")
        .forEach((n) => n.remove());
    }
  }

  private isAgentFile(file: TFile): boolean {
    if (file.extension !== "md") return false;
    if (this.contacts.getByFilePath(file.path)) return true;
    const fmType = this.app.metadataCache.getFileCache(file)?.frontmatter?.type;
    return fmType === "agent-thread" || fmType === "agent-room";
  }

  private ensureToggleButton(containerEl: HTMLElement): void {
    const headings = containerEl.querySelectorAll<HTMLElement>(
      ".metadata-properties-heading"
    );
    for (const heading of Array.from(headings)) {
      const metaContainer = heading.closest(".metadata-container");
      if (!metaContainer) continue;

      let hiddenCount = 0;
      metaContainer
        .querySelectorAll<HTMLElement>(".metadata-property[data-property-key]")
        .forEach((row) => {
          const key = row.getAttribute("data-property-key") ?? "";
          if (INTERNAL_AGENT_PROPERTY_KEYS.has(key)) hiddenCount++;
        });

      let btn = heading.querySelector<HTMLButtonElement>(".ap-props-toggle-btn");
      if (hiddenCount === 0) {
        btn?.remove();
        continue;
      }

      const updateLabel = (target: HTMLButtonElement) => {
        const expanded = containerEl.classList.contains("ap-show-internal-props");
        target.textContent = expanded
          ? t("props.hideInternal")
          : t("props.showInternal", { n: hiddenCount });
      };

      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ap-props-toggle-btn";
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          containerEl.classList.toggle("ap-show-internal-props");
          containerEl
            .querySelectorAll<HTMLButtonElement>(".ap-props-toggle-btn")
            .forEach((b) => updateLabel(b));
        });
        heading.appendChild(btn);
      }
      updateLabel(btn);
    }
  }
}

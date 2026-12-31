import { describe, it, expect } from "vitest";
import { ContactsRegistry } from "../src/registry/contacts";
import { ReceiptStore } from "../src/registry/receipts";
import { renderNewThreadDocument } from "../src/protocol/formatter";

describe("ContactsRegistry (Named Thread = @Agent)", () => {
  it("indexes handles, aliases, builtins, and detects conflicts", () => {
    const reg = new ContactsRegistry();
    reg.rebuildFromDocuments([
      {
        path: "Agent Post/Threads/认知导师.md",
        content: renderNewThreadDocument({
          handle: "认知导师",
          aliases: ["zpd", "老师"],
          provider: "codex",
          threadId: "01a2a090-1234",
          description: "每日认知拓展",
        }),
      },
      {
        path: "Agent Post/Threads/架构师.md",
        content: renderNewThreadDocument({
          handle: "架构师",
          aliases: ["arch"],
          provider: "agy",
          threadId: "4fec8902-5678",
          description: "系统架构评审",
        }),
      },
    ]);

    expect(reg.resolve("认知导师")?.threadId).toBe("01a2a090-1234");
    expect(reg.resolve("@zpd")?.handle).toBe("认知导师");
    expect(reg.resolve("老师")?.provider).toBe("codex");
    expect(reg.resolve("arch")?.provider).toBe("agy");
    expect(reg.resolve("codex")?.isBuiltin).toBe(true);
    expect(reg.resolve("agy")?.isBuiltin).toBe(true);
    expect(reg.getConflicts()).toHaveLength(0);

    // Introduce duplicate handle conflict
    reg.upsertFromDocument(
      "Agent Post/Threads/架构师副本.md",
      renderNewThreadDocument({
        handle: "架构师",
        provider: "codex",
        threadId: "dup_id",
      })
    );
    expect(reg.isConflicted("架构师")).toBe(true);
    expect(reg.getConflicts()).toHaveLength(1);

    // Removing the duplicate resolves conflict cleanly
    reg.removeFile("Agent Post/Threads/架构师副本.md");
    expect(reg.isConflicted("架构师")).toBe(false);
    expect(reg.getConflicts()).toHaveLength(0);
  });
});

describe("ReceiptStore idempotency", () => {
  it("prevents duplicate claims and persists done/error transitions", async () => {
    let persisted: Record<string, any> = {};
    const store = new ReceiptStore({
      load: async () => persisted,
      save: async (r) => {
        persisted = r;
      },
    });
    await store.init();

    expect(await store.claim("k1", "a.md", ["认知导师"])).toBe(true);
    expect(await store.claim("k1", "a.md", ["认知导师"])).toBe(false);
    expect(store.hasProcessedOrRunning("k1")).toBe(true);

    await store.markDone("k1", "T001 · @认知导师 · 2026-12-31 00:10");
    expect(store.hasProcessedOrRunning("k1")).toBe(true);

    // Survives reload across Obsidian restarts
    const reloaded = new ReceiptStore({
      load: async () => persisted,
      save: async (r) => {
        persisted = r;
      },
    });
    await reloaded.init();
    expect(reloaded.hasProcessedOrRunning("k1")).toBe(true);
  });
});

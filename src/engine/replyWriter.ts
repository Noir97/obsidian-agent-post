import {
  AgentContact,
  AgentPostSettings,
  LocalDeviceConfig,
  ParsedTrigger,
  SendTurnResult,
  SteerRecord,
  ThreadStatus,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  appendAssistantTurn,
  appendTurnPair,
  buildSectionEmbed,
  buildWikilink,
  embedIntoDestination,
  formatTimestamp,
  insertBeforeDraftZone,
  renderNewThreadDocument,
} from "../protocol/formatter";
import { hashReceipt } from "../protocol/markdown";
import { PROVIDER_CATALOG } from "../protocol/providers";
import { ContactsRegistry } from "../registry/contacts";
import { InboxWriter } from "./inboxService";

export interface DestinationSpec {
  path: string;
  heading?: string;
}

export function parseDestinationSpec(raw: string): DestinationSpec {
  const hashIdx = raw.indexOf("#");
  if (hashIdx === -1) return { path: raw.trim() };
  return {
    path: raw.slice(0, hashIdx).trim(),
    heading: raw.slice(hashIdx + 1).trim() || undefined,
  };
}

export interface ReplyCommitContext {
  sourcePath: string;
  trigger: ParsedTrigger;
  contact: AgentContact;
  result: SendTurnResult;
  hydratedPaths: string[];
  steers: SteerRecord[];
  committedTurnSeq?: number;
  userMessageId?: string;
  assistantMessageId?: string;
  defaultNextTarget: string;
  finalDocStatus: ThreadStatus;
  backfillHost: boolean;
  envelopeHash?: string;
  device: LocalDeviceConfig;
  destSpec?: DestinationSpec;
  isLastTarget: boolean;
}

/**
 * Unified reply committer for Thread, Room, and Inline/Delegation turns.
 * Keeps turn formatting, frontmatter patching, destination embedding, and Inbox notices consistent.
 */
export class ReplyWriter {
  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private inbox: InboxWriter,
    private getSettings: () => AgentPostSettings
  ) {}

  async commitThreadReply(ctx: ReplyCommitContext): Promise<string> {
    const {
      sourcePath,
      trigger,
      contact,
      result,
      hydratedPaths,
      steers,
      committedTurnSeq,
      userMessageId,
      assistantMessageId,
      finalDocStatus,
      backfillHost,
      envelopeHash,
      device,
      destSpec,
      isLastTarget,
    } = ctx;

    const forkedFrom =
      contact.appSource === "desktop-app" ? contact.threadId : result.forkedFrom;
    let savedHeading = "";

    await this.vault.process(sourcePath, (latest) => {
      if (committedTurnSeq !== undefined) {
        const committed = appendAssistantTurn({
          markdown: latest,
          turnSeq: committedTurnSeq,
          replyHandle: contact.handle,
          provider: contact.provider,
          replyText: result.replyText,
          durationMs: result.durationMs,
          hydratedLinks: hydratedPaths,
          toolsUsed: result.toolsUsed,
          hop: trigger.hop,
          turnId: result.turnId,
          syncCursor: result.syncCursor,
          messageId: assistantMessageId,
          replyToMessageId: userMessageId,
          envelopeHash,
          newThreadId: result.threadId,
          forkedFrom,
          host: backfillHost ? device.hostName : undefined,
          hostId: backfillHost ? device.hostId : undefined,
          newStatus: finalDocStatus,
          nextDefaultTarget: `@${contact.handle}`,
        });
        savedHeading = committed.assistantHeading;
        return committed.updatedMarkdown;
      }

      const committed = appendTurnPair({
        markdown: latest,
        userPrompt: trigger.prompt,
        senderHandle: trigger.senderHandle,
        replyHandle: contact.handle,
        provider: contact.provider,
        replyText: result.replyText,
        durationMs: result.durationMs,
        hydratedLinks: hydratedPaths,
        toolsUsed: result.toolsUsed,
        steers,
        hop: trigger.hop,
        receiptKey: trigger.receiptKey,
        turnId: result.turnId,
        syncCursor: result.syncCursor,
        userMessageId,
        assistantMessageId,
        replyToMessageId: userMessageId,
        envelopeHash,
        newThreadId: result.threadId,
        forkedFrom,
        host: backfillHost ? device.hostName : undefined,
        hostId: backfillHost ? device.hostId : undefined,
        newStatus: finalDocStatus,
        replaceDraftZone: isLastTarget,
        nextDefaultTarget: `@${contact.handle}`,
      });
      savedHeading = committed.assistantHeading;
      return committed.updatedMarkdown;
    });

    if (destSpec) {
      await this.writeDestinationEmbed(
        destSpec,
        sourcePath,
        buildSectionEmbed(sourcePath, savedHeading)
      );
    }

    if (finalDocStatus === "unread" || finalDocStatus === "waiting") {
      await this.inbox.pushNotice({
        uid: hashReceipt("reply", sourcePath, savedHeading),
        title:
          finalDocStatus === "waiting"
            ? `待放行 · @${contact.handle} 请求跨 Agent 协作`
            : `@${contact.handle} 已回复`,
        targetPath: sourcePath,
        targetHeading: savedHeading,
      });
    }

    return savedHeading;
  }

  async commitRoomReply(ctx: ReplyCommitContext): Promise<string> {
    const {
      sourcePath,
      trigger,
      contact,
      result,
      hydratedPaths,
      committedTurnSeq,
      userMessageId,
      assistantMessageId,
      defaultNextTarget,
      finalDocStatus,
      destSpec,
    } = ctx;

    let savedHeading = "";
    await this.vault.process(sourcePath, (latest) => {
      const seq = committedTurnSeq ?? splitFrontmatter(latest).data.next_turn_seq ?? 1;
      const committed = appendAssistantTurn({
        markdown: latest,
        turnSeq: seq,
        replyHandle: contact.handle,
        provider: contact.provider,
        replyText: result.replyText,
        durationMs: result.durationMs,
        hydratedLinks: hydratedPaths,
        toolsUsed: result.toolsUsed,
        hop: trigger.hop,
        turnId: result.turnId,
        messageId: assistantMessageId,
        replyToMessageId: userMessageId,
        newStatus: finalDocStatus,
        nextDefaultTarget: defaultNextTarget,
      });
      savedHeading = committed.assistantHeading;
      return committedTurnSeq === undefined
        ? updateFrontmatter(committed.updatedMarkdown, { next_turn_seq: seq + 1 })
        : committed.updatedMarkdown;
    });

    // Mirror this Agent's own Room reply immediately into its canonical 1-on-1 Thread
    // (preserving any draft and keeping its status calm so Room unread stays on the Room),
    // while atomically advancing thread_id / fork / last_synced_turn to prevent duplicate external sync.
    const forkedFrom =
      contact.appSource === "desktop-app" ? contact.threadId : result.forkedFrom;
    if (
      !contact.isBuiltin &&
      contact.filePath &&
      (await this.vault.exists(contact.filePath))
    ) {
      const roomJumpLink = `[[${sourcePath.replace(/\.md$/i, "")}#${savedHeading}]]`;
      await this.vault.process(contact.filePath, (doc) => {
        const fm = splitFrontmatter(doc).data;
        // Abort if the contact's Thread was rebound to a different session mid-flight
        if (
          fm.thread_id &&
          contact.threadId &&
          fm.thread_id !== contact.threadId &&
          !forkedFrom &&
          fm.thread_id !== result.threadId
        ) {
          return doc;
        }
        const existingStatus = fm.status ?? "idle";
        // Do NOT advance `last_synced_turn` on an existing session during Room mirroring:
        // external terminal turns (e.g. 101/102) may exist between the old cursor (100)
        // and this Room turn (103/104). Let ExternalSyncEngine consume 101/102 first,
        // deduplicate 103/104 via exact ID / Room-origin pair echo, and advance the cursor safely.
        const safeCursor = forkedFrom ? result.syncCursor : undefined;
        const mirrored = appendTurnPair({
          markdown: doc,
          userPrompt: trigger.prompt,
          senderHandle: trigger.senderHandle,
          sourceLink: roomJumpLink,
          replyHandle: contact.handle,
          provider: contact.provider,
          replyText: result.replyText,
          durationMs: result.durationMs,
          hydratedLinks: hydratedPaths,
          toolsUsed: result.toolsUsed,
          hop: trigger.hop,
          turnId: result.turnId,
          syncCursor: safeCursor,
          userMessageId,
          assistantMessageId,
          replyToMessageId: userMessageId,
          origin: "room",
          newThreadId: result.threadId,
          forkedFrom,
          newStatus: existingStatus,
          replaceDraftZone: false,
          nextDefaultTarget: `@${contact.handle}`,
        });
        return mirrored.updatedMarkdown;
      });
    }

    if (destSpec) {
      await this.writeDestinationEmbed(
        destSpec,
        sourcePath,
        buildSectionEmbed(sourcePath, savedHeading)
      );
    }

    if (finalDocStatus === "unread" || finalDocStatus === "waiting") {
      await this.inbox.pushNotice({
        uid: hashReceipt("room", sourcePath, savedHeading),
        title:
          finalDocStatus === "waiting"
            ? `讨论室待放行 · @${contact.handle}`
            : `讨论室新回复 · @${contact.handle}`,
        targetPath: sourcePath,
        targetHeading: savedHeading,
      });
    }

    return savedHeading;
  }

  /**
   * Records a hidden machine-only read watermark when a Room participant chooses `[AP_SILENT]`,
   * avoiding chat spam and Inbox noise while advancing its per-Room read cursor.
   */
  async commitRoomSilentRead(opts: {
    sourcePath: string;
    contact: AgentContact;
    result: SendTurnResult;
    turnSeq?: number;
    defaultNextTarget: string;
  }): Promise<void> {
    const { sourcePath, contact, result, turnSeq, defaultNextTarget } = opts;
    await this.vault.process(sourcePath, (latest) => {
      const seq =
        turnSeq ??
        Math.max(1, (splitFrontmatter(latest).data.next_turn_seq ?? 2) - 1);
      const marker = `%% ap:silent=@${contact.handle} | turn=T${String(seq).padStart(3, "0")} %%`;
      if (latest.includes(marker)) return latest;
      return insertBeforeDraftZone(latest, marker, {
        replaceDraftZone: false,
        nextDefaultTarget: defaultNextTarget,
      });
    });

    await this.syncContactThreadBinding(contact, result);
  }

  private async syncContactThreadBinding(
    contact: AgentContact,
    result: SendTurnResult
  ): Promise<void> {
    const forkedFrom =
      contact.appSource === "desktop-app" ? contact.threadId : result.forkedFrom;
    if (
      !contact.isBuiltin &&
      contact.filePath &&
      result.threadId &&
      (result.threadId !== contact.threadId || Boolean(forkedFrom)) &&
      (await this.vault.exists(contact.filePath))
    ) {
      await this.vault.process(contact.filePath, (doc) => {
        const fm = splitFrontmatter(doc).data;
        if (
          fm.thread_id &&
          contact.threadId &&
          fm.thread_id !== contact.threadId &&
          !forkedFrom &&
          fm.thread_id !== result.threadId
        ) {
          return doc;
        }
        // Only set `last_synced_turn` when establishing a brand-new forked session;
        // never jump an existing session's external consumption cursor past unsynced turns.
        const safeCursor = forkedFrom ? result.syncCursor : undefined;
        const shouldUpdateThreadId = Boolean(
          result.threadId &&
            (result.threadId !== fm.thread_id || Boolean(forkedFrom))
        );
        if (!shouldUpdateThreadId && !safeCursor) {
          return doc;
        }
        return updateFrontmatter(doc, {
          ...(shouldUpdateThreadId ? { thread_id: result.threadId } : {}),
          ...(forkedFrom
            ? {
                forked_from: forkedFrom,
                app_source: contact.provider === "agy" ? "cli" : undefined,
              }
            : {}),
          ...(safeCursor ? { last_synced_turn: safeCursor } : {}),
          updated: formatTimestamp(),
        });
      });
    }
  }

  async commitInlineReply(
    ctx: ReplyCommitContext
  ): Promise<{ embedLine: string; wroteToDestination: boolean }> {
    const {
      sourcePath,
      trigger,
      contact,
      result,
      hydratedPaths,
      steers,
      userMessageId,
      assistantMessageId,
      backfillHost,
      device,
      destSpec,
    } = ctx;

    const targetThreadPath = await this.ensureCanonicalThreadFile(
      contact,
      result.threadId,
      device
    );

    const forkedFrom =
      contact.appSource === "desktop-app" ? contact.threadId : result.forkedFrom;
    let savedHeading = "";

    await this.vault.process(targetThreadPath, (latest) => {
      const committed = appendTurnPair({
        markdown: latest,
        userPrompt: trigger.prompt,
        senderHandle: trigger.senderHandle,
        sourceLink: buildWikilink(sourcePath),
        replyHandle: contact.handle,
        provider: contact.provider,
        replyText: result.replyText,
        durationMs: result.durationMs,
        hydratedLinks: hydratedPaths,
        toolsUsed: result.toolsUsed,
        steers,
        hop: trigger.hop,
        receiptKey: trigger.receiptKey,
        turnId: result.turnId,
        syncCursor: result.syncCursor,
        userMessageId,
        assistantMessageId,
        replyToMessageId: userMessageId,
        newThreadId: result.threadId,
        forkedFrom,
        host: backfillHost ? device.hostName : undefined,
        hostId: backfillHost ? device.hostId : undefined,
        newStatus: "idle",
        replaceDraftZone: false,
      });
      savedHeading = committed.assistantHeading;
      return committed.updatedMarkdown;
    });

    const embedLine = buildSectionEmbed(targetThreadPath, savedHeading);
    let wroteToDestination = false;
    if (destSpec) {
      await this.writeDestinationEmbed(destSpec, sourcePath, embedLine);
      wroteToDestination = true;
    }

    await this.inbox.pushNotice({
      uid: hashReceipt("mention", sourcePath, targetThreadPath, savedHeading),
      title: `@${contact.handle} 已回复 · ${trigger.prompt.slice(0, 24)}`,
      targetPath: targetThreadPath,
      targetHeading: savedHeading,
      sourcePath,
    });

    return { embedLine, wroteToDestination };
  }

  private async ensureCanonicalThreadFile(
    contact: AgentContact,
    resolvedThreadId: string,
    device: LocalDeviceConfig
  ): Promise<string> {
    if (
      !contact.isBuiltin &&
      contact.filePath &&
      (await this.vault.exists(contact.filePath))
    ) {
      return contact.filePath;
    }

    const settings = this.getSettings();
    await this.vault.ensureFolder(settings.threadsFolder);
    const defaultName = contact.isBuiltin
      ? PROVIDER_CATALOG[contact.provider].quickRepliesName
      : contact.handle;
    const targetPath = `${settings.threadsFolder}/${defaultName}.md`;

    if (!(await this.vault.exists(targetPath))) {
      const content = renderNewThreadDocument({
        handle: contact.isBuiltin ? `${contact.provider}-quick` : contact.handle,
        provider: contact.provider,
        threadId: resolvedThreadId,
        host: device.hostName,
        hostId: device.hostId,
        origin: "obsidian",
        description: contact.isBuiltin
          ? `自动收敛的 @${contact.handle} 快捷批注线程`
          : contact.description,
      });
      await this.vault.create(targetPath, content);
      this.contacts.upsertFromDocument(targetPath, content);
    }
    return targetPath;
  }

  private async writeDestinationEmbed(
    destSpec: DestinationSpec,
    sourcePath: string,
    embedLine: string
  ): Promise<void> {
    const resolvedPath = destSpec.path
      ? await this.vault.resolveLinkPath(destSpec.path, sourcePath)
      : sourcePath;
    if (!resolvedPath || !(await this.vault.exists(resolvedPath))) {
      throw new Error(`找不到目标笔记：[[${destSpec.path}]]`);
    }
    await this.vault.process(resolvedPath, (doc) =>
      embedIntoDestination(doc, embedLine, destSpec.heading)
    );
  }
}

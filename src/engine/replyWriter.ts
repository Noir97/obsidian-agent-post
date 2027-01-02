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
        newStatus: finalDocStatus,
        nextDefaultTarget: defaultNextTarget,
      });
      savedHeading = committed.assistantHeading;
      return committedTurnSeq === undefined
        ? updateFrontmatter(committed.updatedMarkdown, { next_turn_seq: seq + 1 })
        : committed.updatedMarkdown;
    });

    // Keep the named contact's own Thread ID / fork metadata updated if newly created or forked
    const forkedFrom =
      contact.appSource === "desktop-app" ? contact.threadId : result.forkedFrom;
    if (
      !contact.isBuiltin &&
      contact.filePath &&
      result.threadId &&
      (result.threadId !== contact.threadId || Boolean(forkedFrom)) &&
      (await this.vault.exists(contact.filePath))
    ) {
      await this.vault.process(contact.filePath, (doc) =>
        updateFrontmatter(doc, {
          thread_id: result.threadId,
          ...(forkedFrom
            ? {
                forked_from: forkedFrom,
                app_source: contact.provider === "agy" ? "cli" : undefined,
                last_synced_turn: result.syncCursor ?? undefined,
              }
            : {}),
          updated: formatTimestamp(),
        })
      );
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

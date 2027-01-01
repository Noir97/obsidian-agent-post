import {
  ActiveRunSteerController,
  AgentAdapter,
  AgentContact,
  AgentPostSettings,
  HydratedNote,
  ImageAttachment,
  LocalDeviceConfig,
  ParsedTrigger,
  ProgressEvent,
  ProviderId,
  SteerMode,
  SteerRecord,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  extractHeadingSection,
  extractPendingRelayRequests,
  extractWikilinks,
  hashReceipt,
  scanTriggers,
} from "../protocol/markdown";
import {
  appendAssistantTurn,
  appendErrorAfterLine,
  appendErrorBeforeDraftZone,
  appendTurnPair,
  buildSectionEmbed,
  buildWikilink,
  commitSteerTurnAndResetDraft,
  commitUserTurnAndResetDraft,
  embedIntoDestination,
  formatTimestamp,
  markInlineLineAndEmbed,
  prependInboxNotice,
  renderInitialInbox,
  renderNewThreadDocument,
} from "../protocol/formatter";
import { buildAgentEnvelope } from "../protocol/envelope";
import { ContactsRegistry } from "../registry/contacts";
import { t } from "../i18n";
import { ReceiptStore } from "../registry/receipts";
import {
  createDefaultLocalDeviceConfig,
  evaluateHostOwnership,
} from "../registry/device";

export interface ActiveRunState {
  filePath: string;
  receiptKey: string;
  targetHandle: string;
  provider: ProviderId;
  startedAt: number;
  stage: ProgressEvent["stage"];
  statusText: string;
  abortController: AbortController;
  steerController?: ActiveRunSteerController;
  turnSeq?: number;
  steers: SteerRecord[];
  pendingSteerPromise?: Promise<void>;
}

export interface RelayEventHooks {
  onActiveRunsChange?: (runs: ActiveRunState[]) => void;
  onNotice?: (message: string) => void;
  onRegistryUpdated?: () => void;
  onDocumentCommitted?: (
    filePath: string,
    reason: "user" | "steer" | "reply" | "error"
  ) => void;
}

/**
 * Core isomorphic Relay engine:
 * Handles Human <-> Agent AND Cross-Agent (human-gated + optional auto-bounded) messaging
 * entirely through Append-Only Markdown files and VaultBridge atomic operations.
 */
export class RelayEngine {
  private activeRuns = new Map<string, ActiveRunState>();
  private fileLocks = new Map<string, Promise<void>>();

  private defaultDevice: LocalDeviceConfig = createDefaultLocalDeviceConfig();

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private receipts: ReceiptStore,
    private adapters: Partial<Record<ProviderId, AgentAdapter>>,
    private getSettings: () => AgentPostSettings,
    private hooks: RelayEventHooks = {},
    private getDeviceConfig?: () => LocalDeviceConfig
  ) {}

  private device(): LocalDeviceConfig {
    return this.getDeviceConfig ? this.getDeviceConfig() : this.defaultDevice;
  }

  getActiveRuns(): ActiveRunState[] {
    return Array.from(this.activeRuns.values());
  }

  getActiveRunForFile(filePath: string): ActiveRunState | undefined {
    for (const run of this.activeRuns.values()) {
      if (run.filePath === filePath) return run;
    }
    return undefined;
  }

  cancelRun(receiptKey: string): boolean {
    const run = this.activeRuns.get(receiptKey);
    if (!run) return false;
    run.abortController.abort();
    return true;
  }

  cancelAllRunsForFile(filePath: string): number {
    let count = 0;
    for (const run of this.activeRuns.values()) {
      if (run.filePath === filePath) {
        run.abortController.abort();
        count++;
      }
    }
    return count;
  }

  /**
   * Injects a mid-turn steering instruction into the currently active run for `filePath`
   * without blocking on the file's scan lock.
   * When `commitDraft` is provided, also commits the steering message into the document's
   * chronological timeline and resets the bottom `---` + `## @me` draft zone.
   */
  async steerFile(
    filePath: string,
    rawText: string,
    commitDraft?: {
      nextDefaultTarget: string;
      receiptKey?: string;
      senderHandle?: string;
    }
  ): Promise<{ ok: boolean; mode?: SteerMode; error?: string }> {
    const text = rawText.trim();
    if (!text) {
      return { ok: false, error: "纠偏内容不能为空" };
    }

    const run = this.getActiveRunForFile(filePath);
    if (!run) {
      return { ok: false, error: "当前文档没有正在运行的 Agent 任务" };
    }

    // Wait briefly if the adapter is still completing its initial 1–2s handshake
    if (!run.steerController) {
      const deadline = Date.now() + 5000;
      while (!run.steerController && Date.now() < deadline) {
        if (!this.activeRuns.has(run.receiptKey)) {
          return { ok: false, error: "Agent 任务已结束，可直接发送新一轮消息" };
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    const controller = run.steerController;
    if (!controller) {
      return {
        ok: false,
        error: "当前 Agent 尚未就绪或暂不支持中途纠偏",
      };
    }

    const settings = this.getSettings();
    const hydratedNotes = settings.autoHydrateWikilinks
      ? await this.hydrateWikilinks(
          text,
          filePath,
          settings.maxHydratedCharsPerNote,
          settings.maxHydratedTotalChars
        )
      : [];
    const steerImages = await this.extractImageAttachments(text, filePath);

    let enrichedPrompt = text;
    if (hydratedNotes.length > 0) {
      const refs = hydratedNotes
        .map(
          (n) =>
            `--- ${n.filePath}${n.heading ? `#${n.heading}` : ""} ---\n${n.content}`
        )
        .join("\n\n");
      enrichedPrompt = `${text}\n\n[Referenced Notes]\n${refs}`;
    }

    let resolvePendingSteer!: () => void;
    const prevPending = run.pendingSteerPromise;
    const currentSteerPromise = new Promise<void>((r) => {
      resolvePendingSteer = r;
    });
    run.pendingSteerPromise = prevPending
      ? prevPending.then(() => currentSteerPromise)
      : currentSteerPromise;

    try {
      const res = await controller.steer(enrichedPrompt, steerImages);
      if (!res.accepted) {
        return { ok: false, error: "Agent 当前已接近完成，未能注入纠偏" };
      }

      const ts = formatTimestamp();
      const record: SteerRecord = {
        text,
        timestamp: ts,
        mode: res.mode,
      };
      run.steers.push(record);
      run.statusText =
        res.mode === "native"
          ? t("notice.steerStatusNative", { n: run.steers.length })
          : t("notice.steerStatusRedirect", { n: run.steers.length });

      if (commitDraft) {
        await this.vault.process(filePath, (latest) =>
          commitSteerTurnAndResetDraft({
            markdown: latest,
            turnSeq: run.turnSeq ?? 1,
            steerIndex: run.steers.length,
            steerText: text,
            senderHandle: commitDraft.senderHandle ?? "@me",
            mode: res.mode,
            nextDefaultTarget: commitDraft.nextDefaultTarget,
            receiptKey: commitDraft.receiptKey,
            timestamp: ts,
          })
        );
        this.hooks.onDocumentCommitted?.(filePath, "steer");
      }

      this.notifyActiveRuns();
      return { ok: true, mode: res.mode };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    } finally {
      resolvePendingSteer();
    }
  }

  /**
   * Scans a single Markdown file and dispatches all newly confirmed triggers.
   * Holds the per-file scan lock ONLY during the fast scan phase so mid-turn Steering
   * from the new bottom `## @me` draft zone never deadlocks against an in-flight turn.
   */
  async processFile(filePath: string): Promise<number> {
    const settings = this.getSettings();
    if (settings.paused) return 0;
    if (this.device().role === "client") return 0;
    if (filePath === settings.inboxPath) return 0;

    const triggers = await this.withFileLock(filePath, async () => {
      if (!(await this.vault.exists(filePath))) return [] as ParsedTrigger[];
      const content = await this.vault.read(filePath);
      this.contacts.upsertFromDocument(filePath, content);

      return scanTriggers(content, {
        filePath,
        autoTriggerHiddenComments: settings.autoTriggerHiddenComments,
        knownHandles: this.contacts.getKnownHandlesSet(),
      }).filter((t) => !this.receipts.hasProcessedOrRunning(t.receiptKey));
    });

    let dispatched = 0;
    for (const trigger of triggers) {
      if (this.receipts.hasProcessedOrRunning(trigger.receiptKey)) continue;

      // If this document already has an active run and the user confirmed the new bottom
      // `## @me` draft gate, route seamlessly to mid-turn Steering!
      const activeRun = this.getActiveRunForFile(filePath);
      if (
        activeRun &&
        trigger.kind === "draft-gate" &&
        trigger.targets.some(
          (t) => t.toLowerCase() === activeRun.targetHandle.toLowerCase()
        )
      ) {
        const claimed = await this.receipts.claim(
          trigger.receiptKey,
          filePath,
          trigger.targets
        );
        if (!claimed) continue;

        const nextTarget = trigger.targets.map((t) => `@${t}`).join(" ");
        const res = await this.steerFile(filePath, trigger.prompt, {
          nextDefaultTarget: nextTarget,
          receiptKey: trigger.receiptKey,
          senderHandle: trigger.senderHandle,
        });
        if (res.ok) {
          await this.receipts.markDone(trigger.receiptKey);
          const modeLabel =
            res.mode === "native"
              ? t("notice.steerNativeSent")
              : t("notice.steerRedirectSent");
          this.hooks.onNotice?.(`🧭 ${modeLabel}`);
          dispatched++;
        } else {
          await this.receipts.markError(
            trigger.receiptKey,
            res.error ?? "steer failed"
          );
          // Uncheck the draft gate cleanly so user keeps their draft and can resend immediately
          await this.vault.process(filePath, (latest) => {
            const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
            if (idx === -1) return latest;
            const lines = latest.split(/\r?\n/);
            lines[idx] = lines[idx].replace(/\[[xX]\]/, "[ ]");
            return lines.join("\n");
          });
          this.hooks.onNotice?.(
            t("notice.steerFailed", { error: res.error ?? "retry" })
          );
        }
        continue;
      }

      const ok = await this.dispatchTrigger(filePath, trigger);
      if (ok) dispatched++;
    }
    return dispatched;
  }

  /**
   * Scans the entire Vault (e.g., on desktop startup after mobile iCloud sync).
   */
  async processAllPendingFiles(): Promise<number> {
    const settings = this.getSettings();
    if (settings.paused) return 0;
    if (this.device().role === "client") return 0;
    await this.contacts.rebuildFromVault(this.vault);
    const files = await this.vault.listMarkdownFiles();
    let total = 0;
    for (const f of files) {
      if (f.path === settings.inboxPath || f.size > 2_000_000) continue;
      total += await this.processFile(f.path);
    }
    return total;
  }

  /**
   * Dispatches a single confirmed trigger to one or more target @handles owned by THIS host.
   */
  private async dispatchTrigger(
    sourcePath: string,
    trigger: ParsedTrigger
  ): Promise<boolean> {
    const settings = this.getSettings();
    const device = this.device();
    if (device.role === "client") return false;

    // Multi-host ownership check BEFORE claiming receipt or touching document status:
    // if none of the targets belong to this machine, skip silently so the owning host picks it up.
    const ownedTargets: Array<{ rawTarget: string; backfillHost: boolean }> = [];
    let skippedByHost = false;

    for (const rawTarget of trigger.targets) {
      if (this.contacts.isConflicted(rawTarget)) {
        ownedTargets.push({ rawTarget, backfillHost: false });
        continue;
      }
      const contact = this.contacts.resolve(rawTarget);
      if (!contact) {
        // Unknown handle: only report error from default host (or single-host setup)
        if (!settings.defaultHostId || settings.defaultHostId === device.hostId) {
          ownedTargets.push({ rawTarget, backfillHost: false });
        } else {
          skippedByHost = true;
        }
        continue;
      }

      const adapter = this.adapters[contact.provider];
      let hasLocalThread: boolean | undefined;
      if (
        !contact.hostId &&
        !contact.host &&
        contact.threadId &&
        adapter?.hasLocalThread
      ) {
        hasLocalThread = await adapter
          .hasLocalThread(contact.threadId)
          .catch(() => false);
      }

      const decision = evaluateHostOwnership({
        device,
        defaultHostId: settings.defaultHostId,
        knownHosts: settings.knownHosts,
        targetHostId: contact.hostId,
        targetHostName: contact.host,
        targetThreadId: contact.threadId || undefined,
        hasLocalThread,
      });

      if (decision.action === "run") {
        ownedTargets.push({
          rawTarget,
          backfillHost: Boolean(decision.backfillHost),
        });
      } else {
        skippedByHost = true;
      }
    }

    if (ownedTargets.length === 0 && skippedByHost) {
      return false;
    }

    const claimed = await this.receipts.claim(
      trigger.receiptKey,
      sourcePath,
      trigger.targets
    );
    if (!claimed) return false;

    const sourceContent = await this.vault.read(sourcePath);
    const sourceMeta = splitFrontmatter(sourceContent).data;
    const isSourceThread = sourceMeta.type === "agent-thread";
    const isSourceRoom = sourceMeta.type === "agent-room";
    const sourceOwnerHandle =
      isSourceThread && typeof sourceMeta.handle === "string"
        ? sourceMeta.handle
        : undefined;

    // Resolve destination note if user appended `-> [[Note#Heading]]`
    const destSpec = trigger.destination
      ? parseDestinationSpec(trigger.destination)
      : undefined;

    // Hydrate [[wikilinks]] referenced in the prompt & extract embedded image attachments
    const hydratedNotes = settings.autoHydrateWikilinks
      ? await this.hydrateWikilinks(
          trigger.prompt,
          sourcePath,
          settings.maxHydratedCharsPerNote,
          settings.maxHydratedTotalChars
        )
      : [];
    const imageAttachments = await this.extractImageAttachments(
      trigger.prompt,
      sourcePath
    );

    // Also hydrate any embedded reply right above a relay-back checkbox
    if (trigger.relayBackToHandle && trigger.contextSnippet) {
      const embedNotes = await this.hydrateWikilinks(
        trigger.contextSnippet,
        sourcePath,
        settings.maxHydratedCharsPerNote,
        settings.maxHydratedTotalChars
      );
      for (const n of embedNotes) {
        if (!hydratedNotes.some((x) => x.link === n.link)) {
          hydratedNotes.push(n);
        }
      }
    }

    // For Thread / Room draft-gate triggers targeting this doc, immediately commit the user turn
    // (`### Txxx · @me`) and open a fresh blank `---` + `## @me` draft zone right underneath so
    // the user can immediately compose mid-turn Steering (including pasted images & [[wikilinks]]).
    const isDirectThreadDraft =
      isSourceThread &&
      trigger.kind === "draft-gate" &&
      Boolean(sourceOwnerHandle) &&
      trigger.targets.some(
        (t) => t.toLowerCase() === sourceOwnerHandle!.toLowerCase()
      );
    const isDirectRoomDraft = isSourceRoom && trigger.kind === "draft-gate";
    const defaultNextTarget = isDirectRoomDraft
      ? Array.isArray(sourceMeta.participants) &&
        sourceMeta.participants.length > 0
        ? sourceMeta.participants.map((p) => `@${p}`).join(" ")
        : trigger.targets.map((t) => `@${t}`).join(" ")
      : sourceOwnerHandle
        ? `@${sourceOwnerHandle}`
        : trigger.targets.map((t) => `@${t}`).join(" ");

    let committedTurnSeq: number | undefined;
    if (isDirectThreadDraft || isDirectRoomDraft) {
      await this.vault.process(sourcePath, (doc) => {
        const res = commitUserTurnAndResetDraft({
          markdown: doc,
          userPrompt: trigger.prompt,
          senderHandle: trigger.senderHandle,
          nextDefaultTarget: defaultNextTarget,
          receiptKey: trigger.receiptKey,
          hop: trigger.hop,
        });
        committedTurnSeq = res.turnSeq;
        return res.updatedMarkdown;
      });
      this.hooks.onDocumentCommitted?.(sourcePath, "user");
    } else if (isSourceThread || isSourceRoom) {
      await this.vault.process(sourcePath, (doc) =>
        updateFrontmatter(doc, { status: "running", updated: formatTimestamp() })
      );
    }

    const embedsToInsert: string[] = [];
    const autoRelaysToFollow: Array<{
      target: string;
      prompt: string;
      destination?: string;
      fromHandle: string;
      hop: number;
    }> = [];
    let anyWaitingApproval = false;
    let lastError: string | null = null;

    // Execute each target handle owned by this host (supports multi-target like `@架构师 @审查官`)
    for (let tIdx = 0; tIdx < ownedTargets.length; tIdx++) {
      const { rawTarget, backfillHost } = ownedTargets[tIdx];
      if (this.contacts.isConflicted(rawTarget)) {
        lastError = `通讯录存在重名冲突 @${rawTarget}，请先修正重复的 handle 字段。`;
        continue;
      }

      const contact = this.contacts.resolve(rawTarget);
      if (!contact) {
        lastError = `通讯录中未找到 @${rawTarget}。`;
        continue;
      }

      const adapter = this.adapters[contact.provider];
      if (!adapter) {
        lastError = `未注册平台适配器：${contact.provider}`;
        continue;
      }
      const runKey =
        ownedTargets.length === 1
          ? trigger.receiptKey
          : `${trigger.receiptKey}:${rawTarget}`;
      const abortController = new AbortController();

      const runState: ActiveRunState = {
        filePath: sourcePath,
        receiptKey: runKey,
        targetHandle: contact.handle,
        provider: contact.provider,
        startedAt: Date.now(),
        stage: "starting",
        statusText: t("notice.connecting", {
          handle: contact.handle,
          provider: contact.provider,
        }),
        abortController,
        turnSeq: committedTurnSeq,
        steers: [],
      };
      this.activeRuns.set(runKey, runState);
      this.notifyActiveRuns();

      try {
        // Prepare optional fork seed if this contact was imported from Antigravity Desktop App
        // OR claimed onto a new host (`forked_from` set with empty `thread_id`).
        let forkSeedContext: string | undefined;
        const needsMarkdownSeed =
          (contact.provider === "agy" && contact.appSource === "desktop-app") ||
          (!contact.threadId && Boolean(contact.forkedFrom));
        if (
          needsMarkdownSeed &&
          contact.filePath &&
          (await this.vault.exists(contact.filePath))
        ) {
          const hist = await this.vault.read(contact.filePath);
          forkSeedContext = buildForkSeedExcerpt(hist, 8000);
        }

        // Determine if target is the owner of this very thread file
        const isSameThreadDoc =
          isSourceThread &&
          !contact.isBuiltin &&
          contact.filePath === sourcePath &&
          trigger.kind === "draft-gate";

        const isInlineOrDelegation = !isSameThreadDoc && !isSourceRoom;

        const envelope = buildAgentEnvelope({
          userPrompt: trigger.prompt,
          senderHandle: trigger.senderHandle,
          targetHandle: contact.handle,
          sourcePath,
          currentHeading: trigger.currentHeading,
          contextSnippet: trigger.contextSnippet,
          hydratedNotes,
          contactsRoster: this.contacts.listAll(false),
          isInlineMention: isInlineOrDelegation,
          hop: trigger.hop,
          maxHops:
            typeof sourceMeta.max_hops === "number"
              ? sourceMeta.max_hops
              : settings.defaultAutoRelayMaxHops,
          forkSeedContext,
          artifactsDir: settings.artifactsFolder
            ? `${settings.artifactsFolder.replace(/\/+$/, "")}/${contact.handle}`
            : undefined,
        });

        const permissionMode =
          trigger.kind === "draft-gate"
            ? settings.defaultThreadPermission
            : settings.inlineMentionPermission;

        const model =
          contact.provider === "codex"
            ? settings.codexModel || undefined
            : contact.provider === "agy"
              ? settings.agyModel || undefined
              : contact.provider === "claude"
                ? settings.claudeModel || undefined
                : settings.workbuddyModel || undefined;

        const result = await adapter.sendTurn({
          threadId:
            contact.provider === "agy" && contact.appSource === "desktop-app"
              ? undefined
              : contact.threadId || undefined,
          prompt: envelope,
          cwd: this.vault.getVaultRootPath(),
          vaultPath: this.vault.getVaultRootPath(),
          permissionMode,
          model,
          images: imageAttachments,
          appSource: contact.appSource,
          forkSeedContext,
          signal: abortController.signal,
          onSteerReady: (controller) => {
            runState.steerController = controller;
            this.notifyActiveRuns();
          },
          onProgress: (ev) => {
            runState.stage = ev.stage;
            runState.statusText = ev.message;
            this.notifyActiveRuns();
          },
        });

        const hydratedPaths = [
          ...hydratedNotes.map(
            (n) => `${n.filePath}${n.heading ? `#${n.heading}` : ""}`
          ),
          ...imageAttachments.map((img) => `🖼 ${img.filePath}`),
        ];

        // Inspect agent reply for cross-agent delegation lines `- [ ] @Peer ...`
        const pendingRelays = extractPendingRelayRequests(
          result.replyText,
          this.contacts.getKnownHandlesSet()
        ).filter(
          (r) =>
            !r.targets.every(
              (t) => t.toLowerCase() === contact.handle.toLowerCase()
            )
        );

        const relayMode = sourceMeta.relay_mode ?? "human-gated";
        const maxHops =
          typeof sourceMeta.max_hops === "number"
            ? sourceMeta.max_hops
            : settings.defaultAutoRelayMaxHops;
        const allowList = new Set(
          (
            (Array.isArray(sourceMeta.relay_allow) &&
            sourceMeta.relay_allow.length > 0
              ? sourceMeta.relay_allow
              : sourceMeta.participants) ?? []
          ).map((h) => String(h).toLowerCase())
        );

        if (pendingRelays.length > 0) {
          for (const pr of pendingRelays) {
            for (const nextTarget of pr.targets) {
              const nextHop = trigger.hop + 1;
              const canAutoRelay =
                relayMode === "auto-bounded" &&
                nextHop <= maxHops &&
                (allowList.size === 0 || allowList.has(nextTarget.toLowerCase()));
              if (canAutoRelay) {
                autoRelaysToFollow.push({
                  target: nextTarget,
                  prompt: pr.prompt,
                  destination: pr.destination,
                  fromHandle: `@${contact.handle}`,
                  hop: nextHop,
                });
              } else {
                anyWaitingApproval = true;
              }
            }
          }
        }

        const isActive = this.vault.getActiveFilePath() === sourcePath;
        const finalDocStatus = anyWaitingApproval
          ? "waiting"
          : isActive
            ? "idle"
            : "unread";

        // Ensure any in-flight mid-turn Steering commit finishes writing BEFORE we append the reply
        // so chronological order is strictly: user turn -> steer(s) -> agent reply -> fresh draft zone.
        if (runState.pendingSteerPromise) {
          await runState.pendingSteerPromise;
        }

        // Commit the reply according to where the trigger happened
        if (isSameThreadDoc) {
          // Case 1: Draft gate inside this Agent's own Thread .md
          // User turn & any mid-turn steers were already committed in chronological order;
          // insert assistant reply strictly BEFORE the bottom `---` + `## @me` draft zone!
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
                newThreadId: result.threadId,
                forkedFrom:
                  contact.appSource === "desktop-app"
                    ? contact.threadId
                    : result.forkedFrom,
                host: backfillHost ? device.hostName : undefined,
                hostId: backfillHost ? device.hostId : undefined,
                newStatus: finalDocStatus,
                nextDefaultTarget: `@${contact.handle}`,
              });
              savedHeading = committed.assistantHeading;
              return committed.updatedMarkdown;
            }
            const replaceDraft = tIdx === ownedTargets.length - 1;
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
              steers: runState.steers,
              hop: trigger.hop,
              receiptKey: trigger.receiptKey,
              turnId: result.turnId,
              newThreadId: result.threadId,
              forkedFrom:
                contact.appSource === "desktop-app"
                  ? contact.threadId
                  : result.forkedFrom,
              host: backfillHost ? device.hostName : undefined,
              hostId: backfillHost ? device.hostId : undefined,
              newStatus: finalDocStatus,
              replaceDraftZone: replaceDraft,
              nextDefaultTarget: `@${contact.handle}`,
            });
            savedHeading = committed.assistantHeading;
            return committed.updatedMarkdown;
          });
          this.hooks.onDocumentCommitted?.(sourcePath, "reply");

          if (destSpec) {
            await this.writeDestinationEmbed(
              destSpec,
              sourcePath,
              buildSectionEmbed(sourcePath, savedHeading)
            );
          }

          if (finalDocStatus === "unread" || finalDocStatus === "waiting") {
            await this.pushInboxNotice({
              uid: hashReceipt("reply", sourcePath, savedHeading),
              title:
                finalDocStatus === "waiting"
                  ? `待放行 · @${contact.handle} 请求跨 Agent 协作`
                  : `@${contact.handle} 已回复`,
              targetPath: sourcePath,
              targetHeading: savedHeading,
            });
          }
        } else if (isSourceRoom && trigger.kind === "draft-gate") {
          // Case 2: Draft gate inside a Shared Multi-Agent Room .md
          const roomTargets = defaultNextTarget;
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
                newStatus: finalDocStatus,
                nextDefaultTarget: roomTargets,
              });
              savedHeading = committed.assistantHeading;
              return committed.updatedMarkdown;
            }
            const replaceDraft = tIdx === trigger.targets.length - 1;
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
              steers: runState.steers,
              hop: trigger.hop,
              receiptKey: trigger.receiptKey,
              turnId: result.turnId,
              newStatus: finalDocStatus,
              replaceDraftZone: replaceDraft,
              nextDefaultTarget: roomTargets,
            });
            savedHeading = committed.assistantHeading;
            return committed.updatedMarkdown;
          });

          // Also keep the named contact's own Thread ID updated if newly created
          if (!contact.isBuiltin && contact.filePath && result.threadId && !contact.threadId) {
            await this.vault.process(contact.filePath, (doc) =>
              updateFrontmatter(doc, { thread_id: result.threadId, updated: formatTimestamp() })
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
            await this.pushInboxNotice({
              uid: hashReceipt("room", sourcePath, savedHeading),
              title:
                finalDocStatus === "waiting"
                  ? `讨论室待放行 · @${contact.handle}`
                  : `讨论室新回复 · @${contact.handle}`,
              targetPath: sourcePath,
              targetHeading: savedHeading,
            });
          }
        } else {
          // Case 3: Inline @handle mention in ANY note, OR cross-agent delegation from another Thread/Room!
          // Append full Q&A turn into the target Agent's canonical Thread .md,
          // then insert a native `![[Threads/<handle>#Txxx ...]]` embed back in place (or at -> [[dest]]).
          const targetThreadPath = await this.ensureCanonicalThreadFile(
            contact,
            result.threadId
          );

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
              steers: runState.steers,
              hop: trigger.hop,
              receiptKey: trigger.receiptKey,
              turnId: result.turnId,
              newThreadId: result.threadId,
              forkedFrom:
                contact.appSource === "desktop-app"
                  ? contact.threadId
                  : result.forkedFrom,
              host: backfillHost ? device.hostName : undefined,
              hostId: backfillHost ? device.hostId : undefined,
              newStatus: "idle",
              replaceDraftZone: false,
            });
            savedHeading = committed.assistantHeading;
            return committed.updatedMarkdown;
          });

          const embedLine = buildSectionEmbed(targetThreadPath, savedHeading);
          if (destSpec) {
            await this.writeDestinationEmbed(destSpec, sourcePath, embedLine);
          } else {
            embedsToInsert.push(embedLine);
          }

          await this.pushInboxNotice({
            uid: hashReceipt("mention", sourcePath, targetThreadPath, savedHeading),
            title: `@${contact.handle} 已回复 · ${trigger.prompt.slice(0, 24)}`,
            targetPath: targetThreadPath,
            targetHeading: savedHeading,
            sourcePath,
          });
        }

        // Refresh contact cache from disk
        const refreshedPath =
          !contact.isBuiltin && contact.filePath ? contact.filePath : sourcePath;
        if (await this.vault.exists(refreshedPath)) {
          this.contacts.upsertFromDocument(
            refreshedPath,
            await this.vault.read(refreshedPath)
          );
          this.hooks.onRegistryUpdated?.();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = `@${contact.handle} (${contact.provider}): ${msg}`;
      } finally {
        this.activeRuns.delete(runKey);
        this.notifyActiveRuns();
      }
    }

    // If this was an inline mention or cross-agent delegation, stamp the source line & embed replies
    if (
      trigger.kind !== "draft-gate" ||
      (!isSourceThread && !isSourceRoom) ||
      (isSourceThread &&
        sourceOwnerHandle &&
        !trigger.targets.some(
          (t) => t.toLowerCase() === sourceOwnerHandle.toLowerCase()
        ))
    ) {
      if (embedsToInsert.length > 0) {
        // When delegating from Thread A to Agent B, offer a 1-tap checkbox to relay reply back to Agent A
        const relayBackHandle =
          isSourceThread &&
          sourceOwnerHandle &&
          !trigger.targets.some(
            (t) => t.toLowerCase() === sourceOwnerHandle.toLowerCase()
          )
            ? sourceOwnerHandle
            : undefined;

        await this.vault.process(sourcePath, (latest) => {
          const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
          if (idx === -1) return latest;
          let next = markInlineLineAndEmbed(
            latest,
            idx,
            trigger.receiptKey,
            embedsToInsert.join("\n\n"),
            relayBackHandle
          );
          if (isSourceThread || isSourceRoom) {
            next = updateFrontmatter(next, {
              status: anyWaitingApproval ? "waiting" : "idle",
              updated: formatTimestamp(),
            });
          }
          return next;
        });
      } else if (destSpec && !lastError) {
        // Destination embed succeeded; still stamp the source line as done
        await this.vault.process(sourcePath, (latest) => {
          const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
          if (idx === -1) return latest;
          const lines = latest.split(/\r?\n/);
          lines[idx] = `${lines[idx]} %% ap:done=${trigger.receiptKey} %%`;
          return lines.join("\n");
        });
      }
    }

    if (lastError) {
      await this.receipts.markError(trigger.receiptKey, lastError);
      await this.vault.process(sourcePath, (latest) => {
        let next = latest;
        if (committedTurnSeq !== undefined) {
          next = appendErrorBeforeDraftZone(latest, lastError!, defaultNextTarget);
        } else {
          const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
          next =
            idx !== -1
              ? appendErrorAfterLine(
                  latest,
                  idx,
                  trigger.receiptKey,
                  lastError!,
                  trigger.kind === "draft-gate"
                )
              : latest;
        }
        if (isSourceThread || isSourceRoom) {
          next = updateFrontmatter(next, {
            status: "error",
            updated: formatTimestamp(),
          });
        }
        return next;
      });
      this.hooks.onDocumentCommitted?.(sourcePath, "error");
      await this.pushInboxNotice({
        uid: hashReceipt("error", sourcePath, trigger.receiptKey),
        title: `执行失败 · ${lastError.slice(0, 32)}`,
        targetPath: sourcePath,
      });
      this.hooks.onNotice?.(t("notice.runFailed", { error: lastError }));
      return false;
    }

    await this.receipts.markDone(trigger.receiptKey);

    // Execute bounded automatic cross-agent relays if explicitly enabled on this document
    for (const autoRelay of autoRelaysToFollow) {
      const latestContent = await this.vault.read(sourcePath);
      const relayLines = latestContent.split(/\r?\n/);
      // Find the unchecked line emitted by Agent A
      const lineIdx = relayLines.findIndex(
        (ln) =>
          ln.includes(`@${autoRelay.target}`) &&
          ln.includes(autoRelay.prompt.slice(0, Math.min(20, autoRelay.prompt.length))) &&
          /^\s*[-*]\s+\[ \]/.test(ln)
      );
      if (lineIdx !== -1) {
        await this.vault.process(sourcePath, (doc) => {
          const ls = doc.split(/\r?\n/);
          ls[lineIdx] = ls[lineIdx].replace(/\[ \]/, "[x]");
          return ls.join("\n");
        });
      }
      const nextTrigger: ParsedTrigger = {
        kind: "auto-relay",
        lineIndex: lineIdx !== -1 ? lineIdx : relayLines.length - 1,
        rawLine: lineIdx !== -1 ? relayLines[lineIdx].replace(/\[ \]/, "[x]") : "",
        targets: [autoRelay.target],
        prompt: autoRelay.prompt,
        destination: autoRelay.destination,
        contextSnippet: latestContent.slice(-1600),
        currentHeading: `Relay Hop ${autoRelay.hop}`,
        senderHandle: autoRelay.fromHandle,
        hop: autoRelay.hop,
        receiptKey: hashReceipt(
          "auto-relay",
          sourcePath,
          autoRelay.fromHandle,
          autoRelay.target,
          autoRelay.hop,
          autoRelay.prompt
        ),
      };
      await this.dispatchTrigger(sourcePath, nextTrigger);
    }

    return true;
  }

  private async ensureCanonicalThreadFile(
    contact: AgentContact,
    resolvedThreadId: string
  ): Promise<string> {
    if (!contact.isBuiltin && contact.filePath && (await this.vault.exists(contact.filePath))) {
      return contact.filePath;
    }

    const settings = this.getSettings();
    await this.vault.ensureFolder(settings.threadsFolder);
    const defaultName = contact.isBuiltin
      ? `${
          contact.provider === "codex"
            ? "Codex"
            : contact.provider === "agy"
              ? "Antigravity"
              : contact.provider === "claude"
                ? "Claude Code"
                : "WorkBuddy"
        } Quick Replies`
      : contact.handle;
    const targetPath = `${settings.threadsFolder}/${defaultName}.md`;

    if (!(await this.vault.exists(targetPath))) {
      const device = this.device();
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
    destSpec: { path: string; heading?: string },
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

  async pushInboxNotice(opts: {
    uid: string;
    title: string;
    targetPath: string;
    targetHeading?: string;
    sourcePath?: string;
  }): Promise<void> {
    const settings = this.getSettings();
    const inboxDir = settings.inboxPath.includes("/")
      ? settings.inboxPath.slice(0, settings.inboxPath.lastIndexOf("/"))
      : "";
    if (inboxDir) {
      await this.vault.ensureFolder(inboxDir);
    }
    if (!(await this.vault.exists(settings.inboxPath))) {
      await this.vault.create(
        settings.inboxPath,
        renderInitialInbox(settings.basePath)
      );
    }
    await this.vault.process(settings.inboxPath, (doc) =>
      prependInboxNotice(doc, opts)
    );
  }

  private async hydrateWikilinks(
    text: string,
    sourcePath: string,
    maxPerNote: number,
    maxTotal: number
  ): Promise<HydratedNote[]> {
    const refs = extractWikilinks(text);
    const hydrated: HydratedNote[] = [];
    let totalChars = 0;

    for (const ref of refs) {
      if (totalChars >= maxTotal) break;
      const targetPath = await this.vault.resolveLinkPath(ref.path, sourcePath);
      if (!targetPath || targetPath === sourcePath) continue;
      if (!targetPath.endsWith(".md")) continue;
      if (!(await this.vault.exists(targetPath))) continue;

      let raw = await this.vault.read(targetPath);
      if (ref.heading) {
        const sec = extractHeadingSection(raw, ref.heading);
        if (sec) raw = sec;
      }

      const budget = Math.min(maxPerNote, maxTotal - totalChars);
      const truncated = raw.length > budget;
      const content = truncated ? raw.slice(0, budget) + "\n...(truncated)" : raw;
      totalChars += content.length;

      hydrated.push({
        link: ref.raw,
        filePath: targetPath,
        heading: ref.heading,
        content,
        truncated,
      });
    }
    return hydrated;
  }

  private async extractImageAttachments(
    text: string,
    sourcePath: string
  ): Promise<ImageAttachment[]> {
    const MIME_BY_EXT: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
      ".heic": "image/heic",
    };

    const candidatePaths: Array<{ link: string; rawPath: string }> = [];
    // 1. Obsidian wikilink embeds: ![[Pasted image ....png]] or [[img.jpg]]
    for (const ref of extractWikilinks(text)) {
      candidatePaths.push({ link: ref.raw, rawPath: ref.path });
    }
    // 2. Standard Markdown images: ![alt](path/to/image.png)
    const mdImgRe = /!\[[^\]]*\]\(([^)\s]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdImgRe.exec(text)) !== null) {
      let decoded = m[1];
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // keep original
      }
      candidatePaths.push({ link: m[0], rawPath: decoded });
    }

    const attachments: ImageAttachment[] = [];
    const seen = new Set<string>();
    const vaultRoot = this.vault.getVaultRootPath();

    for (const item of candidatePaths) {
      if (attachments.length >= 6) break;
      const ext = getLowerExtname(item.rawPath);
      const mimeType = MIME_BY_EXT[ext];
      if (!mimeType) continue;

      const resolved =
        (await this.vault.resolveLinkPath(item.rawPath, sourcePath)) ??
        ((await this.vault.exists(item.rawPath)) ? item.rawPath : null);
      if (!resolved || seen.has(resolved)) continue;
      seen.add(resolved);

      attachments.push({
        link: item.link,
        filePath: resolved,
        absPath: joinVaultFsPath(vaultRoot, resolved),
        mimeType,
      });
    }
    return attachments;
  }

  private notifyActiveRuns(): void {
    this.hooks.onActiveRunsChange?.(this.getActiveRuns());
  }

  private async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(filePath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.fileLocks.set(filePath, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.fileLocks.get(filePath) === chained) {
        this.fileLocks.delete(filePath);
      }
    }
  }
}

function parseDestinationSpec(raw: string): { path: string; heading?: string } {
  const hashIdx = raw.indexOf("#");
  if (hashIdx === -1) return { path: raw.trim() };
  return {
    path: raw.slice(0, hashIdx).trim(),
    heading: raw.slice(hashIdx + 1).trim() || undefined,
  };
}

function locateLineIndex(
  markdown: string,
  expectedIndex: number,
  expectedLine: string
): number {
  const lines = markdown.split(/\r?\n/);
  if (
    expectedIndex >= 0 &&
    expectedIndex < lines.length &&
    lines[expectedIndex] === expectedLine
  ) {
    return expectedIndex;
  }
  const exact = lines.indexOf(expectedLine);
  return exact;
}

function buildForkSeedExcerpt(threadMarkdown: string, maxChars: number): string {
  const { body } = splitFrontmatter(threadMarkdown);
  const trimmed = body.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return "...(earlier turns omitted)...\n\n" + trimmed.slice(-maxChars);
}

function getLowerExtname(rawPath: string): string {
  const clean = rawPath.split(/[?#]/)[0];
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function joinVaultFsPath(vaultRoot: string, relPath: string): string {
  if (!vaultRoot) return relPath;
  const sep = vaultRoot.includes("\\") && !vaultRoot.includes("/") ? "\\" : "/";
  const cleanRoot = vaultRoot.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "").replace(/\//g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

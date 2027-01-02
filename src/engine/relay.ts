import {
  AgentAdapter,
  AgentPostSettings,
  LocalDeviceConfig,
  ParsedTrigger,
  ProviderId,
  SteerMode,
  SteerRecord,
  ThreadStatus,
  VaultBridge,
} from "../types";
import { splitFrontmatter, updateFrontmatter } from "../protocol/frontmatter";
import {
  extractExplicitRoomMentions,
  extractHandles,
  extractPendingRelayRequests,
  findDraftZone,
  hashReceipt,
  scanTriggers,
} from "../protocol/markdown";
import {
  appendErrorAfterLine,
  appendErrorBeforeDraftZone,
  commitSteerTurnAndResetDraft,
  commitUserTurnAndResetDraft,
  ensureTrailingDraftZone,
  formatTimestamp,
  markInlineLineAndEmbed,
} from "../protocol/formatter";
import {
  buildAgentEnvelope,
  computeEnvelopeBootstrapHash,
  EnvelopeMode,
  isSilentRoomReply,
} from "../protocol/envelope";
import { getProviderModel } from "../protocol/providers";
import { ContactsRegistry } from "../registry/contacts";
import { t } from "../i18n";
import { ReceiptStore } from "../registry/receipts";
import {
  createDefaultLocalDeviceConfig,
  evaluateHostOwnership,
} from "../registry/device";
import {
  stripExecutionTrace,
  buildForkSeedExcerpt,
  extractImageAttachments,
  extractMissedRoomContext,
  hydrateWikilinks,
} from "./contextHydrator";
import { InboxNoticeInput, InboxService } from "./inboxService";
import { parseDestinationSpec, ReplyWriter } from "./replyWriter";
import { ActiveRunState, RunQuery, RunRegistry } from "./runRegistry";

export type { ActiveRunState } from "./runRegistry";

export interface RelayEventHooks {
  /** Fired on structural run lifecycle changes (start / end / steerReady). */
  onActiveRunsChange?: (runs: ActiveRunState[]) => void;
  /** Fired on high-frequency progress text/tool ticks (avoids full CM6/Explorer rebuilds). */
  onRunProgress?: (run: ActiveRunState) => void;
  onNotice?: (message: string) => void;
  onRegistryUpdated?: () => void;
  onDocumentCommitted?: (
    filePath: string,
    reason: "user" | "steer" | "reply" | "error"
  ) => void;
}

interface ResolvedLocalTarget {
  rawTarget: string;
  backfillHost: boolean;
}

/**
 * Core isomorphic Relay engine:
 * Coordinates trigger scanning, host ownership, receipt lifecycle, mid-turn Steering,
 * CLI turn execution, and cross-agent relays through VaultBridge atomic operations.
 */
export class RelayEngine implements RunQuery {
  private fileLocks = new Map<string, Promise<void>>();
  private defaultDevice: LocalDeviceConfig = createDefaultLocalDeviceConfig();
  readonly runs: RunRegistry;
  readonly inbox: InboxService;
  private replyWriter: ReplyWriter;

  constructor(
    private vault: VaultBridge,
    private contacts: ContactsRegistry,
    private receipts: ReceiptStore,
    private adapters: Partial<Record<ProviderId, AgentAdapter>>,
    private getSettings: () => AgentPostSettings,
    private hooks: RelayEventHooks = {},
    private getDeviceConfig?: () => LocalDeviceConfig,
    inboxService?: InboxService,
    runRegistry?: RunRegistry
  ) {
    this.runs =
      runRegistry ??
      new RunRegistry((runs) => this.hooks.onActiveRunsChange?.(runs));
    this.inbox =
      inboxService ?? new InboxService(vault, contacts, getSettings);
    this.replyWriter = new ReplyWriter(vault, contacts, this.inbox, getSettings);
  }

  private device(): LocalDeviceConfig {
    return this.getDeviceConfig ? this.getDeviceConfig() : this.defaultDevice;
  }

  getActiveRuns(): ActiveRunState[] {
    return this.runs.getActiveRuns();
  }

  getActiveRunForFile(filePath: string): ActiveRunState | undefined {
    return this.runs.getActiveRunForFile(filePath);
  }

  getActiveRunAffectingFile(filePath: string): ActiveRunState | undefined {
    return this.runs.getActiveRunAffectingFile(filePath);
  }

  getActiveRunsAffectingFile(filePath: string): ActiveRunState[] {
    return this.runs.getActiveRunsAffectingFile(filePath);
  }

  isTargetBusy(filePath: string, threadId?: string): boolean {
    return this.runs.isTargetBusy(filePath, threadId);
  }

  cancelRun(receiptKey: string): boolean {
    return this.runs.cancelRun(receiptKey);
  }

  cancelAllRunsForFile(filePath: string): number {
    return this.runs.cancelAllRunsForFile(filePath);
  }

  async pushInboxNotice(opts: InboxNoticeInput): Promise<void> {
    await this.inbox.pushNotice(opts);
  }

  /**
   * Injects a mid-turn steering instruction into the currently active run for `filePath`
   * without blocking on the file's scan lock.
   */
  async steerFile(
    filePath: string,
    rawText: string,
    commitDraft?: {
      nextDefaultTarget: string;
      expectedGateTarget?: string;
      receiptKey?: string;
      senderHandle?: string;
      expectedRun?: ActiveRunState;
    }
  ): Promise<{ ok: boolean; mode?: SteerMode; error?: string }> {
    const text = rawText.trim();
    if (!text) {
      return { ok: false, error: "纠偏内容不能为空" };
    }

    const run = commitDraft?.expectedRun
      ? this.runs.get(commitDraft.expectedRun.receiptKey)
      : this.runs.getActiveRunAffectingFile(filePath);
    if (!run || (commitDraft?.expectedRun && commitDraft.expectedRun !== run)) {
      return { ok: false, error: "当前文档没有正在运行的 Agent 任务" };
    }

    // Wait briefly if the adapter is still completing its initial 1–2s handshake
    if (!run.steerController) {
      const deadline = Date.now() + 5000;
      while (!run.steerController && Date.now() < deadline) {
        if (!this.runs.has(run.receiptKey)) {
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
      ? await hydrateWikilinks(
          this.vault,
          text,
          filePath,
          settings.maxHydratedCharsPerNote,
          settings.maxHydratedTotalChars
        )
      : [];
    const steerImages = await extractImageAttachments(
      this.vault,
      text,
      filePath
    );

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

    if (run.abortController.signal.aborted || this.runs.get(run.receiptKey) !== run) {
      return { ok: false, error: "Agent 任务已结束" };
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
        await this.vault.process(filePath, (latest) => {
          const liveDraft = findDraftZone(latest);
          const expectedGate =
            commitDraft.expectedGateTarget ?? commitDraft.nextDefaultTarget;
          const liveGate = liveDraft
            ? liveDraft.targets.map((h) => "@" + h).join(" ")
            : "";
          const shouldResetDraft = Boolean(
            liveDraft &&
              liveDraft.checked &&
              liveGate === expectedGate &&
              liveDraft.draftText.trim() === text.trim()
          );
          return commitSteerTurnAndResetDraft({
            markdown: latest,
            turnSeq: run.filePath === filePath ? run.turnSeq ?? 1 : undefined,
            steerIndex: run.steers.length,
            steerText: text,
            senderHandle: commitDraft.senderHandle ?? "@me",
            mode: res.mode,
            nextDefaultTarget: commitDraft.nextDefaultTarget,
            replaceDraftZone: shouldResetDraft,
            receiptKey: commitDraft.receiptKey,
            timestamp: ts,
          });
        });
        this.hooks.onDocumentCommitted?.(filePath, "steer");
      }

      this.emitProgress(run);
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
      }).filter((tr) => !this.receipts.hasProcessedOrRunning(tr.receiptKey));
    });

    let dispatched = 0;
    for (const trigger of triggers) {
      if (this.receipts.hasProcessedOrRunning(trigger.receiptKey)) continue;

      // Route confirmed bottom `## @me` drafts on an active file straight to mid-turn Steering
      // Match across ALL active runs for `filePath` so steering the 2nd concurrent Room member works cleanly!
      if (trigger.kind === "draft-gate") {
        const activeRuns = this.runs.getActiveRunsAffectingFile(filePath);
        const matchingRun = activeRuns.find((run) =>
          trigger.targets.some(
            (tgt) => tgt.toLowerCase() === run.targetHandle.toLowerCase()
          )
        );
        if (matchingRun) {
          const steered = await this.dispatchDraftSteer(
            filePath,
            trigger,
            matchingRun
          );
          if (steered) dispatched++;
          continue;
        }
      }

      const ok = await this.dispatchTrigger(filePath, trigger);
      if (ok) dispatched++;
    }
    return dispatched;
  }

  /**
   * Scans the entire Vault (e.g., on desktop startup after mobile iCloud sync).
   */
  async processAllPendingFiles(opts?: { skipRebuild?: boolean }): Promise<number> {
    const settings = this.getSettings();
    if (settings.paused) return 0;
    if (this.device().role === "client") return 0;
    if (!opts?.skipRebuild) {
      await this.contacts.rebuildFromVault(this.vault);
    }
    const files = await this.vault.listMarkdownFiles();
    let total = 0;
    for (const f of files) {
      if (f.path === settings.inboxPath || f.size > 2_000_000) continue;
      total += await this.processFile(f.path);
    }
    return total;
  }

  private async dispatchDraftSteer(
    filePath: string,
    trigger: ParsedTrigger,
    expectedRun: ActiveRunState
  ): Promise<boolean> {
    const claimed = await this.receipts.claim(
      trigger.receiptKey,
      filePath,
      trigger.targets
    );
    if (!claimed) return false;

    try {
      // Preserve the actual bottom gate targets on disk (e.g. `@Alpha @Beta @Gamma` in a Room)
      // even when `trigger.targets` was narrowed by an explicit `@Alpha` mention in the draft body.
      const gateHandles = trigger.rawLine ? extractHandles(trigger.rawLine) : [];
      const gateTarget =
        gateHandles.length > 0
          ? gateHandles.map((h) => `@${h}`).join(" ")
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ");
      const res = await this.steerFile(filePath, trigger.prompt, {
        expectedRun,
        nextDefaultTarget: gateTarget,
        expectedGateTarget: gateTarget,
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
        return true;
      }

      await this.receipts.markError(
        trigger.receiptKey,
        res.error ?? "steer failed"
      );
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
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.receipts.markError(trigger.receiptKey, msg);
      throw err;
    }
  }

  private async resolveOwnedTargets(
    trigger: ParsedTrigger
  ): Promise<{ ownedTargets: ResolvedLocalTarget[]; skippedByHost: boolean }> {
    const settings = this.getSettings();
    const device = this.device();
    const ownedTargets: ResolvedLocalTarget[] = [];
    let skippedByHost = false;

    for (const rawTarget of trigger.targets) {
      if (this.contacts.isConflicted(rawTarget)) {
        ownedTargets.push({ rawTarget, backfillHost: false });
        continue;
      }
      const contact = this.contacts.resolve(rawTarget);
      if (!contact) {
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

    return { ownedTargets, skippedByHost };
  }

  /**
   * Dispatches a single confirmed trigger to one or more target @handles owned by THIS host.
   */
  private async dispatchTrigger(
    sourcePath: string,
    trigger: ParsedTrigger,
    chain = new Set<string>()
  ): Promise<boolean> {
    const settings = this.getSettings();
    const device = this.device();
    if (device.role === "client" || settings.paused) return false;
    const configuredMaxHops = settings.defaultAutoRelayMaxHops;
    const hasConfiguredHopLimit =
      Number.isFinite(configuredMaxHops) && configuredMaxHops > 0;
    if (
      (trigger.kind === "auto-return" || trigger.kind === "auto-relay") &&
      (!settings.autoRelayEnabled ||
        (hasConfiguredHopLimit && trigger.hop > configuredMaxHops))
    ) {
      return false;
    }

    const { ownedTargets, skippedByHost } = await this.resolveOwnedTargets(trigger);
    if (ownedTargets.length === 0 && skippedByHost) {
      return false;
    }

    const claimed = await this.receipts.claim(
      trigger.receiptKey,
      sourcePath,
      trigger.targets
    );
    if (!claimed) return false;

    let receiptSettled = false;
    try {
      const sourceContent = await this.vault.read(sourcePath);
      const sourceMeta = splitFrontmatter(sourceContent).data;
      const isSourceThread = sourceMeta.type === "agent-thread";
      const isSourceRoom = sourceMeta.type === "agent-room";
      const sourceOwnerHandle =
        isSourceThread && typeof sourceMeta.handle === "string"
          ? sourceMeta.handle
          : undefined;

      const destSpec = trigger.destination
        ? parseDestinationSpec(trigger.destination)
        : undefined;

      const hydratedNotes = settings.autoHydrateWikilinks
        ? await hydrateWikilinks(
            this.vault,
            trigger.prompt,
            sourcePath,
            settings.maxHydratedCharsPerNote,
            settings.maxHydratedTotalChars
          )
        : [];
      const imageAttachments = await extractImageAttachments(
        this.vault,
        trigger.prompt,
        sourcePath
      );

      if (trigger.relayBackToHandle && trigger.contextSnippet) {
        const embedNotes = await hydrateWikilinks(
          this.vault,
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

      const isDirectThreadDraft =
        isSourceThread &&
        trigger.kind === "draft-gate" &&
        Boolean(sourceOwnerHandle) &&
        trigger.targets.some(
          (tgt) => tgt.toLowerCase() === sourceOwnerHandle!.toLowerCase()
        );
      const isDirectRoomDraft = isSourceRoom && trigger.kind === "draft-gate";
      const defaultNextTarget = isDirectRoomDraft
        ? Array.isArray(sourceMeta.participants) &&
          sourceMeta.participants.length > 0
          ? sourceMeta.participants.map((p) => `@${p}`).join(" ")
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ")
        : sourceOwnerHandle
          ? `@${sourceOwnerHandle}`
          : trigger.targets.map((tgt) => `@${tgt}`).join(" ");

      // Atomically re-validate and commit confirmed draft (P0-4):
      // if user unchecked or edited the draft between scan and commit, abort cleanly without clobbering it!
      let committedTurnSeq: number | undefined;
      if (isDirectThreadDraft || isDirectRoomDraft) {
        let draftStillValid = false;
        await this.vault.process(sourcePath, (doc) => {
          const liveDraft = findDraftZone(doc);
          if (
            !liveDraft ||
            !liveDraft.checked ||
            liveDraft.draftText !== trigger.prompt
          ) {
            return doc;
          }
          draftStillValid = true;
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

        if (!draftStillValid) {
          await this.receipts.clearKey(trigger.receiptKey);
          receiptSettled = true;
          return false;
        }
        this.hooks.onDocumentCommitted?.(sourcePath, "user");
      } else if (isSourceThread || isSourceRoom) {
        await this.vault.process(sourcePath, (doc) =>
          updateFrontmatter(doc, { status: "running", updated: formatTimestamp() })
        );
      }

      const embedsToInsert: string[] = [];
      const autoRelaysToFollow: Array<{
        target: string;
        origin: string;
        body: string;
        line?: string;
        anchor?: string;
        returning?: boolean;
        prompt: string;
        destination?: string;
        fromHandle: string;
        hop: number;
      }> = [];
      let anyWaitingApproval = false;
      let spokenRoomReplies = 0;
      let silentRoomReplies = 0;
      const errors: string[] = [];

      const explicitRoomMentions =
        isSourceRoom && trigger.kind === "draft-gate"
          ? extractExplicitRoomMentions(
              trigger.prompt,
              ownedTargets.map((o) => o.rawTarget)
            )
          : { targets: [], isBroadcastAll: false };

      // Run independent Room sessions concurrently, never two aliases of one session.
      let writes = Promise.resolve();
      const execute = async (tIdx: number): Promise<void> => {
        const { rawTarget, backfillHost } = ownedTargets[tIdx];
        if (this.contacts.isConflicted(rawTarget)) {
          errors.push(`通讯录存在重名冲突 @${rawTarget}，请先修正重复的 handle 字段。`);
          return;
        }

        const contact = this.contacts.resolve(rawTarget);
        if (!contact) {
          errors.push(`通讯录中未找到 @${rawTarget}。`);
          return;
        }

        const adapter = this.adapters[contact.provider];
        if (!adapter) {
          errors.push(`未注册平台适配器：${contact.provider}`);
          return;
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
          targetFilePath: !contact.isBuiltin ? contact.filePath : undefined,
          targetThreadId: contact.threadId || undefined,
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
        this.runs.register(runState);

        try {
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

          const isSameThreadDoc =
            isSourceThread &&
            !contact.isBuiltin &&
            contact.filePath === sourcePath &&
            trigger.kind === "draft-gate";

          const isInlineOrDelegation = !isSameThreadDoc && !isSourceRoom;
          const customArtifactsDir =
            contact.artifactsDir ||
            (isSameThreadDoc &&
            typeof sourceMeta.artifacts_dir === "string" &&
            sourceMeta.artifacts_dir.trim()
              ? sourceMeta.artifacts_dir.trim().replace(/^\/+|\/+$/g, "")
              : undefined);
          const effectiveArtifactsDir =
            customArtifactsDir ||
            (settings.artifactsFolder
              ? `${settings.artifactsFolder.replace(/\/+$/, "")}/${contact.handle}`
              : undefined);

          const expectedEnvelopeHash =
            computeEnvelopeBootstrapHash(effectiveArtifactsDir);
          const envelopeMode: EnvelopeMode = isSameThreadDoc
            ? !forkSeedContext &&
              trigger.senderHandle === "@me" &&
              (trigger.hop ?? 0) === 0 &&
              sourceMeta.envelope_hash === expectedEnvelopeHash
              ? "lean"
              : "bootstrap"
            : isSourceRoom
              ? "room"
              : "inline";

          const roomParticipants =
            isSourceRoom && Array.isArray(sourceMeta.participants)
              ? sourceMeta.participants.map((p) => String(p))
              : undefined;

          const allowSilent =
            isSourceRoom &&
            trigger.kind === "draft-gate" &&
            ownedTargets.length > 1 &&
            (explicitRoomMentions.isBroadcastAll ||
              !explicitRoomMentions.targets.some(
                (h) => h.toLowerCase() === contact.handle.toLowerCase()
              ));

          const roomTriggerReason = isSourceRoom
            ? trigger.kind === "auto-return"
              ? ("auto-return" as const)
              : trigger.kind === "auto-relay"
                ? ("peer-delegation" as const)
                : allowSilent
                  ? ("broadcast" as const)
                  : ("direct-mention" as const)
            : undefined;

          const roomMissedContext = isSourceRoom
            ? extractMissedRoomContext(
                await this.vault.read(sourcePath),
                contact.handle,
                committedTurnSeq,
                { excludeBody: trigger.contextSnippet }
              ) || undefined
            : undefined;

          const envelope = buildAgentEnvelope({
            userPrompt: trigger.prompt,
            senderHandle: trigger.senderHandle,
            targetHandle: contact.handle,
            targetRole: contact.description || undefined,
            sourcePath,
            currentHeading: trigger.currentHeading,
            contextSnippet: trigger.contextSnippet,
            hydratedNotes,
            contactsRoster: this.contacts.listAll(false),
            isInlineMention: isInlineOrDelegation,
            mode: envelopeMode,
            roomParticipants,
            roomTriggerReason,
            roomMissedContext,
            allowSilent,
            hop: trigger.hop,
            maxHops: settings.defaultAutoRelayMaxHops,
            forkSeedContext,
            artifactsDir: effectiveArtifactsDir,
          });

          const permissionMode =
            trigger.kind === "draft-gate"
              ? settings.defaultThreadPermission ?? settings.permissionMode
              : settings.inlineMentionPermission ?? settings.permissionMode;

          let result;
          try {
            result = await adapter.sendTurn({
              threadId:
                contact.provider === "agy" && contact.appSource === "desktop-app"
                  ? undefined
                  : contact.threadId || undefined,
              prompt: envelope,
              cwd: this.vault.getVaultRootPath(),
              vaultPath: this.vault.getVaultRootPath(),
              permissionMode,
              model: getProviderModel(settings, contact.provider),
              images: imageAttachments,
              appSource: contact.appSource,
              forkSeedContext,
              signal: abortController.signal,
              onSteerReady: (controller) => {
                runState.steerController = controller;
                this.emitProgress(runState);
              },
              onProgress: (ev) => {
                runState.stage = ev.stage;
                runState.statusText = ev.message;
                this.emitProgress(runState);
              },
            });
          } catch (sendErr) {
            const errText =
              sendErr instanceof Error ? sendErr.message : String(sendErr);
            const isCrossAppAgy =
              contact.provider === "agy" &&
              Boolean(contact.threadId) &&
              /belongs to another app|cannot be loaded or resumed here/i.test(
                errText
              );
            if (!isCrossAppAgy || abortController.signal.aborted) {
              throw sendErr;
            }

            // Self-heal Desktop-App-owned Antigravity sessions (even if mislabeled `app_source: cli`):
            // seed recent Markdown context and fork cleanly onto a new CLI ACP session.
            let retrySeed = forkSeedContext;
            if (
              !retrySeed &&
              contact.filePath &&
              (await this.vault.exists(contact.filePath))
            ) {
              const hist = await this.vault.read(contact.filePath);
              retrySeed = buildForkSeedExcerpt(hist, 8000);
            }
            const forkEnvelope = buildAgentEnvelope({
              userPrompt: trigger.prompt,
              senderHandle: trigger.senderHandle,
              targetHandle: contact.handle,
              targetRole: contact.description || undefined,
              sourcePath,
              currentHeading: trigger.currentHeading,
              contextSnippet: trigger.contextSnippet,
              hydratedNotes,
              contactsRoster: this.contacts.listAll(false),
              isInlineMention: isInlineOrDelegation,
              mode: isSameThreadDoc ? "bootstrap" : envelopeMode,
              roomParticipants,
              roomTriggerReason,
              roomMissedContext,
              allowSilent,
              hop: trigger.hop,
              maxHops: settings.defaultAutoRelayMaxHops,
              forkSeedContext: retrySeed,
              artifactsDir: effectiveArtifactsDir,
            });
            runState.statusText = `检测到 @${contact.handle} 为桌面端会话，正自动续建 CLI 会话...`;
            this.emitProgress(runState);

            result = await adapter.sendTurn({
              threadId: undefined,
              prompt: forkEnvelope,
              cwd: this.vault.getVaultRootPath(),
              vaultPath: this.vault.getVaultRootPath(),
              permissionMode,
              model: getProviderModel(settings, contact.provider),
              images: imageAttachments,
              appSource: "desktop-app",
              forkSeedContext: retrySeed,
              signal: abortController.signal,
              onSteerReady: (controller) => {
                runState.steerController = controller;
                this.emitProgress(runState);
              },
              onProgress: (ev) => {
                runState.stage = ev.stage;
                runState.statusText = ev.message;
                this.emitProgress(runState);
              },
            });
            result = {
              ...result,
              forkedFrom: contact.threadId,
            };
          }

          // Honor explicit `[AP_SILENT]` opt-out on Room broadcasts:
          // skip visible reply / Inbox notice / auto-relay, record a hidden read watermark instead.
          if (isSourceRoom && allowSilent && isSilentRoomReply(result.replyText)) {
            silentRoomReplies++;
            const silentWrite = writes.then(() =>
              this.replyWriter.commitRoomSilentRead({
                sourcePath,
                contact,
                result,
                turnSeq: committedTurnSeq,
                defaultNextTarget,
              })
            );
            writes = silentWrite.then(
              () => undefined,
              () => undefined
            );
            await silentWrite;

            const refreshedPath =
              !contact.isBuiltin && contact.filePath ? contact.filePath : sourcePath;
            if (await this.vault.exists(refreshedPath)) {
              this.contacts.upsertFromDocument(
                refreshedPath,
                await this.vault.read(refreshedPath)
              );
              this.hooks.onRegistryUpdated?.();
            }
            return;
          }

          const hydratedPaths = [
            ...hydratedNotes.map(
              (n) => `${n.filePath}${n.heading ? `#${n.heading}` : ""}`
            ),
            ...imageAttachments.map((img) => `🖼 ${img.filePath}`),
          ];

          // Evaluate cross-agent delegation lines `- [ ] @Peer ...`
          const pendingRelays = extractPendingRelayRequests(
            result.replyText.trim(),
            this.contacts.getKnownHandlesSet(),
            isSourceRoom && settings.autoRelayEnabled
          ).filter(
            (r) =>
              !r.targets.every(
                (tgt) => tgt.toLowerCase() === contact.handle.toLowerCase()
              )
          );

          const autoRelayEnabled = settings.autoRelayEnabled !== false;
          const maxHops = settings.defaultAutoRelayMaxHops;
          const hasHopLimit = Number.isFinite(maxHops) && maxHops > 0;
          const allowList = new Set(
            (Array.isArray(sourceMeta.participants) ? sourceMeta.participants : []).map(
              (h) => String(h).toLowerCase()
            )
          );

          const body = stripExecutionTrace(result.replyText);
          const origin = isSourceRoom ? sourcePath : contact.filePath || sourcePath;
          const replyLines = result.replyText.trim().split(/\r?\n/);
          let hasDownstreamDelegation = false;
          for (const pr of pendingRelays) {
            for (const nextTarget of pr.targets) {
              if (this.contacts.resolve(nextTarget)?.handle === contact.handle) continue;
              if (isSourceRoom && !allowList.has(nextTarget.toLowerCase())) continue;
              hasDownstreamDelegation = true;
              const nextHop = trigger.hop + 1;
              const canAutoRelay =
                autoRelayEnabled &&
                (!hasHopLimit || nextHop <= maxHops) &&
                (allowList.size === 0 || allowList.has(nextTarget.toLowerCase()));
              if (canAutoRelay) {
                autoRelaysToFollow.push({
                  target: nextTarget,
                  origin, body, line: pr.rawLine,
                  anchor: replyLines.slice(0, pr.offset + 1).join("\n"),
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

          // Only auto-return to the sender when this Agent did NOT hand off to any downstream peer
          // (matches prompt semantics: "reply auto-returns unless you hand off elsewhere").
          const sender = trigger.senderHandle.replace(/^@/, "");
          if (trigger.kind === "auto-relay" && !hasDownstreamDelegation &&
              autoRelayEnabled && (!hasHopLimit || trigger.hop < maxHops) && body) {
            if (this.contacts.resolve(sender) && (!isSourceRoom || allowList.has(sender.toLowerCase()))) {
              autoRelaysToFollow.push({
                target: sender, fromHandle: "@" + contact.handle, origin: sourcePath,
                returning: true, hop: trigger.hop + 1, body,
                prompt: "请根据对方的完整回复继续处理原任务，并给出结论。",
              });
            }
          }
          const isActive = this.vault.getActiveFilePath() === sourcePath;
          const finalDocStatus: ThreadStatus = anyWaitingApproval
            ? "waiting"
            : isActive
              ? "idle"
              : "unread";

          // Ensure any in-flight mid-turn Steering commit finishes writing BEFORE appending the reply
          if (runState.pendingSteerPromise) {
            await runState.pendingSteerPromise;
          }

          const commitCtx = {
            sourcePath,
            trigger,
            contact,
            result,
            hydratedPaths,
            steers: runState.steers,
            committedTurnSeq,
            defaultNextTarget,
            finalDocStatus,
            backfillHost,
            envelopeHash: isSameThreadDoc ? expectedEnvelopeHash : undefined,
            device,
            destSpec,
            isLastTarget: tIdx === ownedTargets.length - 1,
          };

          if (isSameThreadDoc) {
            await this.replyWriter.commitThreadReply(commitCtx);
            this.hooks.onDocumentCommitted?.(sourcePath, "reply");
          } else if (isSourceRoom && (trigger.kind === "draft-gate" ||
              trigger.kind === "auto-relay" || trigger.kind === "auto-return")) {
            spokenRoomReplies++;
            const write = writes.then(() => this.replyWriter.commitRoomReply({
              ...commitCtx, finalDocStatus: anyWaitingApproval ? "waiting" : finalDocStatus,
            }));
            writes = write.then(() => undefined, () => undefined);
            await write;
            this.hooks.onDocumentCommitted?.(sourcePath, "reply");
          } else {
            const { embedLine, wroteToDestination } =
              await this.replyWriter.commitInlineReply(commitCtx);
            if (!wroteToDestination && trigger.kind !== "auto-return") {
              embedsToInsert.push(embedLine);
            }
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
          errors.push(`@${contact.handle} (${contact.provider}): ${msg}`);
        } finally {
          this.runs.delete(runKey);
        }
      };
      if (isSourceRoom && ownedTargets.length > 1) {
        const lanes = new Map<string, Promise<void>>();
        ownedTargets.forEach(({ rawTarget }, i) => {
          const c = this.contacts.resolve(rawTarget);
          const key = c ? c.provider + ":" + (c.threadId || c.handle) : rawTarget;
          if (!lanes.has(key)) lanes.set(key, execute(i));
        });
        await Promise.all(lanes.values());
      } else {
        for (let i = 0; i < ownedTargets.length; i++) await execute(i);
      }

      // If every Room participant chose `[AP_SILENT]` with zero errors, settle status back to `idle`
      // so the Room never remains stuck in `status: running`.
      if (
        isSourceRoom &&
        silentRoomReplies > 0 &&
        spokenRoomReplies === 0 &&
        errors.length === 0
      ) {
        await this.vault.process(sourcePath, (latest) =>
          updateFrontmatter(latest, {
            status: "idle",
            updated: formatTimestamp(),
          })
        );
      }

      const lastError = errors.join("\n");
      const settledStatus = anyWaitingApproval ? "waiting"
        : isSourceRoom && this.vault.getActiveFilePath() !== sourcePath ? "unread" : "idle";
      // Stamp inline/delegation source line & embed replies
      const isCrossAgentInThread =
        isSourceThread &&
        Boolean(sourceOwnerHandle) &&
        !trigger.targets.some(
          (tgt) => tgt.toLowerCase() === sourceOwnerHandle!.toLowerCase()
        );
      const isCrossAgentThreadDraft =
        trigger.kind === "draft-gate" && isCrossAgentInThread;
      if (
        trigger.kind !== "draft-gate" ||
        (!isSourceThread && !isSourceRoom) ||
        isCrossAgentInThread
      ) {
        if (embedsToInsert.length > 0 && trigger.rawLine) {
          const relayBackHandle = isCrossAgentInThread && trigger.kind !== "auto-relay"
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
            if (isCrossAgentThreadDraft && sourceOwnerHandle) {
              next = ensureTrailingDraftZone(next, `@${sourceOwnerHandle}`);
            }
            if (isSourceThread || isSourceRoom) {
              next = updateFrontmatter(next, {
                status: settledStatus,
                updated: formatTimestamp(),
              });
            }
            return next;
          });
        } else if (trigger.rawLine && (destSpec || isSourceRoom) && !lastError) {
          await this.vault.process(sourcePath, (latest) => {
            const idx = locateLineIndex(latest, trigger.lineIndex, trigger.rawLine);
            if (idx === -1) return latest;
            const lines = latest.split(/\r?\n/);
            const clean = lines[idx].replace(/\s*%%\s*ap:running=[^%]+%%/g, "");
            lines[idx] = clean.includes(`ap:done=${trigger.receiptKey}`)
              ? clean
              : `${clean} %% ap:done=${trigger.receiptKey} %%`;
            let next = lines.join("\n");
            if (isCrossAgentThreadDraft && sourceOwnerHandle) {
              next = ensureTrailingDraftZone(next, `@${sourceOwnerHandle}`);
            }
            if (isSourceThread || isSourceRoom) {
              next = updateFrontmatter(next, {
                status: settledStatus,
                updated: formatTimestamp(),
              });
            }
            return next;
          });
        }
      }

      if (lastError) {
        const errMsg = lastError;
        await this.receipts.markError(trigger.receiptKey, errMsg);
        receiptSettled = true;
        await this.vault.process(sourcePath, (latest) => {
          let next = latest;
          if (committedTurnSeq !== undefined || !trigger.rawLine) {
            next = appendErrorBeforeDraftZone(
              latest,
              errMsg,
              defaultNextTarget
            );
          } else {
            const idx = trigger.rawLine ? locateLineIndex(latest, trigger.lineIndex, trigger.rawLine) : -1;
            next =
              idx !== -1
                ? appendErrorAfterLine(
                    latest,
                    idx,
                    trigger.receiptKey,
                    errMsg,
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
        await this.inbox.pushNotice({
          uid: hashReceipt("error", sourcePath, trigger.receiptKey),
          title: `执行失败 · ${lastError.slice(0, 32)}`,
          targetPath: sourcePath,
        });
        this.hooks.onNotice?.(t("notice.runFailed", { error: lastError }));
        return false;
      }

      await this.receipts.markDone(trigger.receiptKey);
      receiptSettled = true;

      // Execute bounded automatic cross-agent relays if globally enabled.
      // Atomically claim the delegation line with `%% ap:running=<key> %%` while flipping `[ ] -> [x]`
      // so concurrent debounced vault scans never double-dispatch it as a separate `inline-checkbox`.
      const claimedLines = new Set<string>();
      const seenInTurn = new Set<string>();
      // Claim bottom-up so a previous claim or inserted embed cannot move an earlier line.
      for (const autoRelay of autoRelaysToFollow.reverse()) {
        if (!this.getSettings().autoRelayEnabled || this.getSettings().paused) break;
        const kind = autoRelay.returning ? "auto-return" : "auto-relay";
        const turnDedupe = hashReceipt(
          kind,
          autoRelay.fromHandle,
          autoRelay.target,
          autoRelay.prompt,
          autoRelay.destination
        );
        if (seenInTurn.has(turnDedupe)) continue;
        seenInTurn.add(turnDedupe);

        // Cross-round loop guard includes the full reply body so a legitimate 2nd round
        // with the same short prompt (e.g. `@Reviewer 请复审` after fixing bugs) ALWAYS runs,
        // while a zero-progress identical ping-pong still halts cleanly.
        const loopSig = hashReceipt(
          kind,
          autoRelay.fromHandle,
          autoRelay.target,
          autoRelay.body,
          autoRelay.prompt,
          autoRelay.destination
        );
        if (chain.has(loopSig)) continue;
        chain.add(loopSig);
        const relayReceiptKey = hashReceipt(
          trigger.receiptKey,
          autoRelay.hop,
          loopSig
        );
        if (this.receipts.hasProcessedOrRunning(relayReceiptKey)) continue;
        const nextTrigger: ParsedTrigger = {
          kind, lineIndex: -1, rawLine: "",
          targets: [autoRelay.target], prompt: autoRelay.prompt,
          destination: autoRelay.destination, contextSnippet: autoRelay.body,
          currentHeading: `Relay Hop ${autoRelay.hop}`,
          senderHandle: autoRelay.fromHandle, hop: autoRelay.hop, receiptKey: relayReceiptKey,
        };
        if (!(await this.resolveOwnedTargets(nextTrigger)).ownedTargets.length) continue;
        const raw = autoRelay.line?.trim();
        const lineKey = hashReceipt(autoRelay.origin, autoRelay.fromHandle, autoRelay.anchor);
        if (raw && !raw.startsWith("@") && !claimedLines.has(lineKey)) {
          // Claim only the matching line in the just-written reply, never a draft or example.
          await this.vault.process(autoRelay.origin, (doc) => {
            const lines = doc.split(/\r?\n/);
            const end = findDraftZone(doc)?.separatorLine ?? lines.length;
            const prefix = lines.slice(0, end).join("\n");
            const anchor = autoRelay.anchor;
            if (!anchor) return doc;
            const start = prefix.lastIndexOf(anchor);
            if (start < 0 || (start && prefix[start - 1] !== "\n")) return doc;
            const idx = prefix.slice(0, start + anchor.length).split("\n").length - 1;
            if (lines[idx]?.trim() !== raw) return doc;
            nextTrigger.lineIndex = idx;
            nextTrigger.rawLine = lines[idx].replace(/\[ \]/, "[x]") +
              ` %% ap:running=${relayReceiptKey} %%`;
            lines[idx] = nextTrigger.rawLine;
            return lines.join("\n");
          });
          if (!nextTrigger.rawLine) continue;
          claimedLines.add(lineKey);
        }
        await this.dispatchTrigger(autoRelay.origin, nextTrigger, chain);
      }

      return true;
    } catch (fatalErr) {
      if (!receiptSettled) {
        const msg =
          fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
        await this.receipts.markError(trigger.receiptKey, msg);
      }
      throw fatalErr;
    }
  }

  private emitProgress(run: ActiveRunState): void {
    if (this.hooks.onRunProgress) {
      this.hooks.onRunProgress(run);
    } else {
      this.runs.notify();
    }
  }

  private async withFileLock<T>(
    filePath: string,
    fn: () => Promise<T>
  ): Promise<T> {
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
  return lines.indexOf(expectedLine);
}

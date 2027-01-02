export type ProviderId =
  | "codex"
  | "agy"
  | "claude"
  | "workbuddy"
  | "opencode"
  | "dsh"
  | "acp";

export type ThreadStatus =
  | "draft"
  | "queued"
  | "running"
  | "waiting"
  | "unread"
  | "idle"
  | "error";

export type SyncMode = "append_from_now" | "recent" | "full";

export type AgyAppSource = "cli" | "desktop-app";

export type ToolPermissionMode = "read-only" | "workspace-read" | "full";

export type LocalePreference = "auto" | "zh" | "en";

export type DeviceRole = "runner" | "client";

export interface KnownHostRecord {
  hostId: string;
  hostName: string;
  platform: string;
  lastSeenAt: number;
}

export interface LocalDeviceConfig {
  hostId: string;
  hostName: string;
  role: DeviceRole;
  codexPath: string;
  agyPath: string;
  claudePath: string;
  workbuddyPath: string;
  opencodePath: string;
  dshPath: string;
  acpCommand: string;
}

export interface AgentDocFrontmatter {
  type?: "agent-thread" | "agent-room";
  handle?: string;
  aliases?: string[];
  provider?: ProviderId;
  thread_id?: string;
  host?: string;
  host_id?: string;
  origin?: "obsidian" | "external";
  app_source?: AgyAppSource;
  forked_from?: string;
  description?: string;
  artifacts_dir?: string;
  envelope_hash?: string;
  status?: ThreadStatus;
  participants?: string[];
  last_synced_turn?: string;
  next_turn_seq?: number;
  updated?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface AgentContact {
  handle: string;
  aliases: string[];
  provider: ProviderId;
  threadId: string;
  host?: string;
  hostId?: string;
  filePath: string;
  description: string;
  artifactsDir?: string;
  status: ThreadStatus;
  appSource?: AgyAppSource;
  forkedFrom?: string;
  isBuiltin?: boolean;
}

export interface ContactConflict {
  handle: string;
  filePaths: string[];
}

export type TriggerKind =
  | "draft-gate"
  | "inline-checkbox"
  | "hidden-comment"
  | "auto-relay"
  | "auto-return";

export interface ParsedTrigger {
  kind: TriggerKind;
  lineIndex: number;
  rawLine: string;
  targets: string[]; // normalized handle names without leading '@'
  prompt: string;
  destination?: string; // optional [[Note#Heading]] target
  contextSnippet: string;
  currentHeading: string;
  senderHandle: string; // "@me" or "@AgentA"
  hop: number;
  draftSectionStartLine?: number; // for draft-gate
  draftHeadingLine?: number; // for draft-gate
  receiptKey: string;
  relayBackToHandle?: string; // if checked inside a thread owned by another handle
  /** Logical message identity shared across Room, mirrored Thread, and external sync. */
  messageId?: string;
  /** Collaboration chain identity propagated across multi-hop relays. */
  chainId?: string;
  /** Optional long-running Goal identifier (reserved for future Goal scheduler). */
  goalId?: string;
  /** Linked pending action ID when triggered by explicit human approval or explicit retry. */
  actionId?: string;
  /** Original `needs_reconcile` QueueStore jobId being explicitly retried (settled when retry succeeds). */
  reconciledJobId?: string;
  /** True when explicitly approved by the user to bypass global `autoRelayEnabled` / `maxHops` gates. */
  bypassRelayGates?: boolean;
}

export interface WikilinkRef {
  raw: string;
  path: string;
  heading?: string;
  alias?: string;
  isEmbed: boolean;
}

export interface HydratedNote {
  link: string;
  filePath: string;
  heading?: string;
  content: string;
  truncated: boolean;
}

export interface ExternalThreadSummary {
  provider: ProviderId;
  externalId: string;
  title: string;
  preview: string;
  updatedAt: number; // epoch ms
  appSource?: AgyAppSource;
  rolloutPath?: string;
  transcriptPath?: string;
}

export interface ExternalTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
  toolsSummary?: string[];
  /** True when the turn belongs to an Agent Post Multi-Agent Room exchange (preserved before stripping and propagated to its paired assistant reply). */
  fromRoom?: boolean;
  /** Logical Agent Post `Message-ID` extracted from the raw user envelope before stripping, if present. */
  messageId?: string;
  /** Parent user turn's logical `Message-ID`, propagated onto assistant replies for cross-page sync deduplication. */
  replyToMessageId?: string;
  /** True when the adapter saw this Room user turn paired with an immediate `[AP_SILENT]` reply (prevents cross-page orphan leaks). */
  silentRoomPair?: boolean;
  /**
   * Native completion semantics from the external CLI transcript:
   * - `"final"`: adapter natively proved this assistant turn is a completed final answer.
   * - `"intermediate"`: intermediate progress/commentary/tool-call step (never settle as final).
   */
  completionState?: "final" | "intermediate";
}

export interface RuntimeStatus {
  provider: ProviderId;
  available: boolean;
  executablePath?: string;
  version?: string;
  authHint?: string;
  error?: string;
}

export interface ProgressEvent {
  stage: "starting" | "thinking" | "tool" | "streaming" | "done" | "error";
  message: string;
  deltaText?: string;
  toolName?: string;
}

export interface ImageAttachment {
  link: string;
  filePath: string; // vault-relative path
  absPath: string; // absolute path on disk
  mimeType: string;
}

export type SteerMode = "native" | "cancel-and-resend";

export interface SteerRecord {
  text: string;
  timestamp: string;
  mode: SteerMode;
}

export interface SteerResult {
  mode: SteerMode;
  accepted: boolean;
}

export interface ActiveRunSteerController {
  readonly mode: SteerMode;
  steer: (prompt: string, images?: ImageAttachment[]) => Promise<SteerResult>;
}

export interface SendTurnRequest {
  threadId?: string;
  prompt: string;
  cwd: string;
  vaultPath: string;
  permissionMode: ToolPermissionMode;
  model?: string;
  images?: ImageAttachment[];
  appSource?: AgyAppSource;
  forkSeedContext?: string;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
  onSteerReady?: (controller: ActiveRunSteerController) => void;
}

export interface SendTurnResult {
  threadId: string;
  replyText: string;
  turnId?: string;
  /**
   * Verified incremental cursor understood by `fetchExternalTurns(..., afterTurnId)`.
   * Only set when the adapter can prove this cursor exists in the external log
   * (e.g. `codex_line_N`, `agy_step_N`, `claude_<uuid>`, `wb_<uuid>`).
   */
  syncCursor?: string;
  durationMs: number;
  toolsUsed: string[];
  model?: string;
  forkedFrom?: string;
}

export interface ExternalRunInfo {
  provider: ProviderId;
  threadId: string;
  stage: "thinking" | "tool" | "streaming";
  statusText: string;
  lastActivityAt: number; // epoch ms
}

export interface AgentAdapter {
  readonly id: ProviderId;
  readonly supportsHistory?: boolean;
  detectRuntime(): Promise<RuntimeStatus>;
  listExternalThreads(limit?: number): Promise<ExternalThreadSummary[]>;
  fetchExternalTurns(
    summary: ExternalThreadSummary,
    afterTurnId?: string,
    limit?: number
  ): Promise<ExternalTurn[]>;
  detectExternalRun?(threadId: string): Promise<ExternalRunInfo | null>;
  hasLocalThread?(threadId: string): Promise<boolean>;
  sendTurn(request: SendTurnRequest): Promise<SendTurnResult>;
  dispose?(): void;
}

export interface ReceiptRecord {
  key: string;
  filePath: string;
  stage: "running" | "done" | "error";
  updatedAt: number;
  targets: string[];
  error?: string;
  embedHeading?: string;
}

export interface AgentPostSettings {
  rootFolder: string;
  threadsFolder: string;
  roomsFolder: string;
  artifactsFolder: string;
  inboxPath: string;
  basePath: string;
  codexPath: string;
  agyPath: string;
  claudePath: string;
  workbuddyPath: string;
  opencodePath: string;
  dshPath: string;
  acpCommand: string;
  codexModel: string;
  agyModel: string;
  claudeModel: string;
  workbuddyModel: string;
  opencodeModel: string;
  dshModel: string;
  acpModel: string;
  defaultProvider: ProviderId;
  permissionMode: ToolPermissionMode;
  defaultThreadPermission: ToolPermissionMode;
  inlineMentionPermission: ToolPermissionMode;
  autoHydrateWikilinks: boolean;
  maxHydratedCharsPerNote: number;
  maxHydratedTotalChars: number;
  autoTriggerHiddenComments: boolean;
  debounceMs: number;
  externalSyncIntervalSec: number;
  paused: boolean;
  autoRelayEnabled: boolean;
  defaultAutoRelayMaxHops: number;
  pinRootFolderTop: boolean;
  autoCollapseKeepTurns: number;
  uiLanguage: LocalePreference;
  defaultHostId: string;
  knownHosts: Record<string, KnownHostRecord>;
}

export const DEFAULT_SETTINGS: AgentPostSettings = {
  rootFolder: "Agent Post",
  threadsFolder: "Agent Post/Threads",
  roomsFolder: "Agent Post/Rooms",
  artifactsFolder: "Agent Post/Artifacts",
  inboxPath: "Agent Post/Agent Inbox.md",
  basePath: "Agent Post/Agent Hub.base",
  codexPath: "",
  agyPath: "",
  claudePath: "",
  workbuddyPath: "",
  opencodePath: "",
  dshPath: "",
  acpCommand: "",
  codexModel: "",
  agyModel: "",
  claudeModel: "",
  workbuddyModel: "",
  opencodeModel: "",
  dshModel: "",
  acpModel: "",
  defaultProvider: "codex",
  permissionMode: "full",
  defaultThreadPermission: "full",
  inlineMentionPermission: "full",
  autoHydrateWikilinks: true,
  maxHydratedCharsPerNote: 6000,
  maxHydratedTotalChars: 18000,
  autoTriggerHiddenComments: true,
  debounceMs: 1200,
  externalSyncIntervalSec: 120,
  paused: false,
  autoRelayEnabled: true,
  /** 0 = unlimited hops (stops naturally when neither side @-mentions the other); positive N = hard hop cap */
  defaultAutoRelayMaxHops: 0,
  pinRootFolderTop: true,
  autoCollapseKeepTurns: 6,
  uiLanguage: "auto",
  defaultHostId: "",
  knownHosts: {},
};

/**
 * Minimal storage abstraction so the Relay/Sync engine runs identically
 * inside Obsidian Vault API AND inside pure in-memory/temp-dir Vitest E2E tests.
 */
export interface VaultFileStat {
  path: string;
  mtime: number;
  size: number;
}

export interface VaultBridge {
  getVaultRootPath(): string;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  create(path: string, content: string): Promise<void>;
  modify(path: string, content: string): Promise<void>;
  process(path: string, fn: (data: string) => string): Promise<string>;
  ensureFolder(folderPath: string): Promise<void>;
  listMarkdownFiles(): Promise<VaultFileStat[]>;
  resolveLinkPath(linkPath: string, sourcePath: string): Promise<string | null>;
  getActiveFilePath(): string | null;
}

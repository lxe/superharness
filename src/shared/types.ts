export type HarnessKind =
  | 'master'
  | 'codex'
  | 'claude-tmux'
  | 'claude-desktop'
  | 'claude-cli'
  | 'antigravity'
  | 'muse'
  | 'pi'
  | 'opencode'
  | 'grok'
  | 'acp';

export type HarnessGroup = 'codex' | 'claude' | 'antigravity' | 'muse' | 'pi' | 'opencode' | 'grok' | 'acp';

/**
 * Harnesses Superharness knows natively (usage gauges, model catalog, updater). `acp` covers any
 * user-configured Agent Client Protocol agent, which reports none of those.
 */
export type BuiltinHarnessGroup = Exclude<HarnessGroup, 'acp'>;

export type SessionStatus =
  | 'running'
  | 'idle'
  | 'waiting_input'
  | 'stopped'
  | 'archived';

export interface HarnessDetection {
  id: HarnessGroup;
  name: string;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  runningProcesses: number;
  desktopAppRunning: boolean;
  daemonRunning: boolean;
  remoteControlEnabled: boolean;
  remoteControlStatus?: 'disabled' | 'connecting' | 'connected' | 'errored';
  activeSessionCount: number;
  totalSessionCount: number;
  capabilities: {
    canStartNew: boolean;
    canResume: boolean;
    canTmuxMirror: boolean;
    canControlDaemon: boolean;
  };
  notes?: string;
  /** Installed vs latest version and how to update (Superharness checks every few hours). */
  update?: HarnessUpdateInfo;
  /**
   * A one-time change to the harness's own config that Superharness offers to make
   * (Settings shows Configure; `controlHarness(id, 'apply_setup')` makes it).
   */
  setup?: HarnessSetupOffer;
  /**
   * Authentication / sign-in status for an installed harness. When `loggedIn` is false,
   * Superharness prompts the user to open their terminal and sign in with one click.
   * Absent when sign-in is not a harness-wide prerequisite (e.g. Pi).
   */
  auth?: HarnessAuthStatus;
}

export interface HarnessAuthStatus {
  /** True when credentials or a configured provider are detected, false when login is required. */
  loggedIn: boolean;
  /** Short explanation when `loggedIn` is false. */
  message?: string;
  /** CLI command to run in the user's default terminal to sign in (e.g. `claude`, `codex`). */
  loginCommand?: string;
}

export interface HarnessSetupOffer {
  /** Whether the change is already in place. */
  done: boolean;
  /** Dialog title, e.g. "Let Superharness steer Grok terminals". */
  title: string;
  /** What changes and why, in plain words. */
  description: string;
  /** The file Superharness edits. */
  file: string;
  /** The exact lines it writes there. */
  change: string;
}

/** Update status for one harness, attached to its HarnessDetection. */
export interface HarnessUpdateInfo {
  /** Installed version, normalized (e.g. `0.172.0`, `1.4.25-R9361.1`). */
  current: string | null;
  /** Latest available version; null when it can't be checked. */
  latest: string | null;
  updateAvailable: boolean;
  /** When `latest` was last checked (ms). */
  checkedAt: number | null;
  /** Where `latest` comes from, for people (e.g. `npm registry (@openai/codex)`). */
  latestSource?: string;
  /** `command`: Superharness can run the updater. `manual`: shows `manualHint` instead. */
  method: 'command' | 'manual';
  /** The commands the Update button runs, for display. */
  command?: string;
  manualHint?: string;
  /** The harness also updates itself (e.g. on launch). */
  selfUpdating?: string;
  /** A long-running daemon whose version differs from the installed CLI. */
  staleDaemon?: { name: string; version: string | null; expected: string | null; detail: string };
  /** Processes (e.g. sessions in tmux) still running an older build until they're restarted. */
  staleProcesses?: number;
  /** Why the latest-version check failed. */
  checkError?: string;
}

export type HarnessUpdatePhase = 'waiting' | 'updating' | 'restarting' | 'done' | 'failed' | 'cancelled';

/** One run of a harness's updater, streamed to the desktop and the phone (SSE `harness_update`). */
export interface HarnessUpdateJob {
  id: string;
  harness: HarnessGroup;
  phase: HarnessUpdatePhase;
  startedAt: number;
  finishedAt?: number;
  from: string | null;
  to: string | null;
  /** The command running now (or last run). */
  step?: string;
  /** Tail of the updater's output (newest last). */
  log: string[];
  /** Waiting phase: sessions on this harness that are working. */
  waitingFor?: number;
  /** Outcome or error, one or two sentences. */
  message?: string;
}

export interface UnifiedSession {
  /** Globally unique ID: `<harness>:<nativeId>` or `master:root` */
  id: string;
  nativeId: string;
  harness: HarnessKind;
  harnessGroup: HarnessGroup | 'master';
  title: string;
  customTitle?: string;
  preview: string;
  cwd: string;
  projectName: string;
  gitBranch?: string;
  model?: string;
  reasoningEffort?: string;
  status: SessionStatus;
  isLive: boolean;
  isRemote: boolean;
  remoteId?: string;
  tmuxTarget?: string;
  tmuxSessionName?: string;
  /** Address of the machine running this session when it is not the Superharness host (e.g. `192.168.0.3`). */
  hostAddress?: string;
  /** Friendly name of that machine (e.g. `lxebook-2021`). */
  hostLabel?: string;
  /** That machine stopped answering; its sessions are shown as last seen, not live. */
  hostOffline?: boolean;
  /** When that machine last answered a poll (ms epoch). */
  hostLastSeenAt?: number;
  /** Start of the last message the person sent in this session (one line, for list rows). */
  lastUserText?: string;
  /** New activity since lxe last had this session open (on any client). */
  unread?: boolean;
  /** One-line model-written summary of what the thread is doing now (replaces lastUserText in rows when set). */
  summary?: string;
  pid?: number;
  transcriptPath?: string;
  createdAt: number;
  updatedAt: number;
  tokenCount?: number;
  /** Superharness organization overlay */
  pinned: boolean;
  /** Pinned globally to the top of Superharness (above all harnesses) */
  pinnedToTop?: boolean;
  folderId?: string | null;
  tags: string[];
  hidden: boolean;
  /** Extra dispatch metadata */
  dispatchMode:
    | 'master'
    | 'tmux-send'
    | 'claude-resume'
    | 'codex-resume'
    | 'agy-resume'
    | 'muse-msp'
    | 'pi-rpc'
    | 'opencode-api'
    | 'grok-acp'
    | 'acp-rpc';
  /** Live sync ownership indicator for accurate bidirectional status in the UI. */
  liveOwner?: 'daemon' | 'tmux' | 'desktop' | 'super-harness';
  /** Held by a plain terminal with no programmatic attach endpoint (Muse or Pi TUI outside tmux). */
  isTerminalHeld?: boolean;
  /** Background commands or agents still running after the turn ended (the list shows a clock). */
  backgroundTasks?: number;
  /** Superharness can fork this session with its harness's native fork (see shared/forking). */
  canFork?: boolean;
  /** Set when Superharness forked this session from another one. */
  forkedFrom?: ForkOrigin;
  /** Subagent / hierarchy metadata */
  isSubagent?: boolean;
  parentSessionId?: string;
  subagentCount?: number;
  /** Native section/project label from the underlying harness (e.g. Claude/Codex sections or 'Ungrouped') */
  nativeSection?: string;
  /** Native sort order of the section within its harness (lower = higher, 9999 = Ungrouped) */
  nativeSectionOrder?: number;
  /** Origin hint (e.g. antigravity desktop app vs agy cli) */
  originApp?: 'antigravity-app' | 'antigravity-cli';
  /** Native metadata file path for direct archiving (e.g. Claude Desktop local_*.json) */
  nativeMetaPath?: string;
  /** Native Claude permission mode (e.g. 'bypassPermissions', 'acceptEdits', 'plan') */
  permissionMode?: string;
  /**
   * Model and effort a live terminal process was launched with (its --model / --effort flags).
   * This is what the process actually runs, which a stored override can lag behind.
   */
  runningModel?: string;
  runningReasoningEffort?: string;
}

export interface ImageAttachment {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  previewDataUrl?: string;
}

export type UnifiedBlock =
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'image';
      path: string;
      name?: string;
      dataUrl?: string;
    }
  | {
      type: 'video';
      path: string;
      name?: string;
      mimeType?: string;
    }
  | {
      type: 'thinking';
      text: string;
      summary?: string;
    }
  | {
      type: 'command';
      command: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
      durationMs?: number;
      status?: string;
    }
  | {
      type: 'file_change';
      changes: Array<{
        path: string;
        kind: string;
        diff?: string;
      }>;
      status?: string;
    }
  | {
      type: 'tool_call';
      name: string;
      server?: string;
      args?: string;
      output?: string;
      media?: Array<{
        kind: 'image' | 'video';
        path: string;
        name?: string;
        mimeType?: string;
      }>;
      status?: string;
      durationMs?: number;
    }
  | {
      type: 'web_search';
      query: string;
      url?: string;
    }
  | {
      type: 'question';
      questions: Array<{
        question: string;
        options: string[];
        multiSelect?: boolean;
        answer?: string;
      }>;
      answered?: boolean;
      /** True when synthesized by Superharness from a finished plain-text turn (not a native harness tool call). */
      inferred?: boolean;
    }
  | {
      type: 'notice';
      title: string;
      detail?: string;
    };

export interface LiveStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface RunningTaskItem {
  id: string;
  summary: string;
  command?: string;
  logPath?: string;
  isDaemon?: boolean;
}

export interface QueuedMessageItem {
  id: string;
  text: string;
  attachments?: ImageAttachment[];
  createdAt: number;
  source: 'super-harness' | 'native';
}

export interface LiveActivityState {
  isWorking: boolean;
  focus?: string;
  steps?: LiveStepItem[];
  queuedMessages?: QueuedMessageItem[];
  runningTasks?: RunningTaskItem[];
  lastEventAt?: number;
}

export type MessageSourceKind = 'human' | 'agent' | 'compaction' | 'task' | 'system_meta';

export interface UnifiedMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  timestamp: number;
  blocks: UnifiedBlock[];
  streaming?: boolean;
  error?: string;
  harnessMeta?: {
    model?: string;
    turnId?: string;
    sourceKind?: MessageSourceKind;
    senderName?: string;
  };
}

export interface SessionStats {
  /** The host read a tail of the transcript rather than the entire file. */
  partial?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Approximate current context window fill (latest turn input + cached input). */
  contextUsedTokens: number;
  /** Model's context window capacity in tokens (best-effort from model/harness). */
  contextWindowTokens?: number;
  /** Estimated API-equivalent cost in USD across loaded turns. */
  estimatedCostUsd: number;
  /** Number of model turns counted. */
  turnCount: number;
}

export interface SessionTranscriptResult {
  sessionId: string;
  messages: UnifiedMessage[];
  totalCount: number;
  hasMore: boolean;
  sourceMtimeMs: number;
  liveActivity?: LiveActivityState;
  stats?: SessionStats;
}

export interface SessionFolder {
  id: string;
  name: string;
  color: string;
  order: number;
}

export interface SessionOverride {
  customTitle?: string;
  folderId?: string | null;
  nativeSection?: string | null;
  nativeSectionOrder?: number;
  model?: string;
  reasoningEffort?: string;
  /** Harness-native permission mode chosen in Superharness (see SessionConfigChange). */
  permissionMode?: string;
  pinned?: boolean;
  pinnedToTop?: boolean;
  tags?: string[];
  hidden?: boolean;
  /** Set when Superharness forked this session from another one (the thread shows a marker). */
  forkedFrom?: ForkOrigin;
}

/** Where a forked session came from: the source session, its title then, and when it was forked. */
export interface ForkOrigin {
  sessionId: string;
  title: string;
  at: number;
}

export interface PhoneAlertsStatus {
  /** Quiet phone while I'm here is on and someone is using this computer: pushes wait. */
  holding: boolean;
}

export interface ForkSessionResult {
  ok: boolean;
  /** The new session's Superharness id. */
  sessionId?: string;
  method?: string;
  error?: string;
}

/**
 * A request to change how a session runs. Values are harness-native after validation;
 * an empty string clears the Superharness override (back to the harness's own default).
 */
export interface SessionConfigChange {
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  /**
   * Allow restarting a live terminal process to apply settings it can only take at launch
   * (Claude in tmux: model and effort). The conversation resumes; nothing is lost.
   */
  restart?: boolean;
}

/**
 * What happened to one requested setting:
 * - applied: in effect now
 * - next_message: stored; Superharness applies it when it next sends to this session
 * - needs_restart: would take effect only after restarting the live process (pass restart: true)
 * - unsupported: this harness or session can't change it from Superharness (detail says why)
 * - invalid: value not accepted (detail lists valid values)
 * - failed: tried and could not confirm it took effect
 */
export type SessionConfigStatus =
  | 'applied'
  | 'next_message'
  | 'needs_restart'
  | 'unsupported'
  | 'invalid'
  | 'failed';

export interface SessionConfigFieldResult {
  field: 'model' | 'reasoningEffort' | 'permissionMode';
  requested: string;
  /** Normalized harness-native value that was stored/applied. */
  value?: string;
  status: SessionConfigStatus;
  detail?: string;
}

export interface SessionConfigResult {
  ok: boolean;
  sessionId: string;
  harness?: string;
  results: SessionConfigFieldResult[];
  error?: string;
}

export interface MasterEngineConfig {
  harness: HarnessGroup;
  model: string;
  cwd: string;
  autoApplyActions: boolean;
}

export type SidebarGroupBy = 'native' | 'harness' | 'project' | 'folders' | 'recent';

export interface ExternalAppsSettings {
  fileClickAction: 'internal' | 'editor' | 'system';
  folderClickAction: 'file-manager' | 'editor' | 'terminal' | 'internal';
  editorCommand: string;
  fileManagerCommand: string;
  terminalCommand: string;
}

export interface DetectedAppOption {
  id: string;
  label: string;
  command: string;
  binaryPath: string;
}

export interface DetectedSystemApps {
  editors: DetectedAppOption[];
  fileManagers: DetectedAppOption[];
  terminals: DetectedAppOption[];
}

export interface FilePreviewData {
  path: string;
  name: string;
  isDirectory: boolean;
  kind: 'markdown' | 'html' | 'svg' | 'code' | 'image' | 'video' | 'pdf' | 'directory' | 'binary';
  content?: string;
  sizeBytes: number;
  lineCount?: number;
  startLine?: number;
  endLine?: number;
  entries?: Array<{ name: string; path: string; isDirectory: boolean; sizeBytes?: number }>;
  error?: string;
}

export interface SwarmMemberInfo {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker' | string;
  phase: string;
  wakeMode: string;
  model?: string;
  workspaceMode?: string;
  lastReadSeq?: number;
  waitSince?: number;
  killed?: boolean;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmPlan {
  goalTitle?: string;
  goalLine?: string;
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
}

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
  mentions: string[];
}

export interface SwarmBoardData {
  swarmId: string;
  title: string;
  createdAt?: string;
  plan?: SwarmPlan;
  members: SwarmMemberInfo[];
  messages: SwarmBoardMessage[];
  totalMessages: number;
  hasMore: boolean;
}

export type MobileTransport = 'tailscale' | 'tailcat' | 'lan';

export interface MobileApiSettings {
  enabled: boolean;
  bindHost: string;
  port: number;
  /** Migration input only. Never sent to clients or generated for new installs. */
  token?: string;
  /** Host-only verifier and separate signing key for old push registrations. */
  legacyTokenHash?: string;
  legacyPushKeyHex?: string;
  /** Only used to return pairing guidance after retirement. */
  retiredLegacyTokenHash?: string;
  /** Client-only indication that the old shared token is still accepted. */
  legacyTokenEnabled?: boolean;
  legacyTokenLastUsedAt?: number;
  /** Stable random id for this desktop, carried in the pairing QR code and Bonjour TXT record. */
  hostId?: string;
  /** Phones paired with a one-time code; each has its own token, stored only as a hash. */
  pairedDevices?: PairedDevice[];
  /** Name phones show for this desktop (pairing prompt, Bonjour). Empty: the computer's name. */
  hostName?: string;
  /** Expose the phone API over Tailcat (zero-config encrypted tunnel, default: true). */
  tailcat?: boolean;
}

export interface MobileAddress {
  address: string;
  kind: 'tailscale-dns' | 'tailscale-ip' | 'lan' | 'tailcat';
}

export interface TailcatStatus {
  enabled: boolean;
  phase: 'stopped' | 'starting' | 'running' | 'error';
  address?: string;
  error?: string;
}

export interface MobileAccessInfo {
  hostId: string;
  hostName: string;
  defaultHostName: string;
  /** Port the phone listener is bound to, 0 when it isn't listening. */
  listeningPort: number;
  addresses: MobileAddress[];
  bonjour: boolean;
  tailcat?: TailcatStatus;
}

export interface PairingSession {
  code: string;
  expiresAt: number;
  url: string;
  qrDataUrl: string;
  hosts: string[];
  tailcatAddress?: string;
}

export type PairingEvent =
  | { type: 'paired'; device: { id: string; name: string; transport?: MobileTransport } }
  | { type: 'closed'; reason: 'expired' | 'too_many_attempts' | 'cancelled' | 'paired' };

export interface PairedDevice {
  id: string;
  name: string;
  /** sha256 (hex) of the device's Bearer token. */
  tokenHash: string;
  createdAt: number;
  lastSeenAt?: number;
  /** Active/last-seen transport negotiated by this phone ('tailscale', 'tailcat', or 'lan'). */
  transport?: MobileTransport;
}

export type DictationMode = 'external' | 'local';
export type LocalDictationBackend = 'auto' | 'cuda' | 'vulkan' | 'metal' | 'cpu';
export type LocalDictationResolvedBackend = 'cuda' | 'vulkan' | 'metal' | 'cpu';

export interface LocalDictationSettings {
  /** Model ID from the built-in catalog (e.g. 'large-v3-turbo-q8_0' or 'small-q8_0'). */
  modelId: string;
  /** Accelerator preference; 'auto' picks Metal / CUDA / Vulkan when available, else CPU. */
  backend: LocalDictationBackend;
  /** Automatically start the built-in server when Superharness launches. */
  autoStart?: boolean;
  /** Optional loopback port (0 or omitted picks a free port automatically). */
  port?: number;
}

/**
 * The desktop's one dictation server: either an external OpenAI-compatible transcription endpoint
 * (POST {baseUrl}/v1/audio/transcriptions) or Superharness's built-in local Whisper server.
 * Phones never talk to it directly; they send audio to the host's /api/dictate, which proxies it.
 */
export interface DictationSettings {
  /** 'external' (default) or 'local' (built-in self-hosted Whisper server). */
  mode?: DictationMode;
  baseUrl: string;
  /** Sent as `Authorization: Bearer <apiKey>` when set. Never sent to the renderer or phones. */
  apiKey?: string;
  /** What clients see instead of `apiKey`: a key is saved. Not stored. */
  hasApiKey?: boolean;
  model?: string;
  language?: string;
  /** Desktop shortcut that toggles recording in the focused composer (default Ctrl+Shift+Space). */
  shortcut?: string;
  /** Desktop push to talk: hold `pushToTalkKey` to record, release to transcribe. */
  pushToTalk?: boolean;
  /** KeyboardEvent.code of the push-to-talk key (default 'CapsLock'). */
  pushToTalkKey?: string;
  /** Settings for the built-in local dictation server when mode === 'local'. */
  local?: LocalDictationSettings;
}

export interface LocalDictationHardware {
  platform: string;
  arch: string;
  cpuCores: number;
  hasGpu: boolean;
  gpuName?: string;
  vramMb?: number;
  hasVulkan: boolean;
  recommendedBackend: LocalDictationResolvedBackend;
  availableBackends: LocalDictationResolvedBackend[];
  recommendedModelId: string;
  hasFfmpeg: boolean;
}

export interface PushToTalkKeyEvent {
  kind: 'down' | 'up';
  code: string;
  source: 'evdev' | 'before-input';
}

export interface LocalDictationModelInfo {
  id: string;
  label: string;
  description: string;
  sizeBytes: number;
  tier: 'gpu' | 'cpu' | 'any';
  recommended: boolean;
  downloaded: boolean;
  localPath?: string;
  downloadedBytes?: number;
}

export interface LocalDictationDownloadState {
  modelId: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export type LocalDictationServerPhase =
  | 'stopped'
  | 'installing'
  | 'starting'
  | 'running'
  | 'error';

export interface LocalDictationState {
  hardware: LocalDictationHardware;
  models: LocalDictationModelInfo[];
  phase: LocalDictationServerPhase;
  statusMessage?: string;
  error?: string;
  activeModelId?: string;
  activeBackend?: LocalDictationResolvedBackend;
  port?: number;
  baseUrl?: string;
  download?: LocalDictationDownloadState;
  runtimeInstalled: boolean;
}

export interface DictationStatus {
  ok: boolean;
  configured: boolean;
  healthy: boolean;
  model?: string;
  error?: string;
}

export interface DictationResult {
  ok: boolean;
  text?: string;
  error?: string;
  timing?: { upstreamMs: number };
}

export interface SuperHarnessSettings {
  /**
   * Quiet phone while I'm here: hold phone pushes (task finished, input needed) while someone
   * is using this computer (see desktopPresence). Default off.
   */
  quietPhoneWhileActive?: boolean;
  /**
   * lxe's harness order for the gauge strip and the harness sections in the All view
   * (shared by desktop and phone). Missing harnesses follow in the default order.
   */
  harnessOrder?: HarnessGroup[];
  /**
   * Display order of pinned chats (session ids), shared by desktop and phone. Pinned chats
   * missing from it follow in their usual order; ids that are no longer pinned are ignored.
   */
  pinnedOrder?: string[];
  pollIntervalMs: number;
  maxSessionsPerHarness: number;
  sidebarGroupBy: SidebarGroupBy;
  /** OS notifications when a task finishes or needs input while the window isn't focused (default on). */
  desktopNotifications?: boolean;
  /**
   * Closing the window hides it and leaves Superharness running behind a tray (macOS: menu bar)
   * icon, which shows the window again or quits. Default off: closing the window quits.
   */
  closeToTray?: boolean;
  /**
   * Show the OS native title bar and window borders instead of Superharness's borderless chrome
   * (default off). When enabled, the in-window close button (Linux/Windows) and macOS traffic-light
   * inset are hidden since the OS title bar provides native window controls.
   */
  useSystemTitleBar?: boolean;
  /** Desktop thread list: show each thread's summary (or latest message) under its title, as on iPhone. */
  showListSummaries?: boolean;
  showArchived: boolean;
  showHidden: boolean;
  enabledHarnesses: Record<HarnessGroup, boolean>;
  master: MasterEngineConfig;
  defaultNewSessionCwd: string;
  apps: ExternalAppsSettings;
  mobileApi?: MobileApiSettings;
  dictation?: DictationSettings;
  /** Optional local 350M CPU helper sidecar (llama-server + LFM2.5-350M-Q8_0). */
  localHelper?: LocalHelperSettings;
  /** Background one-line thread summaries for list rows (default: enabled, Claude Haiku). */
  summaries?: SummarySettings;
}

export interface StartAtLoginState {
  supported: boolean;
  enabled: boolean;
}

export type SummaryProvider = 'claude' | 'codex' | 'local';

export interface SummarySettings {
  enabled: boolean;
  model: string;
  /** Summary backend: 'claude' (default), 'codex' (ephemeral codex exec), or 'local' (built-in 350M CPU sidecar). */
  provider?: SummaryProvider;
}

export type LocalHelperServerPhase = 'stopped' | 'starting' | 'ready' | 'error';

export interface LocalHelperSettings {
  /** Enable the local 350M CPU helper sidecar. */
  enabled?: boolean;
  /** Model ID from LOCAL_HELPER_MODEL_CATALOG (default 'lfm2.5-350m-sh-v11-q8_0'). */
  modelId?: string;
  /** Optional explicit path to the llama-server binary (defaults to PATH lookup). */
  binaryPath?: string;
  /** Optional loopback port (0 or omitted picks a free port automatically). */
  port?: number;
  /** CPU threads passed to llama-server (-t, default 4). */
  threads?: number;
  /** Context window size passed to llama-server (-c, default 8192). */
  ctxSize?: number;
  /** Idle auto-stop timeout in milliseconds (default 600_000 / 10 minutes). */
  idleStopMs?: number;
}

export interface LocalHelperModelInfo {
  id: string;
  label: string;
  description: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  recommended: boolean;
  downloaded: boolean;
  localPath?: string;
  downloadedBytes?: number;
}

export interface LocalHelperDownloadState {
  modelId: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface LocalHelperState {
  models: LocalHelperModelInfo[];
  phase: LocalHelperServerPhase;
  statusMessage?: string;
  error?: string;
  activeModelId?: string;
  port?: number;
  baseUrl?: string;
  download?: LocalHelperDownloadState;
  binaryPath?: string;
}

export interface LocalHelperSafetyVerdict {
  decision: 'ALLOW' | 'CONFIRM' | 'BLOCK';
  reason: string;
}

export interface SummarizerRunRecord {
  at: number;
  model: string;
  threads: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SummarizerUsageStats {
  totalRuns: number;
  totalThreads: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  last24hRuns: number;
  last24hTokens: number;
  last24hCostUsd: number;
  lastRun?: SummarizerRunRecord;
}

/**
 * One stint of the Master Orchestrator on one harness. Every orchestrator turn resumes
 * `nativeId`; switching harness ends the segment (after compacting into the memory file)
 * and starts a new one seeded from that file.
 */
export interface MasterSegment {
  engine: HarnessGroup;
  /** Harness-native session id (Claude/Muse: chosen up front; Codex/Antigravity: captured from the first turn). */
  nativeId?: string;
  model?: string;
  startedAt: number;
  /** Completed turns; 0 means the native session has not been created yet. */
  turns?: number;
}

export interface MasterThreadState {
  segments: MasterSegment[];
  /** Native ids of one-turn orchestrator sessions created before persistent threads (hidden from the sidebar). */
  legacyNativeIds?: string[];
  legacyScanDone?: boolean;
}

export interface SuperHarnessState {
  settings: SuperHarnessSettings;
  folders: SessionFolder[];
  overrides: Record<string, SessionOverride>;
  masterMessages: UnifiedMessage[];
  /** The Master Orchestrator's native sessions, one per harness stint (see MasterThreadState). */
  masterThread?: MasterThreadState;
  /** Maps read-only desktop conversation IDs (e.g. Antigravity App) to linked resumable CLI IDs */
  linkedCliSessions?: Record<string, string>;
  /** Per-session `updatedAt` that lxe has seen (session open on a client). */
  readMarks?: Record<string, number>;
  /** Sessions with no read mark count as read up to this time (set when unread tracking started). */
  readBaseline?: number;
}

export interface StartSessionRequest {
  harness: 'codex' | 'claude-tmux' | 'claude-cli' | 'antigravity' | 'muse' | 'pi' | 'opencode' | 'grok' | 'acp';
  /** For `acp`: the agent ID from acp-agents.json (optional when only one is configured). */
  agent?: string;
  cwd: string;
  title?: string;
  prompt?: string;
  attachments?: ImageAttachment[];
  model?: string;
  /** Optional thinking / reasoning effort level (e.g. low, medium, high, xhigh, max, ultra). */
  reasoningEffort?: string;
  remoteControl?: boolean;
  tmuxSessionName?: string;
}

export interface SendMessageResult {
  /** A synchronous command already finished and needs no working indicator. */
  settled?: boolean;
  ok: boolean;
  error?: string;
  dispatchedVia?: string;
  runId?: string;
  /** True when the message was placed in a queue / held until the running turn finishes. */
  queued?: boolean;
  /**
   * The session is mid-turn and the harness cannot take a message without stopping it. The
   * dispatcher then holds the message and sends it when the turn ends; a steer never stops a turn.
   */
  holdUntilIdle?: boolean;
}

export interface StreamEvent {
  sessionId: string;
  runId: string;
  kind: 'start' | 'delta' | 'block' | 'done' | 'error';
  text?: string;
  /**
   * For `delta`: the harness's id for the message item the text belongs to, when it has one.
   * A change of itemId starts a new paragraph (two text items can follow each other with no
   * block between them).
   */
  itemId?: string;
  block?: UnifiedBlock;
  error?: string;
}

export interface TmuxCaptureResult {
  target: string;
  content: string;
  updatedAt: number;
  error?: string;
}

export interface OrganizeAction {
  type:
    | 'create_folder'
    | 'delete_folder'
    | 'rename_folder'
    | 'reorder_folders'
    | 'assign_folder'
    | 'move_section'
    | 'set_model'
    | 'pin'
    | 'unpin'
    | 'pin_top'
    | 'unpin_top'
    | 'rename_session'
    | 'tag_session'
    | 'hide_session'
    | 'unhide_session';
  folderId?: string | null;
  folderName?: string;
  folderColor?: string;
  folderIds?: string[];
  sectionName?: string | null;
  sectionOrder?: number;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  sessionId?: string;
  title?: string;
  tags?: string[];
}

export interface HarnessModelOption {
  contextWindowTokens?: number;
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  group?: string;
  /** Supported thinking / reasoning effort levels for this model, in ascending order. */
  reasoningLevels?: string[];
  /** Model's own default reasoning level (e.g. 'low', 'medium', 'high'). */
  defaultReasoningLevel?: string;
  /** Other IDs that mean this same model (e.g. `opus`, `claude-opus-5-5[1m]`), for matching a session's model. */
  aliases?: string[];
}

export interface HarnessProjectOption {
  name: string;
  path: string;
  harnesses: HarnessGroup[];
  lastUsedAt?: number;
}

export interface HarnessCatalog {
  models: Record<BuiltinHarnessGroup, HarnessModelOption[]> & Partial<Record<'acp', HarnessModelOption[]>>;
  /** Configured harness-level default reasoning effort (e.g. from ~/.codex/config.toml). */
  defaultReasoningEffort?: Partial<Record<HarnessGroup, string>>;
  projects: HarnessProjectOption[];
  /** ACP agents configured in ~/.config/super-harness/acp-agents.json, for the new-session picker. */
  acpAgents?: Array<{ id: string; name: string; models?: HarnessModelOption[] }>;
  updatedAt: number;
}

/** One ACP agent in ~/.config/super-harness/acp-agents.json. */
export interface AcpAgentDefinition {
  id: string;
  name?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** An agent plus what Superharness can see of it, for Settings → Harnesses. */
export interface AcpAgentStatus extends AcpAgentDefinition {
  /** Where the command resolves on PATH, or null when it is not found. */
  resolvedPath: string | null;
  liveSessions: number;
  totalSessions: number;
}

export interface AcpAgentTestResult {
  ok: boolean;
  agentName?: string;
  agentVersion?: string;
  canLoadSession?: boolean;
  /** How many models the agent reported for a new session. */
  modelCount?: number;
  error?: string;
  ms: number;
}

export interface AbortRunResult {
  ok: boolean;
  error?: string;
  method?: string;
  ownedByDesktop?: boolean;
}

export interface SessionSearchHit {
  sessionId: string;
  /**
   * Best matching transcript excerpt with `\u0001` / `\u0002` delimiters around
   * highlighted match terms (plain text, never raw HTML). Omitted when the match
   * came only from session metadata (title/summary/project).
   */
  snippet?: string;
  /** Speaker of the message containing `snippet`, when known. */
  snippetRole?: 'user' | 'assistant';
  /** Timestamp (ms) of the matching message, when known. */
  matchTimestamp?: number;
  /** Higher is more relevant (title/metadata match + FTS5 BM25 + recency). */
  score: number;
  matchedIn: 'title' | 'transcript' | 'both';
}

export interface SessionSearchOptions {
  harness?: string;
  limit?: number;
}

export interface SessionSearchResult {
  query: string;
  hits: SessionSearchHit[];
  /** True while the background indexer is still catching up on unindexed sessions. */
  indexing: boolean;
  indexedCount: number;
  totalCount: number;
}

export interface SuperHarnessApi {
  getBootstrap: () => Promise<{
    harnesses: HarnessDetection[];
    sessions: UnifiedSession[];
    state: SuperHarnessState;
    controlPort: number;
  }>;
  getHarnessCatalog: (force?: boolean) => Promise<HarnessCatalog>;
  /** ACP agents from acp-agents.json with PATH and session status. */
  getAcpAgents: () => Promise<{ configPath: string; agents: AcpAgentStatus[] }>;
  saveAcpAgents: (agents: AcpAgentDefinition[]) => Promise<{ ok: boolean; error?: string }>;
  testAcpAgent: (agent: AcpAgentDefinition) => Promise<AcpAgentTestResult>;
  createProjectDirectory: (
    parentDir: string,
    name: string
  ) => Promise<{ ok: boolean; path?: string; error?: string }>;
  refreshDiscovery: () => Promise<{
    harnesses: HarnessDetection[];
    sessions: UnifiedSession[];
  }>;
  searchSessions: (query: string, opts?: SessionSearchOptions) => Promise<SessionSearchResult>;
  getTranscript: (
    sessionId: string,
    limit?: number
  ) => Promise<SessionTranscriptResult>;
  watchSession: (
    paneId: string,
    sessionId: string | null,
    limit?: number
  ) => Promise<{ ok: boolean }>;
  captureTmux: (target: string) => Promise<TmuxCaptureResult>;
  saveAttachment: (
    dataUrl: string,
    filename?: string
  ) => Promise<ImageAttachment>;
  readClipboardImage: () => Promise<ImageAttachment | null>;
  /** Copies an image (by `sh-media://` URL, `data:` URL, or local path) to the OS clipboard. */
  copyImage: (src: string, filePath?: string) => Promise<boolean>;
  /** Opens a file picker for any file type; images come back with an inline preview. */
  pickAttachmentFiles: () => Promise<ImageAttachment[]>;
  /** Absolute path of a dropped/pasted File, or null when it has none (e.g. dragged from a browser). */
  getPathForFile: (file: File) => string | null;
  sendMessage: (
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[],
    opts?: { force?: boolean }
  ) => Promise<SendMessageResult>;
  queueMessage: (
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[]
  ) => Promise<SendMessageResult>;
  manageQueuedMessage: (sessionId: string, id: string, action: 'send' | 'remove') => Promise<SendMessageResult>;
  abortRun: (sessionId: string) => Promise<AbortRunResult>;
  startSession: (req: StartSessionRequest) => Promise<{
    ok: boolean;
    sessionId?: string;
    error?: string;
  }>;
  controlHarness: (
    harness: HarnessGroup,
    action: 'start_remote' | 'stop_remote' | 'open_desktop' | 'apply_setup' | 'open_login_terminal'
  ) => Promise<{ ok: boolean; output?: string; error?: string }>;
  organize: (actions: OrganizeAction[]) => Promise<SuperHarnessState>;
  archiveSession: (
    sessionId: string,
    opts?: { killTmux?: boolean }
  ) => Promise<{ ok: boolean; method?: string; error?: string }>;
  forkSession: (sessionId: string) => Promise<ForkSessionResult>;
  promoteToTmux: (
    sessionId: string
  ) => Promise<{ ok: boolean; tmuxSession?: string; error?: string }>;
  updateSettings: (
    patch: Partial<SuperHarnessSettings>
  ) => Promise<SuperHarnessState>;
  clearMasterHistory: () => Promise<SuperHarnessState>;
  /** Tells the host someone is using this window (throttled by the caller). */
  reportUserActivity: () => void;
  /** Whether phone pushes are being held right now. */
  getPhoneAlertsStatus: () => Promise<PhoneAlertsStatus>;
  onPhoneAlertsStatus: (cb: (status: PhoneAlertsStatus) => void) => () => void;
  /** Summarize every recently changed thread now (Settings → Thread summaries). */
  refreshSummaries: () => Promise<{
    ok: boolean;
    summarized: number;
    pending: number;
    costUsd?: number;
    tokens?: number;
    error?: string;
  }>;
  getSummaryStats: () => Promise<SummarizerUsageStats>;
  resetSummaryStats: () => Promise<SummarizerUsageStats>;
  pickDirectory: () => Promise<string | null>;
  getSystemApps: () => Promise<DetectedSystemApps>;
  readFilePreview: (
    filePath: string,
    startLine?: number,
    endLine?: number
  ) => Promise<FilePreviewData>;
  getSwarmBoard: (
    sessionId: string,
    opts?: { limit?: number }
  ) => Promise<SwarmBoardData | null>;
  openPath: (
    targetPath: string,
    mode?: 'auto' | 'internal' | 'editor' | 'file-manager' | 'terminal' | 'system',
    opts?: { line?: number; tmuxSession?: string }
  ) => Promise<{ ok: boolean; action?: 'internal' | 'launched'; error?: string }>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean }>;
  openInHarness: (sessionId: string) => Promise<{ ok: boolean; via?: string; error?: string }>;
  getUsage: (force?: boolean) => Promise<UsageSnapshot>;
  restartApp: (opts?: { build?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  /** Closes the window: hides it to the tray when Close to tray is on, otherwise quits. */
  closeWindow: () => Promise<{ ok: boolean }>;
  /** Whether this computer can start Superharness at login, and whether it does now. */
  getStartAtLogin: () => Promise<StartAtLoginState>;
  setStartAtLogin: (enabled: boolean) => Promise<StartAtLoginState & { error?: string }>;
  /** Checks the saved dictation server, or `draft` settings when given (Settings → Test). */
  getDictationStatus: (draft?: DictationSettings) => Promise<DictationStatus>;
  /** Sends recorded audio to the main process, which proxies it to the dictation server. */
  transcribeAudio: (audio: Uint8Array, mimeType: string) => Promise<DictationResult>;
  /** Built-in local Whisper dictation server management. */
  getLocalDictationState: (refreshHardware?: boolean) => Promise<LocalDictationState>;
  downloadLocalDictationModel: (modelId: string) => Promise<{ ok: boolean; error?: string }>;
  cancelLocalDictationDownload: () => Promise<{ ok: boolean }>;
  deleteLocalDictationModel: (modelId: string) => Promise<{ ok: boolean; error?: string }>;
  startLocalDictationServer: (opts?: Partial<LocalDictationSettings>) => Promise<{ ok: boolean; error?: string }>;
  stopLocalDictationServer: () => Promise<{ ok: boolean }>;
  onLocalDictationState: (cb: (state: LocalDictationState) => void) => () => void;
  onPushToTalkEvent?: (cb: (ev: PushToTalkKeyEvent) => void) => () => void;
  setShortcutRecording?: (active: boolean) => void;
  getMobileAccessInfo: () => Promise<MobileAccessInfo>;
  /** Starts pairing: a fresh one-time code plus the QR code that carries it. */
  openPairing: () => Promise<PairingSession | { error: string }>;
  closePairing: () => Promise<void>;
  revokePairedDevice: (deviceId: string) => Promise<boolean>;
  /** Turns off the legacy shared phone token for good (Settings → Mobile). */
  retireLegacyMobileToken: () => Promise<boolean>;
  onPairingEvent: (cb: (ev: PairingEvent) => void) => () => void;
  /** Checks every harness for a newer version now (normally every few hours). */
  checkHarnessUpdates: () => Promise<HarnessDetection[]>;
  startHarnessUpdate: (
    harness: HarnessGroup
  ) => Promise<{ ok: true; job: HarnessUpdateJob } | { ok: false; error: string }>;
  cancelHarnessUpdate: (harness: HarnessGroup) => Promise<boolean>;
  getHarnessUpdateJobs: () => Promise<HarnessUpdateJob[]>;
  onHarnessUpdate: (cb: (job: HarnessUpdateJob) => void) => () => void;
  onStreamEvent: (cb: (ev: StreamEvent) => void) => () => void;
  onTranscriptUpdated: (cb: (result: SessionTranscriptResult) => void) => () => void;
  onStateChanged: (cb: (state: SuperHarnessState) => void) => () => void;
  onUsageUpdated: (cb: (usage: UsageSnapshot) => void) => () => void;
  onCatalogUpdated: (cb: (catalog: HarnessCatalog) => void) => () => void;
  /** Main asks the window to show a session (e.g. after a desktop notification was clicked). */
  onOpenSession: (cb: (sessionId: string) => void) => () => void;
  /** Main forwards OS/window back/forward navigation commands (mouse side buttons, swipe, media keys). */
  onNavigateHistory: (cb: (direction: 'back' | 'forward') => void) => () => void;
  onSessionsUpdated: (
    cb: (payload: {
      harnesses: HarnessDetection[];
      sessions: UnifiedSession[];
    }) => void
  ) => () => void;
}

export interface UsageQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: number;
  delta24h?: number;
  windowMinutes?: number;
  /**
   * The last reading predates this window's most recent reset, so the real figure is unknown.
   * usedPercent is then 0 and resetsAt is the next reset; clients show the reading's age, no pace.
   */
  stale?: boolean;
}

export interface DailySpendPoint {
  date: string;
  dayLabel: string;
  spendUsd: number;
  tokens: number;
}

export interface HarnessUsageSummary {
  harness: HarnessGroup;
  updatedAt: number;
  planLabel?: string;
  /** Primary 0..100 fill percentage for the bar at the bottom of the harness tab */
  barPercent: number | null;
  /** True when barPercent is derived from local activity rather than an official quota % */
  barIsEstimated?: boolean;
  windows: UsageQuotaWindow[];
  creditsBalance?: number;
  spend5hUsd: number;
  spend24hUsd: number;
  spend7dUsd: number;
  spend14dUsd: number;
  tokens7d: number;
  dailySpend7d: DailySpendPoint[];
  spendIsEstimated: boolean;
  note?: string;
}

export type UsageSnapshot = Record<BuiltinHarnessGroup, HarnessUsageSummary>;

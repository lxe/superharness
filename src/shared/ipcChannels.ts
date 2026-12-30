import type { SuperHarnessApi } from './types';

/** Bridge methods that push events (`onX(cb) => unsubscribe`). */
export type EventMethod = Extract<keyof SuperHarnessApi, `on${string}`>;
/** Bridge methods that tell the main process something and expect no answer. */
export type SendMethod = 'reportUserActivity' | 'setShortcutRecording';
/** Bridge methods that call a main-process handler and return its answer. */
export type InvokeMethod = Exclude<keyof SuperHarnessApi, EventMethod | SendMethod | 'getPathForFile'>;

/**
 * The IPC channel behind each `window.superHarness` method, and whether web mode may call it.
 * The Electron preload and the browser bridge both build the API from these tables, so they
 * cannot drift. `web: false` channels act on the server's own desktop (dialogs, clipboard,
 * launching apps); the web server refuses them and the browser bridge uses a local stand-in.
 * A new method must pick a side here before it compiles.
 */
export const INVOKE_CHANNELS: { readonly [K in InvokeMethod]: { channel: string; web: boolean } } = {
  getBootstrap: { channel: 'sh:bootstrap', web: true },
  getHarnessCatalog: { channel: 'sh:catalog', web: true },
  getAcpAgents: { channel: 'sh:acp-agents', web: true },
  saveAcpAgents: { channel: 'sh:acp-agents-save', web: true },
  testAcpAgent: { channel: 'sh:acp-agent-test', web: true },
  createProjectDirectory: { channel: 'sh:create-project', web: true },
  refreshDiscovery: { channel: 'sh:refresh', web: true },
  searchSessions: { channel: 'sh:search-sessions', web: true },
  getTranscript: { channel: 'sh:transcript', web: true },
  watchSession: { channel: 'sh:watch-session', web: true },
  captureTmux: { channel: 'sh:capture-tmux', web: true },
  saveAttachment: { channel: 'sh:save-attachment', web: true },
  readClipboardImage: { channel: 'sh:read-clipboard-image', web: false },
  copyImage: { channel: 'sh:copy-image', web: false },
  pickAttachmentFiles: { channel: 'sh:pick-attachment-files', web: false },
  sendMessage: { channel: 'sh:send', web: true },
  queueMessage: { channel: 'sh:queue-message', web: true },
  manageQueuedMessage: { channel: 'sh:manage-queued-message', web: true },
  abortRun: { channel: 'sh:abort', web: true },
  startSession: { channel: 'sh:start-session', web: true },
  controlHarness: { channel: 'sh:control-harness', web: true },
  organize: { channel: 'sh:organize', web: true },
  archiveSession: { channel: 'sh:archive-session', web: true },
  forkSession: { channel: 'sh:fork-session', web: true },
  getPhoneAlertsStatus: { channel: 'sh:phone-alerts-status', web: true },
  promoteToTmux: { channel: 'sh:promote-tmux', web: true },
  updateSettings: { channel: 'sh:update-settings', web: true },
  clearMasterHistory: { channel: 'sh:clear-master', web: true },
  refreshSummaries: { channel: 'sh:refresh-summaries', web: true },
  getSummaryStats: { channel: 'sh:get-summary-stats', web: true },
  resetSummaryStats: { channel: 'sh:reset-summary-stats', web: true },
  pickDirectory: { channel: 'sh:pick-directory', web: false },
  getSystemApps: { channel: 'sh:system-apps', web: false },
  readFilePreview: { channel: 'sh:read-file-preview', web: true },
  getSwarmBoard: { channel: 'sh:swarm-board', web: true },
  openPath: { channel: 'sh:open-path', web: false },
  openExternalUrl: { channel: 'sh:open-external', web: false },
  openInHarness: { channel: 'sh:open-in-harness', web: false },
  getUsage: { channel: 'sh:get-usage', web: true },
  restartApp: { channel: 'sh:restart-app', web: false },
  closeWindow: { channel: 'sh:close-window', web: false },
  getStartAtLogin: { channel: 'sh:get-start-at-login', web: false },
  setStartAtLogin: { channel: 'sh:set-start-at-login', web: false },
  getDictationStatus: { channel: 'sh:dictation-status', web: true },
  transcribeAudio: { channel: 'sh:dictate', web: true },
  getLocalDictationState: { channel: 'sh:local-dictation-state', web: true },
  downloadLocalDictationModel: { channel: 'sh:local-dictation-download', web: true },
  cancelLocalDictationDownload: { channel: 'sh:local-dictation-cancel-download', web: true },
  deleteLocalDictationModel: { channel: 'sh:local-dictation-delete-model', web: true },
  startLocalDictationServer: { channel: 'sh:local-dictation-start', web: true },
  stopLocalDictationServer: { channel: 'sh:local-dictation-stop', web: true },
  getMobileAccessInfo: { channel: 'sh:mobile-info', web: true },
  openPairing: { channel: 'sh:pairing-open', web: true },
  closePairing: { channel: 'sh:pairing-close', web: true },
  revokePairedDevice: { channel: 'sh:revoke-device', web: true },
  retireLegacyMobileToken: { channel: 'sh:retire-legacy-mobile-token', web: true },
  checkHarnessUpdates: { channel: 'sh:harness-updates-check', web: true },
  startHarnessUpdate: { channel: 'sh:harness-update-start', web: true },
  cancelHarnessUpdate: { channel: 'sh:harness-update-cancel', web: true },
  getHarnessUpdateJobs: { channel: 'sh:harness-update-jobs', web: true },
};

/** Fire-and-forget channels (`ipcRenderer.send`). */
export const SEND_CHANNELS: { readonly [K in SendMethod]: { channel: string; web: boolean } } = {
  reportUserActivity: { channel: 'sh:user-activity', web: true },
  // Pauses the global push-to-talk key while Settings records a shortcut: server-side only.
  setShortcutRecording: { channel: 'sh:set-shortcut-recording', web: false },
};

export const EVENT_CHANNELS: { readonly [K in EventMethod]: string } = {
  onPhoneAlertsStatus: 'sh:phone-alerts',
  onLocalDictationState: 'sh:local-dictation-state',
  onPushToTalkEvent: 'sh:ptt-event',
  onHarnessUpdate: 'sh:harness-update',
  onPairingEvent: 'sh:pairing-event',
  onStreamEvent: 'sh:stream',
  onTranscriptUpdated: 'sh:transcript-updated',
  onStateChanged: 'sh:state-changed',
  onUsageUpdated: 'sh:usage-updated',
  onCatalogUpdated: 'sh:catalog-updated',
  onOpenSession: 'sh:open-session',
  onNavigateHistory: 'sh:navigate-history',
  onSessionsUpdated: 'sh:sessions-updated',
};

/** The only channels the web server will run. */
export const WEB_CHANNELS: ReadonlySet<string> = new Set(
  [...Object.values(INVOKE_CHANNELS), ...Object.values(SEND_CHANNELS)]
    .filter((c) => c.web)
    .map((c) => c.channel)
);

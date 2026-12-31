import { isJsonObject, readPrivateJson, writePrivateJson } from './store/privateJson';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, protocol, shell, type MenuItemConstructorOptions } from 'electron';
import {
  decodeImageDataUrl,
  extractLocalPathFromImageSrc,
  suggestSaveImageFilename,
} from './imageClipboard';
import { getMediaSnapshotCache } from './services/mediaSnapshotCache';
import { readSwarmBoard } from './services/swarmBoard';
import { buildMainWindowChromeOptions } from './windowOptions';
import { DesktopPresence, systemIdleSupported } from './services/desktopPresence';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type {
  AcpAgentDefinition,
  DictationResult,
  DictationSettings,
  HarnessGroup,
  MobileAccessInfo,
  MobileAddress,
  PairingSession,
  ImageAttachment,
  OrganizeAction,
  SessionSearchOptions,
  StartSessionRequest,
  StreamEvent,
  StartAtLoginState,
  SuperHarnessSettings,
  UnifiedBlock,
} from '../shared/types';
import { HarnessRegistry } from './adapters/registry';
import { resolveMasterHarness } from '../shared/harnessAvailability';
import { getDictationReadiness } from '../shared/dictationReadiness';
import { createProjectDirectory, HarnessCatalogService } from './services/catalogService';
import { ControlServer, redactStateForClients } from './services/controlServer';
import { LiveModelApplier } from './services/liveModelApplier';
import { checkDictationServer, mergeDictationSettings, transcribeAudio } from './services/dictation';
import { LocalDictationService } from './services/localDictation';
import { LocalHelperService } from './services/localHelper';
import {
  BeforeInputPushToTalkTracker,
  PushToTalkMonitor,
  resolvePushToTalkKeyForPlatform,
} from './services/pushToTalkMonitor';
import { PairingService } from './services/pairing';
import { BonjourAdvertiser } from './services/bonjourAdvertiser';
import { TailcatService } from './services/tailcatService';
import { buildPairingUrl, defaultDesktopName, mobileAddresses } from './services/mobileAccess';
import QRCode from 'qrcode';

// The app may be started from inside a tmux pane (e.g. a restart run from a terminal). Nothing it
// launches lives in that pane, so drop the pane before any child process can inherit it.
delete process.env.TMUX;
delete process.env.TMUX_PANE;
import { HarnessDispatcher } from './services/dispatcher';
import { LiveSyncService } from './services/liveSync';
import { LiveActivitySyncService } from './services/liveActivitySync';
import { MasterEngine } from './services/masterEngine';
import { PushNotifier, type PushSendPayload } from './services/pushNotifier';
import { removeControlEndpoint, writeControlEndpoint } from '../mcp/controlEndpoint';
import {
  detectSystemApps,
  openPathWithApp,
  openSessionInHarness,
  readFilePreview,
} from './services/systemLauncher';
import { SessionSummarizer, SUMMARY_SYSTEM_PROMPT } from './services/sessionSummarizer';
import { SearchIndexClient } from './services/searchIndexClient';
import { UsageService } from './services/usageService';
import { ConfigStore } from './store/configStore';
import { HarnessUpdateService } from './services/harnessUpdates';
import { closeSqlitePool } from './utils/sqlite';
import { detectPlainTextNeedsReply } from './utils/needsReply';
import {
  extractLastAssistantReply,
  notificationTextFromMarkdown,
  type NotificationTranscriptLike,
} from './utils/notificationText';
import { ensureRichPath, whichBinary } from './utils/system';
import { claudeTmuxRecords } from './adapters/claudeTmuxRevival';
import { ACP_AGENTS_PATH, loadAcpAgents, resolveAcpCommand, saveAcpAgents, testAcpAgent } from './adapters/acpAdapter';
import {
  ensureLoginAutostart,
  isLinuxAutostartEnabled,
  removeLinuxAutostart,
  writeLinuxAutostart,
} from './services/loginAutostart';
import { AppTray } from './services/appTray';
import { WebServer, type WebHandler } from './services/webServer';
import { staleWorkingIds, WorkingCompletionTracker } from './utils/workingSet';

// Ensure macOS/Linux GUI-launched packaged builds inherit Homebrew & user CLI bins
ensureRichPath();

// Guard against transient background promise/stream errors taking down the main process
process.on('uncaughtException', (err) => {
  console.error('[super-harness] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[super-harness] unhandledRejection:', reason);
});

// Expose our Electron PID to child agent processes (Codex, Claude, Antigravity, Muse)
// so running `scripts/launch-electron.mjs` or `npm run restart` from inside a session
// automatically delegates to the detached restart watchdog instead of dying mid-shutdown.
process.env.SUPER_HARNESS_APP_PID = String(process.pid);

let mainWindow: BrowserWindow | null = null;
let appliedUseSystemTitleBar: boolean | null = null;
const replacingWindows = new WeakSet<BrowserWindow>();
let pollTimer: NodeJS.Timeout | null = null;
let usageTimer: NodeJS.Timeout | null = null;
let restartInProgress = false;
/** Set once the app is really quitting, so the window's close isn't turned into hide-to-tray. */
let appQuitting = false;

function showMainWindow(): void {
  if (HEADLESS) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

const appTray = new AppTray({
  resourcesDir: path.join(app.getAppPath(), 'resources'),
  onShow: showMainWindow,
  onQuit: () => {
    appQuitting = true;
    app.quit();
  },
});

function syncTray(): void {
  if (HEADLESS) return;
  appTray.sync(store.getState().settings.closeToTray === true);
}

// The restart helper and session managers stop the app with SIGTERM. Quit for real then, even
// with Close to tray on, instead of letting the window's close turn into a hide.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    appQuitting = true;
    app.quit();
  });
}

/** The command that starts this same app, for the Linux autostart entry. */
function selfExecLine(): string {
  return [process.execPath, ...process.argv.slice(1)]
    .filter((a) => a !== '--restarted')
    .map((a) => (/\s/.test(a) ? `"${a}"` : a))
    .join(' ');
}

function getStartAtLogin(): StartAtLoginState {
  if (process.platform === 'linux') {
    return { supported: true, enabled: isLinuxAutostartEnabled() };
  }
  if ((process.platform === 'darwin' || process.platform === 'win32') && app.isPackaged) {
    return { supported: true, enabled: app.getLoginItemSettings().openAtLogin };
  }
  return { supported: false, enabled: false };
}

function setStartAtLogin(enabled: boolean): StartAtLoginState & { error?: string } {
  try {
    if (process.platform === 'linux') {
      if (enabled) writeLinuxAutostart(selfExecLine());
      else removeLinuxAutostart();
    } else if (getStartAtLogin().supported) {
      app.setLoginItemSettings({ openAtLogin: enabled });
    } else {
      return { ...getStartAtLogin(), error: 'Start at login needs the installed app' };
    }
    return getStartAtLogin();
  } catch (err) {
    return { ...getStartAtLogin(), error: err instanceof Error ? err.message : String(err) };
  }
}

async function scheduleDetachedRestart(opts?: {
  build?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  if (restartInProgress) {
    return { ok: true };
  }
  if (app.isPackaged) {
    restartInProgress = true;
    setTimeout(() => {
      app.relaunch();
      app.quit();
    }, 150);
    return { ok: true };
  }
  const repoRoot = path.resolve(__dirname, '../../..');
  const restartScript = path.join(repoRoot, 'scripts', 'restart-electron.mjs');
  if (!fs.existsSync(restartScript)) {
    return { ok: false, error: `Restart helper not found at ${restartScript}` };
  }

  restartInProgress = true;
  try {
    const nodeBin = await whichBinary('node');
    const runnerBin = nodeBin || process.execPath;
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      SUPER_HARNESS_ELECTRON_BIN: process.execPath,
    };
    if (!nodeBin) {
      workerEnv.ELECTRON_RUN_AS_NODE = '1';
    } else {
      delete workerEnv.ELECTRON_RUN_AS_NODE;
    }

    const args = [restartScript, '--worker', `--wait-pid=${process.pid}`];
    if (opts?.build) args.push('--build');

    const worker = spawn(runnerBin, args, {
      cwd: repoRoot,
      env: workerEnv,
      detached: true,
      stdio: 'ignore',
    });
    worker.unref();

    // If not rebuilding first, quit cleanly after the IPC/HTTP reply flushes;
    // when rebuilding, the detached worker keeps the app alive until `npm run build` succeeds.
    if (!opts?.build) {
      setTimeout(() => {
        app.quit();
      }, 150);
    }
    return { ok: true };
  } catch (err) {
    restartInProgress = false;
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'sh-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

function injectEmbedPreviewRuntime(html: string, token: string): string {
  const safeToken = JSON.stringify(token);
  const headInjection = `<style data-sh-embed-theme>
:root {
  color-scheme: dark;
  --background: #16171b;
  --content: #16171b;
  --card: #1d1f25;
  --sidebar: #131418;
  --card-border: rgba(255, 255, 255, 0.09);
  --border: rgba(255, 255, 255, 0.11);
  --foreground: #f4f4f5;
  --muted-foreground: #a1a1aa;
  --placeholder: #71717a;
  --code-foreground: #e4e4e7;
  --primary: #3b82f6;
  --primary-foreground: #ffffff;
  --secondary: #27272a;
  --secondary-foreground: #f4f4f5;
  --accent: #27272a;
  --link: #60a5fa;
  --success: #34d399;
  --warning: #fbbf24;
  --error: #f87171;
  --chart-1: #60a5fa;
  --chart-2: #34d399;
  --chart-3: #c084fc;
  --chart-4: #fbbf24;
  --chart-5: #f87171;
  --chart-6: #22d3ee;
}
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--foreground);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  font-size: 14px;
  overflow-x: hidden;
}
</style>
<script data-sh-embed-bridge>
(function () {
  var TOKEN = ${safeToken};
  var lastHeight = 0;
  function measureContentHeight() {
    try {
      var body = document.body;
      if (!body) return 0;
      var maxBottom = 0;
      var children = body.children;
      for (var i = 0; i < children.length; i++) {
        var el = children[i];
        if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
        var rect = el.getBoundingClientRect();
        if (rect.bottom > maxBottom) maxBottom = rect.bottom;
      }
      var h = Math.ceil(maxBottom > 0 ? maxBottom : body.offsetHeight || 0);
      return h;
    } catch (e) {
      return 0;
    }
  }
  function reportHeight() {
    var h = measureContentHeight();
    if (h > 0 && Math.abs(h - lastHeight) > 2) {
      lastHeight = h;
      window.parent.postMessage({ type: 'sh-embed-resize', token: TOKEN, height: h }, '*');
    }
  }
  try {
    var origClip = navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : null;
    var proxyWrite = function (text) {
      window.parent.postMessage({ type: 'sh-embed-copy', token: TOKEN, text: String(text || '') }, '*');
      return origClip ? origClip(text).catch(function () {}) : Promise.resolve();
    };
    if (navigator.clipboard) {
      try { navigator.clipboard.writeText = proxyWrite; } catch (e) {}
    } else {
      try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: proxyWrite } }); } catch (e) {}
    }
  } catch (e) {}
  window.addEventListener('load', function () {
    reportHeight();
    setTimeout(reportHeight, 150);
    setTimeout(reportHeight, 600);
    setTimeout(reportHeight, 1500);
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      var ro = new ResizeObserver(reportHeight);
      ro.observe(document.body);
      if (document.body.firstElementChild) {
        ro.observe(document.body.firstElementChild);
      }
    }
  });
  document.addEventListener('DOMContentLoaded', reportHeight);
})();
</script>`;

  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInjection}`);
  }
  return `${headInjection}\n${html}`;
}

const store = new ConfigStore();
const registry = new HarnessRegistry(store);
const usageService = new UsageService();
const catalogService = new HarnessCatalogService();
catalogService.setOnUpdated((catalog) => {
  broadcastToRenderer('sh:catalog-updated', catalog);
  controlServerRef?.broadcastEvent('catalog', catalog);
});

/** `SUPER_HARNESS_HEADLESS=1` runs without a window (pair it with `SUPER_HARNESS_WEB_PORT`). */
const HEADLESS = process.env.SUPER_HARNESS_HEADLESS === '1';
let webServer: WebServer | null = null;
const WEB_FILE = path.join(os.homedir(), '.config', 'super-harness', 'web.json');

function writeWebFile(host: string, port: number, token: string): string {
  const url = `http://${host}:${port}/?token=${token}`;
  writePrivateJson(WEB_FILE, { url, token });
  return url;
}

/**
 * Web mode, on when `SUPER_HARNESS_WEB_PORT` is set: the full UI in a browser. Binds
 * `SUPER_HARNESS_WEB_HOST` (default 127.0.0.1; put HTTPS in front for remote use). The token
 * comes from `SUPER_HARNESS_WEB_TOKEN` or is kept in ~/.config/super-harness/web.json, and
 * `superharness web-token --rotate` replaces it.
 */
async function startWebServer(): Promise<void> {
  const port = Number(process.env.SUPER_HARNESS_WEB_PORT || '');
  if (!Number.isInteger(port) || port <= 0) return;
  const host = process.env.SUPER_HARNESS_WEB_HOST || '127.0.0.1';
  let token = process.env.SUPER_HARNESS_WEB_TOKEN || '';
  if (!token) {
    try {
      token = String(readPrivateJson<{ token?: unknown }>(WEB_FILE, isJsonObject)?.token ?? '');
    } catch {
      // first run
    }
  }
  if (!token) token = crypto.randomBytes(24).toString('hex');
  writeWebFile(host, port, token);
  const server = new WebServer({
    host,
    port,
    token,
    rendererDir: path.resolve(__dirname, '../../../dist/renderer'),
    handlers: webHandlers,
    media: serveLocalMedia,
  });
  try {
    await server.start();
    webServer = server;
    console.log(`[web] UI at http://${host}:${port}/ (sign-in link in ${WEB_FILE})`);
  } catch (err) {
    console.error('[web] could not start', err);
  }
}

/** Replaces the web token: signed-in browsers are signed out and need the new link. */
function rotateWebToken(): { ok: boolean; url?: string; error?: string } {
  if (!webServer) return { ok: false, error: 'Web mode is off (set SUPER_HARNESS_WEB_PORT).' };
  const token = crypto.randomBytes(24).toString('hex');
  webServer.setToken(token);
  const url = writeWebFile(webServer.host, webServer.port, token);
  console.log('[web] token rotated');
  return { ok: true, url };
}

/** IPC handlers by channel, so web mode can call the same code (see WEB_CHANNELS). */
const webHandlers = new Map<string, WebHandler>();

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, fn);
  webHandlers.set(channel, (...args) => fn({} as Electron.IpcMainInvokeEvent, ...args));
}

function listen(channel: string, fn: (event: Electron.IpcMainEvent, ...args: any[]) => void): void {
  ipcMain.on(channel, fn);
  webHandlers.set(channel, (...args) => {
    fn({} as Electron.IpcMainEvent, ...args);
  });
}

function broadcastToRenderer(channel: string, payload: unknown): void {
  webServer?.broadcast(channel, payload);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return;
  try {
    wc.send(channel, payload);
  } catch {
    // Ignore transient disposal races if the renderer frame is unloading or restarting
  }
}

function classifyAttachmentKind(mimeType: string): 'image' | 'video' | 'file' {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('video/')) return 'video';
  return 'file';
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  json: 'application/json',
  zip: 'application/zip',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
};

function mimeTypeForPath(fp: string): string {
  return MIME_BY_EXT[path.extname(fp).toLowerCase().slice(1)] || 'application/octet-stream';
}

function saveRawBufferAttachment(
  buffer: Buffer,
  mimeType: string,
  filename?: string
): ImageAttachment & { sizeBytes: number; kind: 'image' | 'video' | 'file' } {
  const attachDir = path.join(os.homedir(), '.config', 'super-harness', 'attachments');
  fs.mkdirSync(attachDir, { recursive: true });
  const extMap: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'application/json': 'json',
  };
  const ext = extMap[mimeType.toLowerCase()] || 'bin';
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const safeName = (filename || `attachment-${id}.${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = path.join(attachDir, `${id}-${safeName}`);
  fs.writeFileSync(filePath, buffer);
  return {
    id,
    name: safeName,
    path: filePath,
    mimeType: mimeType || 'application/octet-stream',
    sizeBytes: buffer.length,
    kind: classifyAttachmentKind(mimeType),
  };
}

function saveDataUrlAttachment(dataUrl: string, filename?: string): ImageAttachment {
  const match = dataUrl.match(/^data:([a-zA-Z0-9.+/-]+);base64,(.+)$/);
  const mimeType = match?.[1] || 'image/png';
  const base64 = match?.[2] || '';
  const saved = saveRawBufferAttachment(Buffer.from(base64, 'base64'), mimeType, filename);
  return {
    ...saved,
    previewDataUrl: mimeType.startsWith('image/') ? dataUrl : undefined,
  };
}

const pushNotifier = new PushNotifier(() => store.getState().settings.mobileApi?.legacyPushKeyHex ?? '');
// Quiet phone while I'm here: pushes wait while someone is using this computer.
const desktopPresence = new DesktopPresence({
  systemIdleSeconds: () => (systemIdleSupported() ? powerMonitor.getSystemIdleTime() : null),
});
const phoneAlertsHolding = (): boolean =>
  Boolean(store.getState().settings.quietPhoneWhileActive) && desktopPresence.isActive();
pushNotifier.setHoldCheck(phoneAlertsHolding);
let lastPhoneAlertsHolding: boolean | null = null;
const publishPhoneAlertsStatus = (): void => {
  const holding = phoneAlertsHolding();
  if (holding === lastPhoneAlertsHolding) return;
  lastPhoneAlertsHolding = holding;
  broadcastToRenderer('sh:phone-alerts', { holding });
};
setInterval(publishPhoneAlertsStatus, 10_000).unref();
listen('sh:user-activity', () => {
  desktopPresence.noteActivity();
  publishPhoneAlertsStatus();
});
handle('sh:phone-alerts-status', () => ({ holding: phoneAlertsHolding() }));
store.subscribe(() => publishPhoneAlertsStatus());

/**
 * Shows a session event as an OS notification while the desktop window is not focused (phones get
 * the same event as a push). Clicking the notification brings the window up on that session.
 */
const openNotifications = new Set<Notification>();

function showDesktopNotification(payload: Pick<PushSendPayload, 'title' | 'body' | 'sessionId'>): void {
  if (HEADLESS || store.getState().settings.desktopNotifications === false) return;
  const focused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
  if (focused || !Notification.isSupported()) return;
  const n = new Notification({ title: payload.title, body: payload.body });
  // Electron drops a notification's events once the object is garbage-collected, so hold it
  // until it is clicked or closed.
  openNotifications.add(n);
  n.on('close', () => openNotifications.delete(n));
  n.on('click', () => {
    openNotifications.delete(n);
    showMainWindow();
    if (payload.sessionId) broadcastToRenderer('sh:open-session', payload.sessionId);
  });
  n.show();
}

let defaultHostName = os.hostname().replace(/\.local$/, '') || 'Desktop';
void defaultDesktopName().then((name) => {
  defaultHostName = name;
  void syncBonjour();
});
const bonjourAdvertiser = new BonjourAdvertiser();
let shortcutRecordingActive = false;
const beforeInputPttTracker = new BeforeInputPushToTalkTracker();
const pushToTalkMonitor = new PushToTalkMonitor({
  isWindowFocused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
  onEvent: (ev) => broadcastToRenderer('sh:ptt-event', ev),
});
function releaseBeforeInputPttIfHeld(): void {
  const release = beforeInputPttTracker.releaseIfHeld();
  if (release) broadcastToRenderer('sh:ptt-event', release);
}
function isDictationReadyForShortcuts(): boolean {
  const d = store.getState().settings.dictation;
  return getDictationReadiness(d, localDictation.getCachedState()).ready;
}
function syncPushToTalk(): void {
  const d = store.getState().settings.dictation;
  const ready = isDictationReadyForShortcuts();
  const enabled = Boolean(d?.pushToTalk) && ready;
  const keyCode = resolvePushToTalkKeyForPlatform(d?.pushToTalkKey);
  if (!enabled || (beforeInputPttTracker.getHeldCode() && beforeInputPttTracker.getHeldCode() !== keyCode)) {
    releaseBeforeInputPttIfHeld();
  }
  pushToTalkMonitor.sync({
    enabled,
    keyCode,
  });
}
const tailcatService = new TailcatService({
  onChange: (st) => {
    if (st.phase === 'running') {
      console.log('[Tailcat] tunnel ready (address hidden)');
    } else if (st.phase === 'error' && st.error) {
      console.warn('[Tailcat] error:', st.error);
    }
  },
});
async function syncTailcat(): Promise<void> {
  const mobile = store.getState().settings.mobileApi;
  const port = controlServer.mobilePort;
  const enabled = Boolean(mobile?.enabled && port > 0 && mobile.tailcat !== false);
  await tailcatService.sync({ enabled, port });
}
let mobileAddressCache: { at: number; list: MobileAddress[] } | null = null;
async function getMobileAddressesCached(force = false): Promise<MobileAddress[]> {
  if (!force && mobileAddressCache && Date.now() - mobileAddressCache.at < 15_000) return mobileAddressCache.list;
  const list = await mobileAddresses();
  mobileAddressCache = { at: Date.now(), list };
  return list;
}
/** Advertise over Bonjour only while the phone listener is up. */
async function syncBonjour(): Promise<void> {
  const port = controlServer.mobilePort;
  if (!port || !store.getState().settings.mobileApi?.enabled) {
    bonjourAdvertiser.sync(null);
    return;
  }
  const addresses = (await getMobileAddressesCached())
    .filter((a) => a.kind !== 'tailscale-dns')
    .map((a) => a.address);
  bonjourAdvertiser.sync({
    port,
    hostId: pairingService.hostId(),
    name: pairingService.hostName,
    addresses,
  });
}
const pairingService = new PairingService(store, {
  version: app.getVersion(),
  hostName: () => defaultHostName,
  onEvent: (ev) => broadcastToRenderer('sh:pairing-event', ev),
  onRevoke: (deviceId) => {
    controlServer.dropDeviceConnections(deviceId);
    pushNotifier.removePairedDevice(deviceId);
  },
  onLegacyTokenRetired: () => {
    controlServer.dropLegacyConnections();
    pushNotifier.removeLegacyRegistrations();
  },
});

const liveActivitySync = new LiveActivitySyncService({
  getMachineName: () => pairingService.hostName || defaultHostName,
  send: (payload) => pushNotifier.syncLiveActivity(payload),
});

async function openPairingSession(opts: { includeQr: boolean }): Promise<PairingSession | { error: string }> {
  const port = controlServerRef?.mobilePort ?? 0;
  if (!port) return { error: 'Turn on “Allow phones to connect” first.' };
  const mobile = store.getState().settings.mobileApi;
  if (mobile?.tailcat !== false) {
    if (tailcatService.getStatus().phase === 'stopped') {
      void syncTailcat();
    }
    await tailcatService.waitUntilReady(4000);
  }
  const hosts = (await getMobileAddressesCached()).map((a) => a.address);
  const tailcatAddress = tailcatService.getAddress();
  const { code, expiresAt } = pairingService.open();
  const url = buildPairingUrl({
    name: pairingService.hostName,
    hostId: pairingService.hostId(),
    port,
    code,
    hosts,
    tailcatAddress,
  });
  const qrDataUrl = opts.includeQr
    ? await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 360 })
    : '';
  return { code, expiresAt, url, qrDataUrl, hosts, tailcatAddress };
}
const workingTracker = new WorkingCompletionTracker();
const sessionNotifiedInputIds = new Set<string>();
const lastNotifiedCompletionBySession = new Map<string, { messageId?: string; body: string }>();

function getUnreadBadgeCount(ensureSessionId?: string): number {
  const sessions = registry.getCached().sessions;
  let count = 0;
  let ensuredCounted = false;
  for (const s of sessions) {
    if (s.id.startsWith('master:') || s.status === 'archived' || s.hidden) continue;
    if (s.unread) {
      count += 1;
      if (s.id === ensureSessionId) ensuredCounted = true;
    }
  }
  if (ensureSessionId && !ensureSessionId.startsWith('master:') && !ensuredCounted) {
    const target = sessions.find((s) => s.id === ensureSessionId);
    if (!target || (target.status !== 'archived' && !target.hidden)) {
      count += 1;
    }
  }
  return count;
}

function extractAssistantReply(transcript?: NotificationTranscriptLike<UnifiedBlock>): {
  messageId?: string;
  snippet: string;
} {
  return extractLastAssistantReply(transcript);
}

function isDuplicateCompletion(
  prev: { messageId?: string; body: string } | undefined,
  next: { messageId?: string; body: string }
): boolean {
  if (!prev) return false;
  if (next.messageId && prev.messageId && next.messageId === prev.messageId && next.body === prev.body) {
    return true;
  }
  return next.body !== 'Task completed' && prev.body === next.body;
}

async function notifyTaskCompleted(
  sessionId: string,
  transcript?: NotificationTranscriptLike<UnifiedBlock>
): Promise<void> {
  if (!sessionId || sessionId.startsWith('master:')) return;
  const sess = registry.getSession(sessionId);
  const prev = lastNotifiedCompletionBySession.get(sessionId);
  let inspectedTranscript = transcript;
  let reply = extractAssistantReply(transcript);

  // When triggered from discovery (or if the transcript hasn't flushed the newest reply yet),
  // give the harness a brief moment to flush its final assistant message to disk before reading.
  const needsFreshRead =
    !reply.snippet ||
    isDuplicateCompletion(prev, { messageId: reply.messageId, body: reply.snippet });
  if (needsFreshRead) {
    if (!transcript || prev) {
      await new Promise((r) => setTimeout(r, 450));
    }
    try {
      const fresh = await registry.getTranscript(sessionId, 8);
      inspectedTranscript = fresh;
      const freshReply = extractAssistantReply(fresh);
      if (freshReply.snippet) {
        reply = freshReply;
      }
    } catch {
      // fall back to preview below
    }
  }

  const inspectedMessages = inspectedTranscript?.messages ?? [];
  const plainReplyCheck =
    inspectedMessages.length > 0
      ? detectPlainTextNeedsReply(inspectedMessages)
      : { needsReply: false };
  if (inspectedMessages.length > 0) {
    registry.noteTranscriptForWaitingCheck(
      sessionId,
      inspectedMessages.map((m) => ({
        role: m.role,
        blocks: m.blocks,
        streaming: m.streaming,
        timestamp: m.timestamp ?? sess?.updatedAt ?? Date.now(),
      })),
      sess?.updatedAt ?? Date.now()
    );
    if (plainReplyCheck.needsReply && sess?.status !== 'waiting_input') {
      void refreshAndBroadcast();
    }
  }

  const body = reply.snippet || notificationTextFromMarkdown(sess?.preview ?? '') || 'Task completed';
  const nextSig = { messageId: reply.messageId, body };
  if (isDuplicateCompletion(prev, nextSig)) {
    return;
  }
  lastNotifiedCompletionBySession.set(sessionId, nextSig);

  const needsReply = plainReplyCheck.needsReply || sess?.status === 'waiting_input';
  const notifKind = needsReply ? 'input_needed' : 'task_completed';
  const baseTitle = sess?.title || (needsReply ? 'Needs reply' : 'Task completed');
  const notifTitle = needsReply && sess?.title ? `${sess.title} · Needs reply` : baseTitle;

  showDesktopNotification({ title: notifTitle, body, sessionId });
  const res = await pushNotifier.notify({
    kind: notifKind,
    sessionId,
    harness: sess?.harness,
    title: notifTitle,
    body,
    badge: getUnreadBadgeCount(sessionId),
  });
  if (res.results.length > 0) {
    console.log(
      `[push] ${notifKind} session=${sessionId} sent=${res.sent}/${res.results.length}`,
      res.results.map((r) => `${r.rid}:${r.status}${r.reason ? `(${r.reason})` : ''}`).join(',')
    );
  }
}

let controlServerRef: ControlServer | null = null;
let masterEngineRef: MasterEngine | null = null;
let liveSyncRef: LiveSyncService | null = null;

const activeStreamingSessionIds = new Set<string>();
const liveWorkingSessionIds = new Set<string>();
/** When each id entered liveWorkingSessionIds (see staleWorkingIds). */
const liveWorkingAddedAt = new Map<string, number>();
let lastBroadcastWorkingKey = '';

function getActiveWorkingSessionIds(): string[] {
  const merged = new Set<string>([...activeStreamingSessionIds, ...liveWorkingSessionIds]);
  for (const s of registry.getCached().sessions) {
    if (!s.id.startsWith('master:') && s.status === 'running') {
      merged.add(s.id);
    }
  }
  return Array.from(merged).sort();
}

function broadcastActivityIfChanged(): void {
  const workingSessionIds = getActiveWorkingSessionIds();
  const key = workingSessionIds.join(',');
  if (key === lastBroadcastWorkingKey) return;
  lastBroadcastWorkingKey = key;
  controlServerRef?.broadcastEvent('activity', { workingSessionIds });
  liveActivitySync.reconcile(registry.getCached().sessions, workingSessionIds);
}

const emitStream = (ev: StreamEvent) => {
  const isPendingQuestionBlock =
    ev.kind === 'block' &&
    ev.block?.type === 'question' &&
    !ev.block.answered &&
    !ev.block.questions.some((q) => Boolean(q.answer));

  if (isPendingQuestionBlock) {
    activeStreamingSessionIds.delete(ev.sessionId);
    liveWorkingSessionIds.delete(ev.sessionId);
    liveWorkingAddedAt.delete(ev.sessionId);
    void refreshAndBroadcast();
    if (!ev.sessionId.startsWith('master:') && !sessionNotifiedInputIds.has(ev.sessionId)) {
      sessionNotifiedInputIds.add(ev.sessionId);
      const sess = registry.getSession(ev.sessionId);
      const qText =
        ev.block?.type === 'question'
          ? ev.block.questions[0]?.question || 'Waiting for your choice'
          : 'Waiting for your choice';
      const title = sess?.title ? `${sess.title} · Needs input` : 'Needs input';
      showDesktopNotification({ title, body: qText, sessionId: ev.sessionId });
      void pushNotifier.notify({
        kind: 'input_needed',
        sessionId: ev.sessionId,
        harness: sess?.harness,
        title,
        body: qText,
        badge: getUnreadBadgeCount(ev.sessionId),
      });
    }
  } else if (ev.kind === 'start' || ev.kind === 'delta' || ev.kind === 'block') {
    if (ev.kind === 'start') {
      registry.clearPlainTextWaiting(ev.sessionId);
      sessionNotifiedInputIds.delete(ev.sessionId);
    }
    activeStreamingSessionIds.add(ev.sessionId);
    const now = Date.now();
    workingTracker.markWorking(ev.sessionId, now);
    liveActivitySync.noteSessionWorking(ev.sessionId, now);
  } else if (ev.kind === 'done' || ev.kind === 'error') {
    activeStreamingSessionIds.delete(ev.sessionId);
    if (ev.runId === 'abort') {
      liveWorkingSessionIds.delete(ev.sessionId);
      liveWorkingAddedAt.delete(ev.sessionId);
      workingTracker.clear(ev.sessionId);
    }
  }
  broadcastToRenderer('sh:stream', ev);
  controlServerRef?.broadcastEvent('stream', ev);
  broadcastActivityIfChanged();
};

// Mobile SSE + Desktop IPC dedup: compute changed sessions/harnesses once so neither
// the phone nor the Electron renderer wastes CPU re-cloning and reconciling unchanged lists.
let lastMobileSessionJsonById = new Map<string, string>();
let lastMobileSessionOrder = '';
let lastMobileHarnessesJson = '';
let rendererNeedsFullSessionsBroadcast = true;

function broadcastSessionsDeltaToMobile(
  harnesses: Awaited<ReturnType<HarnessRegistry['discover']>>['harnesses'],
  sessions: Awaited<ReturnType<HarnessRegistry['discover']>>['sessions'],
  activeWorkingSessionIds: string[]
): boolean {
  const nextById = new Map<string, string>();
  const upserts: typeof sessions = [];
  for (const s of sessions) {
    const json = JSON.stringify(s);
    nextById.set(s.id, json);
    if (lastMobileSessionJsonById.get(s.id) !== json) upserts.push(s);
  }
  const removedIds = Array.from(lastMobileSessionJsonById.keys()).filter((id) => !nextById.has(id));
  const order = sessions.map((s) => s.id).join('\n');
  const orderChanged = order !== lastMobileSessionOrder;
  const harnessesJson = JSON.stringify(harnesses);
  const harnessesChanged = harnessesJson !== lastMobileHarnessesJson;
  if (upserts.length === 0 && removedIds.length === 0 && !orderChanged && !harnessesChanged) {
    return false;
  }
  const isFirstBaseline = lastMobileSessionJsonById.size === 0;
  lastMobileSessionJsonById = nextById;
  lastMobileSessionOrder = order;
  lastMobileHarnessesJson = harnessesJson;
  // Clients always bootstrap (or resync after a host restart) before applying deltas,
  // so the very first snapshot after launch never needs to be pushed as a giant delta.
  if (!isFirstBaseline) {
    controlServerRef?.broadcastEvent('sessions_delta', {
      upserts,
      removedIds,
      order: orderChanged ? sessions.map((s) => s.id) : undefined,
      harnesses: harnessesChanged ? harnesses : undefined,
      activeWorkingSessionIds,
    });
  }
  return true;
}

// Drop duplicate transcript pushes (desktop + mobile panes watching the same session).
const lastTranscriptPushKeyBySession = new Map<string, string>();

let refreshInFlight: Promise<{
  harnesses: Awaited<ReturnType<HarnessRegistry['discover']>>['harnesses'];
  sessions: Awaited<ReturnType<HarnessRegistry['discover']>>['sessions'];
}> | null = null;

let pendingRefresh: ReturnType<HarnessRegistry["discover"]> | null = null;

function refreshAndBroadcast(force = false): NonNullable<typeof refreshInFlight> {
  if (refreshInFlight) {
    if (!force) return refreshInFlight;
    pendingRefresh ??= refreshInFlight.catch(() => undefined).then(() => {
      pendingRefresh = null;
      return refreshAndBroadcast(true);
    });
    return pendingRefresh;
  }
  refreshInFlight = registry
    .discover({ force })
    .then((result) => {
      // Drop sessions stuck as working because nothing watched them when they went idle.
      const now = Date.now();
      const byId = new Map(result.sessions.map((s) => [s.id, s]));
      for (const id of staleWorkingIds({
        working: liveWorkingSessionIds,
        addedAt: liveWorkingAddedAt,
        watched: liveSyncRef?.getWatchedSessionIds() ?? new Set(),
        discoveredRunning: (id) => (byId.has(id) ? byId.get(id)!.status === 'running' : undefined),
        now,
      })) {
        liveWorkingSessionIds.delete(id);
        liveWorkingAddedAt.delete(id);
      }
      // If discovery explicitly reports a session is awaiting interactive user input (and it was
      // not just dispatched moments ago), clear any stale working marker so the `?` indicator shows.
      for (const s of result.sessions) {
        if (
          s.status === 'waiting_input' &&
          !activeStreamingSessionIds.has(s.id) &&
          liveWorkingSessionIds.has(s.id) &&
          now - (liveWorkingAddedAt.get(s.id) ?? 0) > 3000
        ) {
          liveWorkingSessionIds.delete(s.id);
          liveWorkingAddedAt.delete(s.id);
        }
      }
      const activeSet = new Set<string>([...activeStreamingSessionIds, ...liveWorkingSessionIds]);
      const sessions = result.sessions.map((s) =>
        !s.id.startsWith('master:') && activeSet.has(s.id) ? { ...s, status: 'running' as const } : s
      );
      const activeWorkingSessionIds = Array.from(
        new Set([
          ...activeSet,
          ...sessions
            .filter((s) => !s.id.startsWith('master:') && s.status === 'running')
            .map((s) => s.id),
        ])
      ).sort();
      const completedFromDiscovery = workingTracker.reconcileDiscovery({
        runningIds: activeWorkingSessionIds,
        knownIds: new Set(byId.keys()),
        now,
      });
      for (const completedId of completedFromDiscovery) {
        void notifyTaskCompleted(completedId);
      }
      const decorated = { ...result, sessions };
      sessionSummarizer.noteSessions(sessions);
      searchIndex.noteSessions(sessions);
      void claudeTmuxRecords.noteSessions(sessions).catch(() => {});
      catalogService.prewarm(sessions);
      const changed = broadcastSessionsDeltaToMobile(
        result.harnesses,
        sessions,
        activeWorkingSessionIds
      );
      if (changed || rendererNeedsFullSessionsBroadcast) {
        rendererNeedsFullSessionsBroadcast = false;
        broadcastToRenderer('sh:sessions-updated', decorated);
      }
      lastBroadcastWorkingKey = activeWorkingSessionIds.join(',');
      liveActivitySync.reconcile(sessions, activeWorkingSessionIds, now);
      return decorated;
    })
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

const localHelper = new LocalHelperService();
localHelper.subscribe((state) => {
  broadcastToRenderer('sh:local-helper-state', state);
});

// One-line "doing now" summaries for list rows, written in batches by a small model at idle times.
const sessionSummarizer = new SessionSummarizer({
  loadTranscript: (sessionId, limit) => registry.getTranscript(sessionId, limit),
  getWorkingIds: () => getActiveWorkingSessionIds(),
  getConfig: () => ({
    enabled: store.getState().settings.summaries?.enabled ?? true,
    model: store.getState().settings.summaries?.model || 'claude-haiku-5-5',
    provider: store.getState().settings.summaries?.provider,
  }),
  callLocalModel: async (prompt) => {
    const settings = store.getState().settings.localHelper;
    const res = await localHelper.chatCompletion(SUMMARY_SYSTEM_PROMPT, prompt, {
      settings,
      maxTokens: 320,
    });
    return {
      text: res.text,
      costUsd: 0,
      usage: res.usage
        ? {
            inputTokens: res.usage.inputTokens,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: res.usage.outputTokens,
          }
        : undefined,
    };
  },
  onUpdated: () => {
    void refreshAndBroadcast();
  },
});
registry.setSummaryLookup((id) => sessionSummarizer.get(id));
registry.setSummaryEntryLookup((id) => sessionSummarizer.getEntry(id));

// Persistent incremental SQLite FTS5 full-text search index over all harness transcripts.
const searchIndex = new SearchIndexClient({
  dbPath: path.join(app.getPath('userData'), 'search-index.sqlite'),
  loadTranscript: (sessionId, limit) => registry.getTranscript(sessionId, limit),
  log: (line) => console.warn(`[search] ${line}`),
});

// Harness updates: installed vs latest per harness, and running each harness's own updater.
const harnessUpdates = new HarnessUpdateService({
  cacheFile: path.join(app.getPath('userData'), 'harness-updates.json'),
  getDetections: () => registry.getCached().harnesses,
  workingSessions: (harness) =>
    getActiveWorkingSessionIds().filter((id) => {
      const s = registry.getSession(id);
      return s ? s.harnessGroup === harness : id.startsWith(`${harness}:`);
    }).length,
  activeHostTurns: (harness) => registry.getDriver(harness)?.activeHostTurns?.() ?? 0,
  restartHosts: async (harness) => (await registry.getDriver(harness)?.restartHosts?.()) ?? [],
  refreshDetections: async () => (await refreshAndBroadcast()).harnesses,
  onInfoChanged: () => {
    void refreshAndBroadcast();
  },
  onJob: (job) => {
    broadcastToRenderer('sh:harness-update', job);
    controlServerRef?.broadcastEvent('harness_update', job);
    if (job.phase === 'done') {
      catalogService.invalidate();
      void catalogService.getCatalog(registry.getCached().sessions, true).catch(() => {});
    }
  },
});
registry.setUpdateLookup((detection) => harnessUpdates.infoFor(detection));

const markSessionDispatched = (sessionId: string) => {
  if (!sessionId.startsWith('master:')) {
    const now = Date.now();
    liveWorkingSessionIds.add(sessionId);
    liveWorkingAddedAt.set(sessionId, now);
    workingTracker.markWorking(sessionId, now);
    liveActivitySync.noteSessionWorking(sessionId, now);
    registry.clearPlainTextWaiting(sessionId);
    sessionNotifiedInputIds.delete(sessionId);
    broadcastActivityIfChanged();
  }
  if (liveSyncRef) {
    setTimeout(() => liveSyncRef?.notifyExternalActivity(sessionId), 400);
    setTimeout(() => liveSyncRef?.notifyExternalActivity(sessionId), 1500);
  }
};

const markSessionAborted = (sessionId: string) => {
  if (sessionId.startsWith('master:')) return;
  activeStreamingSessionIds.delete(sessionId);
  liveWorkingSessionIds.delete(sessionId);
  liveWorkingAddedAt.delete(sessionId);
  workingTracker.clear(sessionId);
  registry.invalidateTranscriptCache(sessionId);
  liveSyncRef?.notifyExternalActivity(sessionId);
  broadcastActivityIfChanged();
  void refreshAndBroadcast();
};

const dispatcher = new HarnessDispatcher(registry, store, emitStream, () => {
  void refreshAndBroadcast();
});
dispatcher.setIsWorkingLookup(
  (id) => activeStreamingSessionIds.has(id) || liveWorkingSessionIds.has(id)
);
dispatcher.setOnHeldChanged((id) => {
  registry.noteActivity(id);
  registry.invalidateTranscriptCache(id);
  liveSyncRef?.notifyExternalActivity(id);
});
dispatcher.setOnHeldDispatched((id) => {
  markSessionDispatched(id);
});
registry.setHeldMessagesLookup((id) => dispatcher.getHeldMessages(id));

// A model or effort picked for a terminal Claude takes effect by restarting it in place when idle.
const liveModelApplier = new LiveModelApplier({
  getSession: (id) => registry.getSession(id),
  apply: (id, change) => dispatcher.updateSessionConfig(id, change),
});

registry.setLivePickPendingLookup((id) => liveModelApplier.hasPending(id));

const localDictation = new LocalDictationService();
localDictation.subscribe((state) => {
  broadcastToRenderer('sh:local-dictation-state', state);
  syncPushToTalk();
});

const controlServer = new ControlServer(
  store,
  registry,
  dispatcher,
  async () => {
    await refreshAndBroadcast(true);
  },
  {
    getUsage: async (force) => usageService.getUsage(force),
    resolveDictationSettings: (saved, opts) =>
      localDictation.resolveEffectiveSettingsAsync(saved, opts?.waitForReady ? 15_000 : 0),
    getLocalDictationState: () => localDictation.getCachedState(),
    onOrganize: (actions) => liveModelApplier.note(actions),
    getCatalog: async (force) => {
      let { sessions } = registry.getCached();
      if (sessions.length === 0) {
        sessions = (await registry.discover()).sessions;
      }
      return catalogService.getCatalog(sessions, force);
    },
    getCatalogStats: () => catalogService.getStats(),
    sendMessage: async (sessionId, prompt, attachments, opts) => {
      if (sessionId === 'master:root' && masterEngineRef) {
        return masterEngineRef.handlePrompt(prompt, attachments);
      }
      const res = await dispatcher.sendToSession(sessionId, prompt, attachments, opts);
      if (res.ok && !res.queued && !res.settled) {
        markSessionDispatched(sessionId);
      }
      return res;
    },
    onMessageSent: (sessionId) => {
      markSessionDispatched(sessionId);
    },
    abortRun: async (sessionId) => {
      if (sessionId === 'master:root' && masterEngineRef) {
        return { ok: masterEngineRef.abort() };
      }
      const res = await dispatcher.abort(sessionId);
      if (res.ok) markSessionAborted(sessionId);
      return res;
    },
    saveAttachment: async (dataUrl, filename) => saveDataUrlAttachment(dataUrl, filename),
    saveRawAttachment: async (buffer, mimeType, filename) =>
      saveRawBufferAttachment(buffer, mimeType, filename),
    queueMessage: async (sessionId, prompt, attachments) => {
      if (sessionId === 'master:root' && masterEngineRef) {
        return masterEngineRef.handlePrompt(prompt, attachments);
      }
      return dispatcher.queueToSession(sessionId, prompt, attachments);
    },
    manageQueuedMessage: async (sessionId, id, action) => {
      const res = await dispatcher.manageQueuedMessage(sessionId, id, action);
      registry.noteActivity(sessionId);
      registry.invalidateTranscriptCache(sessionId);
      liveSyncRef?.notifyExternalActivity(sessionId);
      if (res.ok && action === 'send' && !res.queued && !res.settled) {
        markSessionDispatched(sessionId);
      }
      return res;
    },
    registerPushDevice: (opts) => pushNotifier.registerDevice(opts),
    startHarnessUpdate: (harness) => harnessUpdates.startUpdate(harness),
    cancelHarnessUpdate: (harness) => harnessUpdates.cancel(harness),
    getHarnessUpdateJobs: () => harnessUpdates.jobs(),
    pairing: pairingService,
    openPairing: async () => {
      const res = await openPairingSession({ includeQr: false });
      if ('error' in res) return res;
      const { qrDataUrl: _ignored, ...rest } = res;
      return rest;
    },
    sendTestPush: (opts) =>
      pushNotifier.notify(
        {
          kind: 'test',
          title: opts?.title || 'Superharness',
          body: opts?.body || 'Push notifications are connected and working.',
          badge: Math.max(1, getUnreadBadgeCount()),
        },
        { bypassCooldown: true }
      ),
    readFilePreview: async (filePath, startLine, endLine) =>
      readFilePreview(filePath, startLine, endLine),
    watchSession: async (paneId, sessionId, limit) => {
      if (liveSyncRef) {
        await liveSyncRef.watchPane(paneId, sessionId, limit ?? 80);
      }
    },
    getActiveWorkingSessionIds: () => getActiveWorkingSessionIds(),
    getMobileEndpoints: async () => ({
      addresses: await getMobileAddressesCached(),
      port: controlServerRef?.mobilePort ?? 0,
      tailcatAddress: tailcatService.getAddress(),
    }),
    restartApp: async (opts) => scheduleDetachedRestart(opts),
    rotateWebToken: () => rotateWebToken(),
    refreshSummaries: async (opts) => sessionSummarizer.refresh(opts),
    getSummaries: () => sessionSummarizer.getAll(),
    searchSessions: (query, opts) => {
      const cached = registry.getCached();
      if (cached.sessions.length > 0 && !searchIndex.hasSessions) {
        searchIndex.noteSessions(cached.sessions);
      }
      return searchIndex.search(query, opts);
    },
  }
);
controlServerRef = controlServer;

const liveSync = new LiveSyncService(
  registry,
  () => {
    void refreshAndBroadcast();
  },
  (transcript) => {
    searchIndex.noteTranscript(transcript.sessionId, transcript.messages, transcript.sourceMtimeMs);
    if (typeof transcript.liveActivity?.isWorking === 'boolean') {
      const wasWorking = liveWorkingSessionIds.has(transcript.sessionId);
      const now = Date.now();
      liveActivitySync.noteSessionFocus(transcript.sessionId, transcript.liveActivity.focus);
      if (transcript.liveActivity.isWorking) {
        liveWorkingSessionIds.add(transcript.sessionId);
        if (!wasWorking) liveWorkingAddedAt.set(transcript.sessionId, now);
        if (!workingTracker.has(transcript.sessionId)) {
          workingTracker.markWorking(transcript.sessionId, now);
          liveActivitySync.noteSessionWorking(transcript.sessionId, now);
          sessionNotifiedInputIds.delete(transcript.sessionId);
        }
      } else {
        liveWorkingSessionIds.delete(transcript.sessionId);
        liveWorkingAddedAt.delete(transcript.sessionId);
        if (workingTracker.markIdleAndCheckCompleted(transcript.sessionId, now)) {
          void notifyTaskCompleted(transcript.sessionId, transcript);
        }
      }
      broadcastActivityIfChanged();
    }
    const lastMsgForPush = transcript.messages[transcript.messages.length - 1];
    // Only native harness question tool calls trigger mid-turn push notifications here;
    // synthesized plain-text questions (`inferred: true`) are notified once via `notifyTaskCompleted`.
    const hasOpenQuestion = Boolean(
      lastMsgForPush?.blocks.some((b) => b.type === 'question' && !b.answered && !b.inferred)
    );
    if (hasOpenQuestion) {
      const qBlock = lastMsgForPush?.blocks.find(
        (b) => b.type === 'question' && !b.answered && !b.inferred
      );
      const qText =
        qBlock && qBlock.type === 'question' && qBlock.questions?.[0]?.question
          ? qBlock.questions[0].question.slice(0, 160)
          : 'Waiting for your response';
      liveActivitySync.noteOpenQuestion(transcript.sessionId, qText);
      liveActivitySync.reconcile(registry.getCached().sessions, getActiveWorkingSessionIds());
      if (!sessionNotifiedInputIds.has(transcript.sessionId)) {
        sessionNotifiedInputIds.add(transcript.sessionId);
        const sess = registry.getSession(transcript.sessionId);
        showDesktopNotification({ title: `${sess?.title || 'Agent'} needs input`, body: qText, sessionId: transcript.sessionId });
        void pushNotifier.notify({
          kind: 'input_needed',
          sessionId: transcript.sessionId,
          harness: sess?.harness,
          title: `${sess?.title || 'Agent'} needs input`,
          body: qText,
          badge: getUnreadBadgeCount(transcript.sessionId),
        });
      }
    } else {
      liveActivitySync.clearOpenQuestion(transcript.sessionId);
      liveActivitySync.reconcile(registry.getCached().sessions, getActiveWorkingSessionIds());
    }
    broadcastToRenderer('sh:transcript-updated', transcript);
    const lastMsg = transcript.messages[transcript.messages.length - 1];
    const lastBlock = lastMsg?.blocks[lastMsg.blocks.length - 1];
    const lastBlockLen =
      lastBlock && 'text' in lastBlock && typeof lastBlock.text === 'string'
        ? lastBlock.text.length
        : lastBlock && 'output' in lastBlock && typeof lastBlock.output === 'string'
          ? lastBlock.output.length
          : 0;
    const la = transcript.liveActivity;
    const stableActivityKey = la
      ? (() => {
          const { lastEventAt: _ignored, ...stable } = la;
          return JSON.stringify(stable);
        })()
      : '';
    const pushKey = [
      transcript.totalCount,
      transcript.messages.length,
      lastMsg?.id ?? '',
      lastMsg?.blocks.length ?? 0,
      lastBlockLen,
      stableActivityKey,
    ].join('|');
    if (lastTranscriptPushKeyBySession.get(transcript.sessionId) === pushKey) return;
    lastTranscriptPushKeyBySession.set(transcript.sessionId, pushKey);
    controlServer.broadcastEvent('transcript', transcript);
    controlServer.broadcastEvent('transcript_updated', {
      sessionId: transcript.sessionId,
      totalCount: transcript.totalCount,
      liveActivity: transcript.liveActivity,
    });
  }
);
liveSyncRef = liveSync;
// A session counts as read while it is open on the phone (mobile:<client> panes exist only
// while that client is connected) or in a desktop pane while the window has focus.
registry.setReadingLookup(() => {
  const desktopFocused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
  return liveSync.getWatchedSessionIds(
    (paneId) => paneId.startsWith('mobile:') || (desktopFocused && !paneId.startsWith('mobile'))
  );
});
for (const driver of registry.getDrivers()) {
  driver.setActivitySink?.((sessionId) => {
    registry.noteActivity(sessionId);
    liveSync.notifyExternalActivity(sessionId);
  });
}

const masterEngine = new MasterEngine(
  store,
  registry,
  dispatcher,
  controlServer,
  emitStream,
  async () => {
    await refreshAndBroadcast(true);
  }
);
masterEngineRef = masterEngine;

store.subscribe((state) => {
  broadcastToRenderer('sh:state-changed', redactStateForClients(state));
  controlServer.broadcastEvent('state', state);
  schedulePolling(state.settings.pollIntervalMs);
  syncPushToTalk();
  const wantSystemTitleBar = state.settings.useSystemTitleBar === true;
  if (
    !HEADLESS &&
    mainWindow &&
    !mainWindow.isDestroyed() &&
    appliedUseSystemTitleBar !== null &&
    wantSystemTitleBar !== appliedUseSystemTitleBar
  ) {
    recreateMainWindow();
  }
  void controlServer.syncMobileListener(state.settings.mobileApi).then(() => {
    void syncBonjour();
    void syncTailcat();
  });
});

function schedulePolling(intervalMs: number): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (intervalMs === 0) return;
  const safeMs = Math.max(1000, Math.min(intervalMs || 5000, 60000));
  pollTimer = setInterval(() => {
    void refreshAndBroadcast();
  }, safeMs);
}

function createWindow(opts?: {
  bounds?: Electron.Rectangle;
  maximized?: boolean;
  show?: boolean;
}): BrowserWindow {
  const useSystemTitleBar = store.getState().settings.useSystemTitleBar === true;
  const chromeOptions = buildMainWindowChromeOptions({
    useSystemTitleBar,
    platform: process.platform,
  });
  const win = new BrowserWindow({
    width: opts?.bounds?.width ?? 1480,
    height: opts?.bounds?.height ?? 920,
    ...(opts?.bounds ? { x: opts.bounds.x, y: opts.bounds.y } : {}),
    minWidth: 980,
    minHeight: 640,
    title: 'Superharness',
    icon: path.join(app.getAppPath(), 'resources', 'icon.png'),
    backgroundColor: '#16171b',
    show: opts?.show ?? true,
    ...chromeOptions,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow = win;
  appliedUseSystemTitleBar = useSystemTitleBar;

  if (opts?.maximized) {
    win.maximize();
  }

  // Opening the window marks the visible session read right away.
  win.on('focus', () => {
    desktopPresence.noteActivity();
    publishPhoneAlertsStatus();
    void refreshAndBroadcast();
  });

  win.on('blur', releaseBeforeInputPttIfHeld);
  win.on('hide', releaseBeforeInputPttIfHeld);
  win.on('minimize', releaseBeforeInputPttIfHeld);

  // Forward OS-level Back/Forward mouse buttons and trackpad swipes to chat navigation history
  win.on('app-command', (_event, cmd) => {
    if (cmd === 'browser-backward') {
      broadcastToRenderer('sh:navigate-history', 'back');
    } else if (cmd === 'browser-forward') {
      broadcastToRenderer('sh:navigate-history', 'forward');
    }
  });
  win.on('swipe', (_event, direction) => {
    if (direction === 'left') {
      broadcastToRenderer('sh:navigate-history', 'back');
    } else if (direction === 'right') {
      broadcastToRenderer('sh:navigate-history', 'forward');
    }
  });

  // Suppress non-modifier push-to-talk keys (such as Linux CapsLock -> Compose) in Chromium
  // only while dictation is enabled, downloaded, warmed, and ready. Never preventDefault on
  // modifier keys (Alt/Ctrl/Shift/Meta) so OS/Chromium modifier state can never stick.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      if (input.key === 'BrowserBack') {
        event.preventDefault();
        broadcastToRenderer('sh:navigate-history', 'back');
        return;
      }
      if (input.key === 'BrowserForward') {
        event.preventDefault();
        broadcastToRenderer('sh:navigate-history', 'forward');
        return;
      }
    }
    const outcome = beforeInputPttTracker.handleInput(input, {
      enabled: pushToTalkMonitor.isEnabled(),
      ready: isDictationReadyForShortcuts(),
      shortcutRecording: shortcutRecordingActive,
      pttKey: pushToTalkMonitor.getActiveKeyCode(),
      nativeActive: pushToTalkMonitor.isNativeActive(),
    });
    if (outcome.preventDefault) event.preventDefault();
    if (outcome.emit) broadcastToRenderer('sh:ptt-event', outcome.emit);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Native right-click context menu for images (Copy Image, Save Image As…, Copy Path, Open)
  // plus standard clipboard actions on selected text and editable inputs.
  win.webContents.on('context-menu', (_event, params) => {
    if (params.mediaType === 'image') {
      const extracted = extractLocalPathFromImageSrc(params.srcURL);
      const localPath = extracted ? resolveLocalMediaPath(extracted) : null;
      const template: MenuItemConstructorOptions[] = [
        {
          label: 'Copy Image',
          click: () => {
            copyImageToClipboard(params.srcURL, localPath ?? undefined, () => {
              win.webContents.copyImageAt(params.x, params.y);
            });
          },
        },
        {
          label: 'Save Image As…',
          click: () => {
            void saveImageFromSrc(win, params.srcURL, localPath);
          },
        },
      ];
      if (localPath) {
        template.push(
          { type: 'separator' },
          {
            label: 'Copy Image Path',
            click: () => {
              clipboard.writeText(localPath);
            },
          },
          {
            label: 'Open in Default App',
            click: () => {
              void shell.openPath(localPath);
            },
          }
        );
      }
      Menu.buildFromTemplate(template).popup({ window: win });
      return;
    }

    if (params.isEditable) {
      const template: MenuItemConstructorOptions[] = [
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      ];
      Menu.buildFromTemplate(template).popup({ window: win });
      return;
    }

    if (params.selectionText.trim().length > 0) {
      Menu.buildFromTemplate([{ role: 'copy' }]).popup({ window: win });
    }
  });

  // Auto-recover if the Chromium renderer process ever crashes (e.g. GPU reset or memory spike)
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    console.error(`[super-harness] renderer process gone (${details.reason}); reloading window`);
    setTimeout(() => {
      if (!win.isDestroyed()) {
        const devUrl = process.env.VITE_DEV_SERVER_URL;
        if (devUrl) {
          void win.loadURL(devUrl);
        } else {
          void win.loadFile(
            path.resolve(__dirname, '../../../dist/renderer/index.html')
          );
        }
      }
    }, 300);
  });

  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) {
      console.error(`[renderer-error] ${message} (${sourceId}:${line})`);
    }
  });

  // Never allow clicking file:// or http(s):// links inside markdown to hijack the Electron window!
  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl && url.startsWith(devUrl)) return;
    if (url.includes('/dist/renderer/index.html')) return;
    event.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    const indexHtml = path.resolve(__dirname, '../../../dist/renderer/index.html');
    void win.loadFile(indexHtml);
  }

  // Close to tray: closing hides the window while the tray icon is up; quitting closes it for real.
  win.on('close', (event) => {
    if (appQuitting || restartInProgress || replacingWindows.has(win)) return;
    if (store.getState().settings.closeToTray === true && appTray.active) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

function recreateMainWindow(): void {
  const prev = mainWindow;
  if (!prev || prev.isDestroyed()) {
    createWindow();
    return;
  }
  const wasMaximized = prev.isMaximized();
  const bounds = prev.getNormalBounds();
  replacingWindows.add(prev);

  const next = createWindow({ bounds, maximized: wasMaximized, show: false });
  let finished = false;
  const finishSwap = () => {
    if (finished) return;
    finished = true;
    clearTimeout(fallbackTimer);
    if (!next.isDestroyed()) {
      next.show();
      next.focus();
    }
    if (!prev.isDestroyed()) {
      prev.destroy();
    }
  };
  const fallbackTimer = setTimeout(finishSwap, 1500);
  next.once('ready-to-show', finishSwap);
}

function registerIpcHandlers(): void {
  listen('sh:set-shortcut-recording', (_ev, active: boolean) => {
    shortcutRecordingActive = Boolean(active);
    if (shortcutRecordingActive) releaseBeforeInputPttIfHeld();
  });

  handle('sh:bootstrap', async () => {
    rendererNeedsFullSessionsBroadcast = false;
    const { harnesses, sessions } = await registry.discoverOrJoin();
    // Warm model/project catalog in the background so New Conversation opens instantaneously
    void catalogService.getCatalog(sessions);
    return {
      harnesses,
      sessions,
      state: redactStateForClients(store.getState()),
      controlPort: controlServer.port,
    };
  });

  handle('sh:catalog', async (_ev, force?: boolean) => {
    let { sessions } = registry.getCached();
    if (sessions.length === 0) {
      sessions = (await registry.discover()).sessions;
    }
    return catalogService.getCatalog(sessions, Boolean(force));
  });

  handle('sh:acp-agents', async () => {
    const { sessions } = await registry.discover();
    const acp = sessions.filter((sess) => sess.harness === 'acp');
    return {
      configPath: ACP_AGENTS_PATH,
      agents: loadAcpAgents().map((a) => {
        const mine = acp.filter((sess) => sess.tags?.[0] === a.id);
        return {
          ...a,
          resolvedPath: resolveAcpCommand(a.command),
          liveSessions: mine.filter((sess) => sess.isLive).length,
          totalSessions: mine.length,
        };
      }),
    };
  });

  handle('sh:acp-agents-save', async (_ev, agents: AcpAgentDefinition[]) => {
    const res = saveAcpAgents(agents);
    if (res.ok) {
      // The new-session picker reads the agent list from the catalog.
      catalogService.invalidate();
      void refreshAndBroadcast();
    }
    return res;
  });

  handle('sh:acp-agent-test', async (_ev, agent: AcpAgentDefinition) => testAcpAgent(agent));

  handle('sh:create-project', async (_ev, parentDir: string, name: string) => {
    const res = createProjectDirectory(parentDir, name);
    if (res.ok) catalogService.invalidate();
    return res;
  });

  handle('sh:refresh', async () => {
    return refreshAndBroadcast(true);
  });

  handle('sh:harness-updates-check', async () => {
    await harnessUpdates.checkAll(true);
    return (await refreshAndBroadcast(true)).harnesses;
  });

  handle('sh:harness-update-start', async (_ev, harness: HarnessGroup) =>
    harnessUpdates.startUpdate(harness)
  );

  handle('sh:harness-update-cancel', async (_ev, harness: HarnessGroup) =>
    harnessUpdates.cancel(harness)
  );

  handle('sh:harness-update-jobs', async () => harnessUpdates.jobs());

  handle('sh:transcript', async (_ev, sessionId: string, limit?: number) => {
    const tr = await registry.getTranscript(sessionId, limit ?? 120);
    searchIndex.noteTranscript(tr.sessionId, tr.messages, tr.sourceMtimeMs);
    return tr;
  });

  handle('sh:search-sessions', async (_ev, query: string, opts?: SessionSearchOptions) => {
    const cached = registry.getCached();
    if (cached.sessions.length > 0 && !searchIndex.hasSessions) {
      searchIndex.noteSessions(cached.sessions);
    }
    // One channel per window: a newer keystroke replaces a search still waiting.
    const senderId = (_ev as { sender?: { id?: number } } | undefined)?.sender?.id;
    return searchIndex.search(query, opts, `sidebar:${senderId ?? 'web'}`);
  });

  handle(
    'sh:watch-session',
    async (_ev, paneId: string, sessionId: string | null, limit?: number) => {
      await liveSync.watchPane(paneId, sessionId, limit ?? 60);
      return { ok: true };
    }
  );

  handle('sh:capture-tmux', async (_ev, target: string) => {
    return registry.captureTmux(target);
  });

  handle(
    'sh:save-attachment',
    async (_ev, dataUrl: string, filename?: string): Promise<ImageAttachment> => {
      return saveDataUrlAttachment(dataUrl, filename);
    }
  );

  handle('sh:read-clipboard-image', async (): Promise<ImageAttachment | null> => {
    try {
      const img = clipboard.readImage();
      if (!img.isEmpty()) {
        const png = img.toPNG();
        if (png.length > 0) {
          const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
          return saveDataUrlAttachment(dataUrl, `clipboard-${Date.now()}.png`);
        }
      }
    } catch {
      // ignore clipboard read errors
    }
    return null;
  });

  handle('sh:copy-image', async (_ev, src: string, filePath?: string): Promise<boolean> => {
    return copyImageToClipboard(src, filePath);
  });

  // Attach any file. Images get an inline preview; other files are referenced by their path
  // (never copied or read here), and the dispatcher hands agents the path.
  handle('sh:pick-attachment-files', async (): Promise<ImageAttachment[]> => {
    if (!mainWindow) return [];
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled) return [];
    const out: ImageAttachment[] = [];
    for (const fp of res.filePaths) {
      try {
        const mimeType = mimeTypeForPath(fp);
        const isImage = mimeType.startsWith('image/');
        out.push({
          id: crypto.randomBytes(6).toString('hex'),
          name: path.basename(fp),
          path: fp,
          mimeType,
          previewDataUrl: isImage
            ? `data:${mimeType};base64,${fs.readFileSync(fp).toString('base64')}`
            : undefined,
        });
      } catch {
        // ignore unreadable file
      }
    }
    return out;
  });

  handle(
    'sh:send',
    async (
      _ev,
      sessionId: string,
      prompt: string,
      attachments?: ImageAttachment[],
      opts?: { force?: boolean }
    ) => {
      if (sessionId === 'master:root') {
        return masterEngine.handlePrompt(prompt, attachments);
      }
      const res = await dispatcher.sendToSession(sessionId, prompt, attachments, opts);
      if (res.ok && !res.queued && !res.settled) {
        markSessionDispatched(sessionId);
      }
      return res;
    }
  );

  handle(
    'sh:queue-message',
    async (_ev, sessionId: string, prompt: string, attachments?: ImageAttachment[]) => {
      return dispatcher.queueToSession(sessionId, prompt, attachments);
    }
  );

  handle('sh:manage-queued-message', async (_ev, sessionId: string, id: string, action: 'send' | 'remove') => {
    if (action !== 'send' && action !== 'remove') return { ok: false, error: 'Invalid queue action.' };
    const res = await dispatcher.manageQueuedMessage(sessionId, id, action);
    registry.noteActivity(sessionId);
    registry.invalidateTranscriptCache(sessionId);
    liveSyncRef?.notifyExternalActivity(sessionId);
    if (res.ok && action === 'send' && !res.queued && !res.settled) markSessionDispatched(sessionId);
    return res;
  });

  handle('sh:abort', async (_ev, sessionId: string) => {
    console.log(`[abort] session=${sessionId} from=desktop-window`);
    if (sessionId === 'master:root') {
      return { ok: masterEngine.abort() };
    }
    const res = await dispatcher.abort(sessionId);
    if (res.ok) markSessionAborted(sessionId);
    return res;
  });

  handle('sh:start-session', async (_ev, req: StartSessionRequest) => {
    const res = await dispatcher.startNewSession(req);
    if (res.ok) {
      await refreshAndBroadcast(true);
    }
    return res;
  });

  handle(
    'sh:control-harness',
    async (
      _ev,
      harness: HarnessGroup,
      action: 'start_remote' | 'stop_remote' | 'open_desktop' | 'apply_setup' | 'open_login_terminal'
    ) => {
      const res = await dispatcher.controlHarness(harness, action);
      void refreshAndBroadcast(true);
      return res;
    }
  );

  handle('sh:organize', async (_ev, actions: OrganizeAction[]) => {
    const next = store.applyOrganize(actions);
    liveModelApplier.note(actions);
    // Propagate native section moves upstream to drivers that support it (e.g. Codex app-server)
    for (const act of actions) {
      if (act.type === 'move_section' && act.sessionId) {
        const sess = registry.getSession(act.sessionId);
        if (sess && sess.harnessGroup !== 'master') {
          const driver = registry.getDriver(sess.harnessGroup);
          if (driver?.moveSection) {
            void driver.moveSection(sess, act.sectionName ?? null).catch(() => {});
          }
        }
      }
    }
    void refreshAndBroadcast(true);
    return redactStateForClients(next);
  });

  handle(
    'sh:archive-session',
    async (_ev, sessionId: string, opts?: { killTmux?: boolean }) => {
      const res = await dispatcher.archiveSession(sessionId, opts);
      void refreshAndBroadcast(true);
      return res;
    }
  );

  handle('sh:fork-session', async (_ev, sessionId: string) => {
    const res = await dispatcher.forkSession(sessionId);
    void refreshAndBroadcast(true);
    return res;
  });

    handle('sh:promote-tmux', async (_ev, sessionId: string) => {
    const res = await dispatcher.promoteToTmux(sessionId);
    if (res.ok) {
      setTimeout(() => void refreshAndBroadcast(true), 1500);
    }
    return res;
  });

  handle('sh:update-settings', async (_ev, patch: Partial<SuperHarnessSettings>) => {
    // Pairing and retirement own the host credentials and device records.
    if (patch.mobileApi) {
      const { enabled, bindHost, port, hostName, tailcat } = patch.mobileApi;
      patch = { ...patch, mobileApi: { enabled, bindHost, port, hostName, tailcat } };
    }
    let next = store.updateSettings(patch);
    if (patch.enabledHarnesses) {
      const { harnesses } = registry.getCached();
      const resolvedMaster = resolveMasterHarness(
        next.settings.master.harness,
        harnesses,
        next.settings.enabledHarnesses
      );
      if (resolvedMaster && resolvedMaster !== next.settings.master.harness) {
        next = store.updateSettings({
          master: { ...next.settings.master, harness: resolvedMaster, model: '' },
        });
      }
    }
    if (patch.dictation && patch.dictation.mode === 'external' && localDictation.isRunning()) {
      void localDictation.stop();
    }
    void refreshAndBroadcast(true);
    return redactStateForClients(next);
  });

  handle('sh:refresh-summaries', async () => sessionSummarizer.refresh({ force: true }));
  handle('sh:get-summary-stats', async () => sessionSummarizer.getUsageStats());
  handle('sh:reset-summary-stats', async () => sessionSummarizer.resetUsageStats());

  handle('sh:dictation-status', async (_ev, draft?: DictationSettings) => {
    // The renderer never holds the saved API key, so a draft without one tests with it.
    const saved = store.getState().settings.dictation;
    const raw = draft ? mergeDictationSettings(saved, draft) : saved;
    return checkDictationServer(
      localDictation.resolveEffectiveSettings(raw),
      4000,
      localDictation.getCachedState()
    );
  });

  handle(
    'sh:dictate',
    async (_ev, audio: Uint8Array, mimeType: string): Promise<DictationResult> => {
      try {
        const buf = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
        const effective = await localDictation.resolveEffectiveSettingsAsync(
          store.getState().settings.dictation,
          15_000
        );
        const res = await transcribeAudio(effective, buf, mimeType);
        return { ok: true, text: res.text, timing: res.timing };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  handle('sh:local-dictation-state', async (_ev, refreshHardware?: boolean) =>
    localDictation.getState(Boolean(refreshHardware))
  );
  handle('sh:local-dictation-download', async (_ev, modelId: string) =>
    localDictation.downloadModel(modelId)
  );
  handle('sh:local-dictation-cancel-download', async () =>
    localDictation.cancelDownload()
  );
  handle('sh:local-dictation-delete-model', async (_ev, modelId: string) =>
    localDictation.deleteModel(modelId)
  );
  handle('sh:local-dictation-start', async (_ev, opts?: Partial<import('../shared/types').LocalDictationSettings>) => {
    const saved = store.getState().settings.dictation?.local;
    return localDictation.start({ ...saved, ...opts });
  });
  handle('sh:local-dictation-stop', async () => localDictation.stop());

  handle('sh:local-helper-state', async () => localHelper.getState());
  handle('sh:local-helper-download', async (_ev, modelId?: string) =>
    localHelper.downloadModel(modelId)
  );
  handle('sh:local-helper-cancel-download', async () =>
    localHelper.cancelDownload()
  );
  handle('sh:local-helper-delete-model', async (_ev, modelId?: string) =>
    localHelper.deleteModel(modelId)
  );
  handle(
    'sh:local-helper-start',
    async (_ev, opts?: Partial<import('../shared/types').LocalHelperSettings>) => {
      const saved = store.getState().settings.localHelper;
      return localHelper.start({ ...saved, ...opts });
    }
  );
  handle('sh:local-helper-stop', async () => localHelper.stop());

  // Pairing codes go to the renderer only (shown in Settings → Mobile); never logged.
  handle('sh:mobile-info', async (): Promise<MobileAccessInfo> => ({
    hostId: pairingService.hostId(),
    hostName: pairingService.hostName,
    defaultHostName,
    listeningPort: controlServer.mobilePort,
    addresses: await getMobileAddressesCached(true),
    bonjour: bonjourAdvertiser.active,
    tailcat: tailcatService.getStatus(),
  }));
  handle('sh:pairing-open', async (): Promise<PairingSession | { error: string }> =>
    openPairingSession({ includeQr: true })
  );
  handle('sh:pairing-close', async () => pairingService.close('cancelled'));
  handle('sh:revoke-device', async (_ev, deviceId: string) => pairingService.revoke(deviceId));
  handle('sh:retire-legacy-mobile-token', async () => pairingService.retireLegacyToken());

  handle('sh:clear-master', async () => {
    return redactStateForClients(store.clearMasterMessages());
  });

  handle('sh:pick-directory', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
    });
    return res.canceled ? null : res.filePaths[0] ?? null;
  });

  handle('sh:system-apps', async () => {
    return detectSystemApps();
  });

  handle(
    'sh:read-file-preview',
    async (_ev, filePath: string, startLine?: number, endLine?: number) => {
      return readFilePreview(filePath, startLine, endLine);
    }
  );

  handle(
    'sh:swarm-board',
    async (_ev, sessionId: string, opts?: { limit?: number }) => {
      const session = registry.getSession(sessionId);
      const nativeId = session?.nativeId || sessionId;
      const parentNativeId = session?.parentSessionId
        ? registry.getSession(session.parentSessionId)?.nativeId || session.parentSessionId
        : undefined;
      return readSwarmBoard(nativeId, {
        parentConversationId: parentNativeId,
        limit: opts?.limit,
      });
    }
  );

  handle(
    'sh:open-path',
    async (
      _ev,
      targetPath: string,
      mode: 'auto' | 'internal' | 'editor' | 'file-manager' | 'terminal' | 'system' = 'auto',
      opts?: { line?: number; tmuxSession?: string }
    ) => {
      return openPathWithApp(targetPath, mode, store.getState().settings.apps, opts);
    }
  );

  handle('sh:open-external', async (_ev, url: string) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      await shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });

  handle('sh:open-in-harness', async (_ev, sessionId: string) => {
    const session = registry.getCached().sessions.find((s) => s.id === sessionId);
    if (!session) return { ok: false, error: 'Session not found' };
    return openSessionInHarness(session, store.getState().settings.apps);
  });

  handle('sh:get-usage', async (_ev, force?: boolean) => {
    const snap = await usageService.getUsage(Boolean(force));
    broadcastToRenderer('sh:usage-updated', snap);
    return snap;
  });

  handle('sh:restart-app', async (_ev, opts?: { build?: boolean }) => {
    return scheduleDetachedRestart(opts);
  });

  handle('sh:close-window', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    mainWindow.close();
    return { ok: true };
  });
  handle('sh:get-start-at-login', async () => getStartAtLogin());
  handle('sh:set-start-at-login', async (_ev, enabled: boolean) => setStartAtLogin(Boolean(enabled)));
}

async function refreshUsageAndBroadcast(): Promise<void> {
  try {
    const snap = await usageService.getUsage(true);
    broadcastToRenderer('sh:usage-updated', snap);
    controlServer.broadcastEvent('usage', snap);
  } catch {
    // ignore background usage refresh failures
  }
}

function acquireSingleInstanceLock(): boolean {
  if (app.requestSingleInstanceLock()) return true;
  // When launched by our detached restart watchdog (`--restarted`), the previous
  // Electron instance may still be releasing SingletonLock for a few hundred ms.
  if (process.argv.includes('--restarted')) {
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 15; i++) {
      Atomics.wait(waitBuf, 0, 0, 120);
      if (app.requestSingleInstanceLock()) return true;
    }
  }
  return false;
}

const gotSingleInstanceLock = acquireSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--replace') || argv.includes('--restart')) {
      void scheduleDetachedRestart();
      return;
    }
    showMainWindow();
  });
}

function resolveLocalMediaPath(rawPath: string): string | null {
  if (!rawPath) return null;
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  if (fs.existsSync(expanded)) return expanded;
  const snapshotFallback = getMediaSnapshotCache().getLatestSnapshotPath(expanded);
  if (snapshotFallback) return snapshotFallback;
  const base = path.basename(expanded);
  if (base && base !== '.' && base !== '..') {
    const localConfigAtt = path.join(os.homedir(), '.config', 'super-harness', 'attachments', base);
    if (fs.existsSync(localConfigAtt)) return localConfigAtt;
    const localCacheAtt = path.join(os.homedir(), '.cache', 'super-harness', 'attachments', base);
    if (fs.existsSync(localCacheAtt)) return localCacheAtt;
  }
  return null;
}

/**
 * Writes an image to the native OS clipboard from a local path, `sh-media://` URL, or
 * `data:image/...` URL. Falls back to Chromium's `webContents.copyImageAt` when available
 * (which also handles WebP/AVIF/SVG and remote HTTP images).
 */
function copyImageToClipboard(
  srcUrl: string,
  explicitPath?: string,
  fallbackCopyAt?: () => void
): boolean {
  try {
    const candidatePath = explicitPath || extractLocalPathFromImageSrc(srcUrl);
    const resolvedPath = candidatePath ? resolveLocalMediaPath(candidatePath) : null;
    if (resolvedPath) {
      const img = nativeImage.createFromPath(resolvedPath);
      if (!img.isEmpty()) {
        clipboard.writeImage(img);
        return true;
      }
    }
    if (srcUrl.startsWith('data:image/')) {
      const img = nativeImage.createFromDataURL(srcUrl);
      if (!img.isEmpty()) {
        clipboard.writeImage(img);
        return true;
      }
    }
    if (fallbackCopyAt) {
      fallbackCopyAt();
      return true;
    }
  } catch {
    // ignore clipboard errors
  }
  return false;
}

async function saveImageFromSrc(
  win: BrowserWindow,
  srcUrl: string,
  localPath: string | null
): Promise<void> {
  try {
    const decoded = srcUrl.startsWith('data:image/') ? decodeImageDataUrl(srcUrl) : null;
    const defaultName = suggestSaveImageFilename(localPath, srcUrl, decoded?.mimeType);
    const res = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('downloads'), defaultName),
    });
    if (res.canceled || !res.filePath) return;

    if (localPath && fs.existsSync(localPath)) {
      fs.copyFileSync(localPath, res.filePath);
      return;
    }
    if (decoded) {
      fs.writeFileSync(res.filePath, decoded.buffer);
      return;
    }
    if (srcUrl.startsWith('http://') || srcUrl.startsWith('https://')) {
      const response = await net.fetch(srcUrl);
      if (response.ok) {
        const buf = Buffer.from(await response.arrayBuffer());
        fs.writeFileSync(res.filePath, buf);
      }
    }
  } catch {
    // ignore save dialog / I/O errors
  }
}

/** Serves `sh-media://local?path=…` (and `media?path=…` in web mode). */
function serveLocalMedia(request: Request): Response | Promise<Response> {
  try {
    const u = new URL(request.url);
    const rawPath = decodeURIComponent(u.searchParams.get('path') || '');
    const filePath = resolveLocalMediaPath(rawPath);
    if (!filePath) {
      return new Response('Not found', { status: 404 });
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      if (u.searchParams.get('embed') === '1') {
        const rawHtml = fs.readFileSync(filePath, 'utf8');
        const token = u.searchParams.get('token') || '';
        const html = injectEmbedPreviewRuntime(rawHtml, token);
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      const stat = fs.statSync(filePath);
      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as never, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(stat.size),
          'Cache-Control': 'no-store',
        },
      });
    }
    const videoMime: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.pdf': 'application/pdf',
    };
    const contentType = videoMime[ext];
    if (contentType) {
      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
        if (match) {
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
          if (start < fileSize && start <= end) {
            const chunkSize = end - start + 1;
            const stream = fs.createReadStream(filePath, { start, end });
            return new Response(Readable.toWeb(stream) as never, {
              status: 206,
              headers: {
                'Content-Type': contentType,
                'Content-Length': String(chunkSize),
                'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                'Accept-Ranges': 'bytes',
              },
            });
          }
        }
      }
      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as never, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
        },
      });
    }
    const imageMime: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
      '.svg': 'image/svg+xml',
    };
    const imgContentType = imageMime[ext];
    if (imgContentType) {
      const stat = fs.statSync(filePath);
      const isImmutableSnapshot = getMediaSnapshotCache().isSnapshotBlobPath(filePath);
      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as never, {
        status: 200,
        headers: {
          'Content-Type': imgContentType,
          'Content-Length': String(stat.size),
          'Cache-Control': isImmutableSnapshot
            ? 'public, max-age=31536000, immutable'
            : 'no-store',
        },
      });
    }
    return net.fetch(pathToFileURL(filePath).toString());
  } catch {
    return new Response('Bad request', { status: 400 });
  }
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  protocol.handle('sh-media', serveLocalMedia);

  await controlServer.start();
  try {
    writeControlEndpoint({ url: `http://127.0.0.1:${controlServer.port}`, token: controlServer.token });
  } catch (err) {
    console.error('[control] could not write the CLI endpoint file', err);
  }
  await controlServer.syncMobileListener(store.getState().settings.mobileApi);
  void syncBonjour();
  void syncTailcat();
  syncPushToTalk();
  registerIpcHandlers();
  // Kick off initial session discovery in parallel with BrowserWindow startup so
  // `sh:bootstrap` resolves immediately instead of waiting for React mount first.
  // Once discovery completes, pre-warm the model/project catalog out-of-band on
  // the worker_threads offload pool so cold mobile /api/bootstrap hits warm cache
  // with zero main-thread / UI contention.
  void registry
    .discover()
    .then(({ sessions }) => {
      catalogService.prewarm(sessions);
    })
    .catch((err) => console.error('[Registry] startup discover failed:', err));
  if (!HEADLESS) createWindow();
  syncTray();
  // Close to tray can change from Settings or the phone; keep the icon in step either way.
  store.subscribe(() => syncTray());
  await startWebServer();
  liveSync.start();
  harnessUpdates.start();
  void localDictation
    .getState()
    .then((st) => {
      broadcastToRenderer('sh:local-dictation-state', st);
      syncPushToTalk();
      return localDictation.autoStartIfConfigured(store.getState().settings.dictation);
    })
    .catch((err) => console.error('[LocalDictation] startup check/auto-start failed:', err));
  schedulePolling(store.getState().settings.pollIntervalMs);
  // Claude tmux sessions that died with the last boot come back in tmux sessions of the same name.
  void claudeTmuxRecords
    .reviveAfterReboot()
    .then((names) => {
      if (names.length > 0) {
        setTimeout(() => void refreshAndBroadcast(), 2500);
        setTimeout(() => void refreshAndBroadcast(), 8000);
      }
    })
    .catch((err) => console.error('[claude-tmux] revival failed', err));
  if (!process.env.VITE_DEV_SERVER_URL) {
    ensureLoginAutostart({ execLine: selfExecLine(), log: (m) => console.log(m) });
  }
  void refreshUsageAndBroadcast();
  usageTimer = setInterval(() => {
    void refreshUsageAndBroadcast();
  }, 60_000);

  app.on('activate', () => {
    if (!HEADLESS) showMainWindow();
  });
});

app.on('before-quit', () => {
  appQuitting = true;
  getMediaSnapshotCache().flushSync();
  appTray.destroy();
  liveActivitySync.dispose();
  pushToTalkMonitor.dispose();
  tailcatService.stop();
  void localDictation.stop();
  void localHelper.stop();
});

app.on('will-quit', () => {
  pushToTalkMonitor.dispose();
});

app.on('window-all-closed', () => {
  if (pollTimer) clearInterval(pollTimer);
  if (usageTimer) clearInterval(usageTimer);
  pushToTalkMonitor.dispose();
  liveSync.stop();
  harnessUpdates.stop();
  void localDictation.stop();
  void localHelper.stop();
  dispatcher.shutdown();
  bonjourAdvertiser.stop();
  controlServer.close();
  webServer?.close();
  removeControlEndpoint(controlServer.token);
  searchIndex.close();
  closeSqlitePool();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

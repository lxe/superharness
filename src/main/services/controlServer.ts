import { execFile } from 'node:child_process';
import { ORCHESTRATOR_MEMORY_PATH, readOrchestratorMemory, writeOrchestratorMemory } from './orchestratorMemory';
import { DictationError, audioExtensionFor, checkDictationServer, transcribeAudio } from './dictation';
import { LEGACY_TOKEN_RETIRED, type AuthResult, type PairingService } from './pairing';
import { getMediaSnapshotCache } from './mediaSnapshotCache';
import { FolderZipError, zipDirectoryToTempFile } from './folderZip';
import { readSwarmBoard } from './swarmBoard';
import type net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

// A writer can append bytes after the client has already read Content-Length.
// Stop there, or the next response on this connection starts with stray media bytes.
function streamMedia(res: http.ServerResponse, file: string, size: number, start = 0): void {
  if (!size) {
    res.end();
    return;
  }
  const source = fs.createReadStream(file, { start, end: start + size - 1 });
  source.on('end', () => {
    if (source.bytesRead !== size) res.destroy();
  });
  pipeline(source, res, () => { /* pipeline closes both streams on failure */ });
}

const execFileAsync = promisify(execFile);
const WEBP_CACHE_DIR = path.join(os.tmpdir(), 'sh-media-webp-cache');
const TRANSCODABLE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff']);

const COMPACT_CMD_MAX = 260;
const COMPACT_OUT_MAX = 320;
const COMPACT_THINKING_MAX = 600;
const COMPACT_DIFF_MAX = 1200;
const COMPACT_RECENT_DIFF_MAX = 8000;
const SSE_BACKPRESSURE_BYTES = 16 * 1024;

export interface TranscriptSyncState {
  ids: string[];
  sigs: string[];
}

export interface TranscriptDeltaPayload {
  sessionId: string;
  keepCount: number;
  baseTailId: string;
  appendMessages: unknown[];
  totalCount: number;
  hasMore: boolean;
  sourceMtimeMs: number;
  liveActivity?: unknown;
  stats?: unknown;
}

function hashMessageSignature(msg: unknown): string {
  const raw = JSON.stringify(msg);
  return `${raw.length}:${crypto.createHash('sha1').update(raw).digest('base64url')}`;
}

export function buildTranscriptSyncState(tr: unknown): TranscriptSyncState | null {
  if (!tr || typeof tr !== 'object') return null;
  const msgs = (tr as { messages?: unknown[] }).messages;
  if (!Array.isArray(msgs)) return null;
  const ids: string[] = [];
  const sigs: string[] = [];
  for (const m of msgs) {
    const id =
      m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string'
        ? (m as { id: string }).id
        : '';
    if (!id) return null;
    ids.push(id);
    sigs.push(hashMessageSignature(m));
  }
  return { ids, sigs };
}

/**
 * Computes an incremental tail update (`transcript_delta`) from `prev` to `nextTr`
 * when a stable leading prefix (`keepCount >= 3` and `> 50%` of messages) is
 * byte-identical. Returns `null` when a full `transcript` snapshot should be sent
 * instead (first frame, sliding window shift, or major rewrite), keeping the
 * sync protocol stateless on reconnect and self-healing on mismatch.
 */
export function computeTranscriptDelta(
  prev: TranscriptSyncState | undefined,
  nextTr: unknown,
  nextState: TranscriptSyncState | null
): TranscriptDeltaPayload | null {
  if (!prev || !nextState || !nextTr || typeof nextTr !== 'object') return null;
  const tr = nextTr as {
    sessionId?: string;
    messages?: unknown[];
    totalCount?: number;
    hasMore?: boolean;
    sourceMtimeMs?: number;
    liveActivity?: unknown;
    stats?: unknown;
  };
  if (typeof tr.sessionId !== 'string' || !Array.isArray(tr.messages)) return null;
  const minLen = Math.min(prev.ids.length, nextState.ids.length);
  let keepCount = 0;
  while (
    keepCount < minLen &&
    prev.ids[keepCount] === nextState.ids[keepCount] &&
    prev.sigs[keepCount] === nextState.sigs[keepCount]
  ) {
    keepCount += 1;
  }
  if (keepCount < 3 || keepCount <= tr.messages.length / 2) return null;
  const baseTailId = nextState.ids[keepCount - 1];
  if (!baseTailId) return null;
  return {
    sessionId: tr.sessionId,
    keepCount,
    baseTailId,
    appendMessages: tr.messages.slice(keepCount),
    totalCount: typeof tr.totalCount === 'number' ? tr.totalCount : tr.messages.length,
    hasMore: Boolean(tr.hasMore),
    sourceMtimeMs: typeof tr.sourceMtimeMs === 'number' ? tr.sourceMtimeMs : 0,
    ...(tr.liveActivity !== undefined ? { liveActivity: tr.liveActivity } : {}),
    ...(tr.stats !== undefined ? { stats: tr.stats } : {}),
  };
}

/**
 * Compacts collapsed historical command/tool/thinking/diff blocks for mobile delivery
 * (`?compact=1` and SSE pushes) so long coding threads transfer far less data over slow links
 * while keeping all conversation prose, images, the 3 most recent messages' thinking/diffs
 * (capping pathological multi-KB diffs), and actively running blocks intact. Opt-in on
 * GET /api/transcript so MCP tools always get full output.
 */
export function compactTranscriptForMobile<T>(tr: T): T {
  if (!tr || typeof tr !== 'object') return tr;
  const obj = tr as { messages?: unknown[] };
  if (!Array.isArray(obj.messages)) return tr;
  const totalMessages = obj.messages.length;
  let changed = false;
  const messages = obj.messages.map((rawMsg, msgIdx) => {
    if (!rawMsg || typeof rawMsg !== 'object') return rawMsg;
    const msg = rawMsg as { blocks?: unknown[] };
    if (!Array.isArray(msg.blocks)) return rawMsg;
    const isHistorical = msgIdx < totalMessages - 3;
    let msgChanged = false;
    const blocks = msg.blocks.map((rawBlock) => {
      if (!rawBlock || typeof rawBlock !== 'object') return rawBlock;
      const b = rawBlock as Record<string, unknown>;
      if (b.status === 'running') return rawBlock;
      if (b.type === 'command') {
        const cmd = typeof b.command === 'string' ? b.command : '';
        const out = typeof b.output === 'string' ? b.output : '';
        const needCmd = cmd.length > COMPACT_CMD_MAX;
        const needOut = out.length > COMPACT_OUT_MAX;
        if (!needCmd && !needOut) return rawBlock;
        msgChanged = true;
        return {
          ...b,
          command: needCmd ? `${cmd.slice(0, COMPACT_CMD_MAX)}…` : cmd,
          output: needOut ? `…\n${out.slice(-COMPACT_OUT_MAX)}` : out,
          ...(needOut ? { outputTruncated: true, outputLength: out.length } : {}),
        };
      }
      if (b.type === 'tool_call') {
        const args = typeof b.args === 'string' ? b.args : '';
        const out = typeof b.output === 'string' ? b.output : '';
        const needArgs = args.length > COMPACT_CMD_MAX;
        const needOut = out.length > COMPACT_OUT_MAX;
        if (!needArgs && !needOut) return rawBlock;
        msgChanged = true;
        return {
          ...b,
          args: needArgs ? `${args.slice(0, COMPACT_CMD_MAX)}…` : args,
          output: needOut ? `…\n${out.slice(-COMPACT_OUT_MAX)}` : out,
          ...(needOut ? { outputTruncated: true, outputLength: out.length } : {}),
        };
      }
      if (isHistorical && b.type === 'thinking') {
        const text = typeof b.text === 'string' ? b.text : '';
        if (text.length <= COMPACT_THINKING_MAX) return rawBlock;
        msgChanged = true;
        return {
          ...b,
          text: `${text.slice(0, COMPACT_THINKING_MAX)}…`,
        };
      }
      if (b.type === 'file_change') {
        const maxDiff = isHistorical ? COMPACT_DIFF_MAX : COMPACT_RECENT_DIFF_MAX;
        let blockChanged = false;
        let nextBlock: Record<string, unknown> = b;
        if (typeof b.diff === 'string' && b.diff.length > maxDiff) {
          blockChanged = true;
          nextBlock = { ...nextBlock, diff: `${b.diff.slice(0, maxDiff)}\n…` };
        }
        if (Array.isArray(b.changes)) {
          let changesChanged = false;
          const nextChanges = b.changes.map((rawCh) => {
            if (!rawCh || typeof rawCh !== 'object') return rawCh;
            const ch = rawCh as Record<string, unknown>;
            if (typeof ch.diff === 'string' && ch.diff.length > maxDiff) {
              changesChanged = true;
              return { ...ch, diff: `${ch.diff.slice(0, maxDiff)}\n…` };
            }
            return rawCh;
          });
          if (changesChanged) {
            blockChanged = true;
            nextBlock = { ...nextBlock, changes: nextChanges };
          }
        }
        if (blockChanged) {
          msgChanged = true;
          return nextBlock;
        }
        return rawBlock;
      }
      return rawBlock;
    });
    if (!msgChanged) return rawMsg;
    changed = true;
    return { ...msg, blocks };
  });
  return changed ? ({ ...obj, messages } as T) : tr;
}

function sseCoalesceKey(event: string, sessionId?: string): string | null {
  if (event === 'transcript' && sessionId) return `transcript:${sessionId}`;
  if (event === 'state' || event === 'activity' || event === 'usage' || event === 'catalog' || event === 'sessions') {
    return event;
  }
  return null;
}
import type {
  DictationSettings,
  FilePreviewData,
  HarnessCatalog,
  HarnessGroup,
  HarnessUpdateJob,
  ImageAttachment,
  MobileAddress,
  MobileApiSettings,
  MobileTransport,
  OrganizeAction,
  SendMessageResult,
  SessionSearchOptions,
  SessionSearchResult,
  StartSessionRequest,
  SuperHarnessSettings,
  UsageSnapshot,
} from '../../shared/types';
import { classifyRequestTransport, isTailnetOrLoopbackPeer } from './mobileAccess';
import {
  SyncMetricsCollector,
  normalizeMetricRoute,
  type CatalogMetricsSnapshot,
} from './syncMetrics';
import type { HarnessRegistry } from '../adapters/registry';
import type { ConfigStore } from '../store/configStore';
import type { HarnessDispatcher } from './dispatcher';

export const MOBILE_PROTOCOL_VERSION = 2;

export interface ControlServerHooks {
  getUsage?: (force: boolean) => Promise<UsageSnapshot>;
  /** Resolves effective dictation settings (pointing to the built-in server when mode === 'local'). */
  resolveDictationSettings?: (
    saved: DictationSettings | undefined,
    opts?: { waitForReady?: boolean }
  ) => DictationSettings | undefined | Promise<DictationSettings | undefined>;
  /** Optional cached local dictation state for rich status messages (warming/downloading/not downloaded). */
  getLocalDictationState?: () => import('../../shared/types').LocalDictationState | null;
  /** Told about every batch of organize actions a client posts (after they are stored). */
  onOrganize?: (actions: OrganizeAction[]) => void;
  getCatalog?: (force: boolean) => Promise<HarnessCatalog>;
  sendMessage?: (
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[],
    opts?: { force?: boolean }
  ) => Promise<SendMessageResult>;
  onMessageSent?: (sessionId: string) => void;
  abortRun?: (sessionId: string) => Promise<import('../../shared/types').AbortRunResult>;
  saveAttachment?: (dataUrl: string, filename?: string) => Promise<ImageAttachment>;
  saveRawAttachment?: (
    buffer: Buffer,
    mimeType: string,
    filename?: string
  ) => Promise<ImageAttachment & { sizeBytes?: number; kind?: 'image' | 'video' | 'file' }>;
  queueMessage?: (
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[]
  ) => Promise<SendMessageResult>;
  manageQueuedMessage?: (
    sessionId: string,
    id: string,
    action: 'send' | 'remove'
  ) => Promise<SendMessageResult>;
  registerPushDevice?: (opts: {
    rid?: string;
    relayUrl?: string;
    enabled?: boolean;
    badgeEnabled?: boolean;
    liveActivitiesEnabled?: boolean;
    /** The Bearer token the phone authenticated with; the push relay key is derived from it. */
    authToken?: string;
    /** Set when that token belongs to a paired device, so revoking it drops the push key. */
    pairedDeviceId?: string;
  }) => unknown;
  /** Runs a harness's own updater (progress arrives as SSE `harness_update`). */
  startHarnessUpdate?: (
    harness: HarnessGroup
  ) => { ok: true; job: HarnessUpdateJob } | { ok: false; error: string };
  cancelHarnessUpdate?: (harness: HarnessGroup) => boolean;
  getHarnessUpdateJobs?: () => HarnessUpdateJob[];
  /** Phone pairing (/api/pair, per-device tokens). Without it only the legacy token works. */
  pairing?: PairingService;
  /** Opens a short-lived 6-digit pairing window. Exposed ONLY on the loopback control listener. */
  openPairing?: () => Promise<
    | {
        code: string;
        expiresAt: number;
        url: string;
        hosts: string[];
        tailcatAddress?: string;
      }
    | { error: string }
  >;
  /** Returns this desktop's current mobile endpoints (Tailscale, LAN, Tailcat) for transport negotiation. */
  getMobileEndpoints?: () => Promise<{
    addresses: MobileAddress[];
    port: number;
    tailcatAddress?: string;
  }>;
  sendTestPush?: (opts?: { title?: string; body?: string }) => Promise<unknown>;
  readFilePreview?: (
    filePath: string,
    startLine?: number,
    endLine?: number
  ) => Promise<FilePreviewData>;
  watchSession?: (paneId: string, sessionId: string | null, limit?: number) => Promise<void>;
  getActiveWorkingSessionIds?: () => string[];
  restartApp?: (opts?: { build?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  /** Replaces the web mode token (loopback listener only). */
  rotateWebToken?: () => { ok: boolean; url?: string; error?: string };
  refreshSummaries?: (opts: { force?: boolean; sessionIds?: string[] }) => Promise<unknown>;
  getSummaries?: () => Record<string, { text: string; updatedAt: number; at: number }>;
  getCatalogStats?: () => CatalogMetricsSnapshot;
  searchSessions?: (query: string, opts?: SessionSearchOptions) => Promise<SessionSearchResult>;
}

interface BufferedEvent {
  seq: number;
  event: string;
  frame: string;
  /** Set for per-session events (transcripts) so they only reach clients watching that session. */
  sessionId?: string;
  /** Message ID + content signatures for the buffered full `transcript` frame (for SSE delta seeding). */
  transcriptSyncState?: TranscriptSyncState;
}

const SESSION_SCOPED_EVENTS = new Set(['transcript', 'transcript_updated']);

/**
 * The state sent to every client (the desktop renderer, web mode, phones, MCP): settings minus
 * secrets (the legacy mobile token, paired-device token hashes, the dictation API key). The
 * dictation key shows up as `hasApiKey`; settings screens replace or clear it, never read it.
 */
export function redactStateForClients<T extends { settings?: SuperHarnessSettings }>(state: T): T {
  if (!state || typeof state !== 'object' || !state.settings) return state;
  const settings = { ...state.settings };
  if (settings.mobileApi) {
    const { token, legacyTokenHash, retiredLegacyTokenHash, legacyPushKeyHex: _key,
      legacyTokenEnabled: _enabled, pairedDevices, ...mobileRest } = settings.mobileApi;
    settings.mobileApi = {
      ...mobileRest,
      ...(!retiredLegacyTokenHash && (legacyTokenHash || token) ? { legacyTokenEnabled: true } : {}),
      ...(pairedDevices
        ? { pairedDevices: pairedDevices.map(({ tokenHash: _hash, ...d }) => d) }
        : {}),
    } as typeof settings.mobileApi;
  }
  if (settings.dictation) {
    const { apiKey, hasApiKey: _stale, ...dictRest } = settings.dictation;
    settings.dictation = { ...dictRest, ...(apiKey ? { hasApiKey: true } : {}) } as typeof settings.dictation;
  }
  return { ...state, settings };
}

/**
 * Slims the redacted host state for `/api/bootstrap`: phones only consume `settings` and `folders`.
 * `masterMessages` (often hundreds of KB), `overrides`, and `readMarks` are already merged into
 * `sessions` or fetched on demand via `/api/transcript`, cutting bootstrap wire size by ~10x on
 * slow/high-latency networks while keeping full schema compatibility with older iOS builds.
 */
export function slimStateForBootstrap<T extends { settings?: SuperHarnessSettings; folders?: unknown[] }>(
  state: T
): Record<string, unknown> {
  const redacted = redactStateForClients(state);
  return {
    settings: redacted.settings,
    folders: Array.isArray(redacted.folders) ? redacted.folders : [],
    overrides: {},
    masterMessages: [],
  };
}

/** Settings a phone may not change through POST /api/settings. */
const HOST_ONLY_SETTING_KEYS = ['mobileApi', 'dictation', 'localHelper'] as const;

/**
 * Normalizes a local file path coming from `/api/media`, `/api/files/preview`, or
 * `/api/files/download`, stripping `file://`, `sandbox://`, or `sandbox:` URI prefixes
 * (used by Codex / OpenAI models) and expanding leading `~/`.
 */
export function normalizeLocalFilePath(rawPath: string): string {
  let s = (rawPath || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw
    }
  } else if (/^sandbox:/i.test(s)) {
    s = s.replace(/^sandbox:\/{0,2}/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw
    }
    if (s && !s.startsWith('/') && !s.startsWith('~/')) {
      s = `/${s}`;
    }
  }
  if (s.startsWith('~/')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

const MAX_FILE_DOWNLOAD_BYTES = 200 * 1024 * 1024;

const MEDIA_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
};

/**
 * Token-authenticated HTTP + SSE Control Server.
 *
 * Runs:
 * 1. A loopback-only ephemeral-port server (`127.0.0.1`) with a per-launch token
 *    for the bundled `super-harness-mcp` server.
 * 2. An optional Tailscale/LAN mobile companion server (default `0.0.0.0:47890`)
 *    authenticated with a persistent Bearer token stored in SuperHarnessSettings.
 *
 * Implements Sync Protocol v1: monotonic SSE sequence IDs with Last-Event-ID
 * replay buffer, resync_required signaling on gap, per-client `/api/watch`
 * liveSync bindings, and authenticated `/api/media` streaming.
 */

/** Media files modified more recently than this are treated as still being written. */
const MEDIA_SETTLE_MS = 2000;
export class ControlServer {
  private server: http.Server | null = null;
  private mobileServer: http.Server | null = null;
  private mobileConfigKey = '';
  private sseClients = new Set<http.ServerResponse>();
  private sseGzipByRes = new Map<http.ServerResponse, zlib.Gzip>();
  private sseClientIdByRes = new Map<http.ServerResponse, string>();
  private sseDeltaClients = new Set<http.ServerResponse>();
  private sseTranscriptSyncByRes = new Map<http.ServerResponse, Map<string, TranscriptSyncState>>();
  /** Per-clientId HTTP/SSE transcript sync states for delta responses across reconnects & warm resumes. */
  private clientHttpTranscriptSync = new Map<string, Map<string, TranscriptSyncState>>();
  /** Pre-serialized wire cache keyed by registry transcript object identity (auto-GC'd via WeakMap). */
  private transcriptWireCache = new WeakMap<
    object,
    Map<string, { buf: Buffer; etag: string; gzBuf?: Buffer }>
  >();
  private ssePendingByRes = new Map<http.ServerResponse, Map<string, { event: string; frame: string }>>();
  private sseDrainArmed = new Set<http.ServerResponse>();
  private sseDrainTimerByRes = new Map<http.ServerResponse, NodeJS.Timeout>();
  private watchedSessionByClient = new Map<string, string | null>();
  private watchedLimitByClient = new Map<string, number>();
  private lastTranscriptJsonBySession = new Map<string, string>();
  private readonly syncMetrics = new SyncMetricsCollector();
  private webpInFlight = new Map<string, Promise<string | null>>();
  /** Open sockets per paired device, so revoking a device cuts its SSE stream and keep-alives. */
  private socketsByDevice = new Map<string, Set<net.Socket>>();
  private sseKeepaliveTimer: NodeJS.Timeout | null = null;
  private eventSeq = 0;
  private eventBuffer: BufferedEvent[] = [];
  private readonly maxBufferedEvents = 200;
  private readonly startedAt = Date.now();
  private lastClientLogAt = 0;
  public port = 0;
  public mobilePort = 0;
  public readonly token = crypto.randomBytes(24).toString('hex');

  constructor(
    private readonly store: ConfigStore,
    private readonly registry: HarnessRegistry,
    private readonly dispatcher: HarnessDispatcher,
    private readonly triggerRefresh: () => Promise<void>,
    private readonly hooks: ControlServerHooks = {}
  ) {}

  /** Host-side inventory used by both the authenticated sessions API and Master Orchestrator. */
  async readSessionInventory() {
    const { harnesses, sessions: rawSessions } = await this.registry.discover();
    const activeSet = new Set(this.hooks.getActiveWorkingSessionIds?.() ?? []);
    const sessions = rawSessions.map((s) =>
      !s.id.startsWith('master:') && activeSet.has(s.id) ? { ...s, status: 'running' as const } : s
    );
    const activeWorkingSessionIds = Array.from(new Set([
      ...activeSet,
      ...sessions.filter((s) => !s.id.startsWith('master:') && s.status === 'running').map((s) => s.id),
    ])).sort();
    return { harnesses, sessions, activeWorkingSessionIds };
  }

  /** Mobile clients only receive session-scoped transcripts for the session they explicitly watch. */
  private shouldDeliver(res: http.ServerResponse, item: { event: string; sessionId?: string }): boolean {
    if (!item.sessionId || !SESSION_SCOPED_EVENTS.has(item.event)) return true;
    const clientId = this.sseClientIdByRes.get(res);
    if (!clientId) return false;
    return this.watchedSessionByClient.get(clientId) === item.sessionId;
  }

  private hasWatcherForSession(sessionId: string): boolean {
    for (const watched of this.watchedSessionByClient.values()) {
      if (watched === sessionId) return true;
    }
    return false;
  }

  private maxWatchedLimitForSession(sessionId: string): number {
    let best = 0;
    for (const [clientId, watched] of this.watchedSessionByClient.entries()) {
      if (watched !== sessionId) continue;
      const lim = this.watchedLimitByClient.get(clientId) ?? 20;
      if (lim > best) best = lim;
    }
    return best > 0 ? Math.min(best, 20) : 20;
  }

  private clientQueuedBytes(res: http.ServerResponse): number {
    const gz = this.sseGzipByRes.get(res);
    return (res.socket?.writableLength ?? 0) + res.writableLength + (gz?.writableLength ?? 0);
  }

  private writeSseFrame(res: http.ServerResponse, frame: string, metricEvent?: string): void {
    const gz = this.sseGzipByRes.get(res);
    if (metricEvent) {
      this.syncMetrics.recordSseFrame(metricEvent, Buffer.byteLength(frame, 'utf8'), Boolean(gz));
    }
    if (gz) {
      gz.write(frame);
      gz.flush(zlib.constants.Z_SYNC_FLUSH);
    } else {
      res.write(frame);
    }
  }

  private setClientTranscriptSyncState(
    res: http.ServerResponse,
    sessionId: string,
    state: TranscriptSyncState
  ): void {
    let bySession = this.sseTranscriptSyncByRes.get(res);
    if (!bySession) {
      bySession = new Map();
      this.sseTranscriptSyncByRes.set(res, bySession);
    }
    bySession.set(sessionId, state);
    const clientId = this.sseClientIdByRes.get(res);
    if (clientId) {
      this.recordHttpTranscriptSync(clientId, sessionId, state);
    }
  }

  private recordHttpTranscriptSync(
    clientId: string,
    sessionId: string,
    state: TranscriptSyncState
  ): void {
    let bySession = this.clientHttpTranscriptSync.get(clientId);
    if (!bySession) {
      if (this.clientHttpTranscriptSync.size >= 32) {
        const oldest = this.clientHttpTranscriptSync.keys().next().value;
        if (oldest !== undefined) this.clientHttpTranscriptSync.delete(oldest);
      }
      bySession = new Map();
      this.clientHttpTranscriptSync.set(clientId, bySession);
    }
    if (bySession.size >= 64 && !bySession.has(sessionId)) {
      const oldestSess = bySession.keys().next().value;
      if (oldestSess !== undefined) bySession.delete(oldestSess);
    }
    bySession.set(sessionId, state);
  }

  private getLastTranscriptSyncForClient(
    clientId: string,
    sessionId: string
  ): TranscriptSyncState | undefined {
    for (const [res, cid] of this.sseClientIdByRes.entries()) {
      if (cid !== clientId) continue;
      const hit = this.sseTranscriptSyncByRes.get(res)?.get(sessionId);
      if (hit) return hit;
    }
    return this.clientHttpTranscriptSync.get(clientId)?.get(sessionId);
  }

  private seedSseTranscriptSyncForClient(
    clientId: string,
    sessionId: string,
    state: TranscriptSyncState
  ): void {
    this.recordHttpTranscriptSync(clientId, sessionId, state);
    for (const [res, cid] of this.sseClientIdByRes.entries()) {
      if (cid !== clientId) continue;
      let bySession = this.sseTranscriptSyncByRes.get(res);
      if (!bySession) {
        bySession = new Map();
        this.sseTranscriptSyncByRes.set(res, bySession);
      }
      bySession.set(sessionId, state);
    }
  }

  /**
   * Computes either a compact `transcript_delta` (when the client explicitly requests deltas,
   * passes a matching `sinceTailId` anchor, and our remembered per-client state proves no earlier
   * messages mutated) or the full compacted transcript, and seeds future SSE/HTTP deltas.
   */
  private buildClientTranscriptOrDelta(
    clientId: string,
    sessionId: string,
    rawTranscript: unknown,
    wantDelta: boolean,
    sinceTailId?: string | null
  ): { kind: 'delta'; delta: TranscriptDeltaPayload } | { kind: 'full'; transcript: unknown } {
    const compacted = compactTranscriptForMobile(rawTranscript);
    const nextState = buildTranscriptSyncState(compacted);
    const prevSync =
      wantDelta && sinceTailId
        ? this.getLastTranscriptSyncForClient(clientId, sessionId)
        : undefined;
    if (nextState) {
      this.seedSseTranscriptSyncForClient(clientId, sessionId, nextState);
    }
    if (wantDelta && sinceTailId && prevSync && nextState) {
      const delta = computeTranscriptDelta(prevSync, compacted, nextState);
      if (delta) {
        // Confirm the client actually holds `delta.baseTailId`: `sinceTailId` must appear in
        // `prevSync.ids` at or after `delta.keepCount - 1`.
        const clientTailIdx = prevSync.ids.lastIndexOf(sinceTailId);
        if (clientTailIdx >= delta.keepCount - 1) {
          const deltaLen = JSON.stringify(delta).length;
          const fullLen = JSON.stringify(compacted).length;
          if (deltaLen < fullLen) {
            this.syncMetrics.recordSseTranscriptDelivery('delta', fullLen - deltaLen);
            return { kind: 'delta', delta };
          }
        }
      }
    }
    return { kind: 'full', transcript: compacted };
  }

  /** Shared watch registration used by both `POST /api/watch` and 1-RTT `GET /api/bootstrap`. */
  private async applyClientWatch(
    rawClientId: string,
    sessionId: string | null,
    limit: number
  ): Promise<string> {
    const clientId = String(rawClientId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
    const prevSession = this.watchedSessionByClient.get(clientId);
    this.watchedSessionByClient.set(clientId, sessionId);
    if (sessionId) {
      this.watchedLimitByClient.set(
        clientId,
        Math.max(1, Math.min(Number.isFinite(limit) ? limit : 20, 20))
      );
    } else {
      this.watchedLimitByClient.delete(clientId);
    }
    if (prevSession && prevSession !== sessionId) {
      this.clearClientTranscriptSyncStateForClientId(clientId, prevSession);
      if (!this.hasWatcherForSession(prevSession)) {
        this.lastTranscriptJsonBySession.delete(prevSession);
      }
    }
    if (this.hooks.watchSession) {
      await this.hooks.watchSession(`mobile:${clientId}`, sessionId, limit);
    }
    if (sessionId) {
      // Persist the read mark immediately on open rather than waiting for the next
      // background discover() poll, so brief opens or quick back-navigations never
      // snap the session back to unread.
      const watched =
        typeof this.registry.getSession === 'function'
          ? this.registry.getSession(sessionId)
          : this.registry.getCached?.().sessions.find((s) => s.id === sessionId);
      const wasUnread = Boolean(watched?.unread);
      const readAt = Math.max(Date.now(), watched?.updatedAt ?? 0);
      const changed = Boolean(this.store.markRead?.([{ sessionId, updatedAt: readAt }]));
      if (watched && wasUnread) {
        watched.unread = false;
      }
      if (changed || wasUnread) {
        void this.triggerRefresh();
      }
    }
    return clientId;
  }

  private clearClientTranscriptSyncStateForClientId(clientId: string, sessionId: string): void {
    for (const [res, cid] of this.sseClientIdByRes.entries()) {
      if (cid === clientId) {
        this.sseTranscriptSyncByRes.get(res)?.delete(sessionId);
      }
    }
  }

  private flushPendingSseFrames(res: http.ServerResponse): void {
    const timer = this.sseDrainTimerByRes.get(res);
    if (timer) {
      clearTimeout(timer);
      this.sseDrainTimerByRes.delete(res);
    }
    this.sseDrainArmed.delete(res);
    if (!this.sseClients.has(res)) return;
    const pending = this.ssePendingByRes.get(res);
    if (!pending || pending.size === 0) return;
    if (this.clientQueuedBytes(res) > SSE_BACKPRESSURE_BYTES) {
      this.armSseDrain(res);
      return;
    }
    const items = Array.from(pending.values());
    pending.clear();
    const isGzip = this.sseGzipByRes.has(res);
    for (const item of items) {
      this.syncMetrics.recordSseFrame(item.event, Buffer.byteLength(item.frame, 'utf8'), isGzip);
    }
    try {
      this.writeSseFrame(res, items.map((i) => i.frame).join(''));
    } catch {
      this.removeSseClient(res);
    }
  }

  private armSseDrain(res: http.ServerResponse): void {
    if (this.sseDrainArmed.has(res)) return;
    this.sseDrainArmed.add(res);
    const onDrain = () => this.flushPendingSseFrames(res);
    res.once('drain', onDrain);
    res.socket?.once('drain', onDrain);
    const gz = this.sseGzipByRes.get(res);
    gz?.once('drain', onDrain);
    const timer = setTimeout(onDrain, 300);
    timer.unref?.();
    this.sseDrainTimerByRes.set(res, timer);
  }

  private deliverSseFrame(
    res: http.ServerResponse,
    event: string,
    frame: string,
    coalesceKey: string | null
  ): boolean {
    if (coalesceKey && this.clientQueuedBytes(res) > SSE_BACKPRESSURE_BYTES) {
      // Backpressure active on this slow connection: keep only the latest snapshot per key
      // instead of piling megabytes of obsolete snapshots into the TCP Send-Q.
      let pending = this.ssePendingByRes.get(res);
      if (!pending) {
        pending = new Map();
        this.ssePendingByRes.set(res, pending);
      }
      pending.set(coalesceKey, { event, frame });
      this.syncMetrics.recordSseBackpressureCoalesced();
      this.armSseDrain(res);
      return true;
    }
    if (coalesceKey) {
      // Clear any older superseded snapshot waiting to drain for this key.
      this.ssePendingByRes.get(res)?.delete(coalesceKey);
    }
    this.writeSseFrame(res, frame, event);
    return false;
  }

  private removeSseClient(res: http.ServerResponse): void {
    const existed = this.sseClients.delete(res);
    if (existed) {
      this.syncMetrics.recordSseDisconnect();
    }
    this.sseClientIdByRes.delete(res);
    this.sseDeltaClients.delete(res);
    this.sseTranscriptSyncByRes.delete(res);
    this.ssePendingByRes.delete(res);
    this.sseDrainArmed.delete(res);
    const timer = this.sseDrainTimerByRes.get(res);
    if (timer) {
      clearTimeout(timer);
      this.sseDrainTimerByRes.delete(res);
    }
    const gz = this.sseGzipByRes.get(res);
    if (gz) {
      this.sseGzipByRes.delete(res);
      try {
        gz.end();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Compresses raster images (PNG/JPEG/etc.) into cached lossy WebP for fast mobile delivery.
   * Returns cached WebP file path, or null to fall back to the original file.
   */
  /**
   * One JPEG frame from a video, at most `maxWidth` wide, cached next to the WebP thumbnails.
   * Grabs a frame half a second in (the first frame is often black) and falls back to the first
   * frame for clips shorter than that.
   */
  private async videoPosterToCachedJpeg(
    filePath: string,
    stat: fs.Stats,
    maxWidth: number
  ): Promise<string | null> {
    const key = crypto
      .createHash('sha256')
      .update(`${filePath}|${stat.mtimeMs}|${stat.size}|poster|w${maxWidth}`)
      .digest('hex');
    const cachePath = path.join(WEBP_CACHE_DIR, `${key}.jpg`);
    if (fs.existsSync(cachePath)) return cachePath;
    const existing = this.webpInFlight.get(key);
    if (existing) return existing;

    const job = (async (): Promise<string | null> => {
      try {
        fs.mkdirSync(WEBP_CACHE_DIR, { recursive: true });
        const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp.jpg`;
        for (const seek of [['-ss', '0.5'], []]) {
          try {
            await execFileAsync(
              'ffmpeg',
              [
                '-loglevel', 'error', '-y', ...seek, '-i', filePath, '-frames:v', '1',
                '-vf', `scale='min(${maxWidth},iw)':-2`, '-q:v', '4', tmpPath,
              ],
              { timeout: 12_000 }
            );
          } catch {
            continue;
          }
          if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
            fs.renameSync(tmpPath, cachePath);
            return cachePath;
          }
        }
        fs.rmSync(tmpPath, { force: true });
        return null;
      } catch {
        return null;
      } finally {
        this.webpInFlight.delete(key);
      }
    })();

    this.webpInFlight.set(key, job);
    return job;
  }

  private async transcodeToCachedWebp(
    filePath: string,
    stat: fs.Stats,
    maxWidth: number,
    quality: number
  ): Promise<string | null> {
    const isSvg = path.extname(filePath).toLowerCase() === '.svg';
    const key = crypto
      .createHash('sha256')
      .update(`${filePath}|${stat.mtimeMs}|${stat.size}|w${maxWidth}|q${quality}${isSvg ? '|rsvg' : ''}`)
      .digest('hex');
    const cachePath = path.join(WEBP_CACHE_DIR, `${key}.webp`);
    if (fs.existsSync(cachePath)) {
      return cachePath;
    }
    const existing = this.webpInFlight.get(key);
    if (existing) return existing;

    const job = (async (): Promise<string | null> => {
      const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp.webp`;
      const tmpPng = isSvg ? `${cachePath}.${process.pid}.${Date.now()}.tmp.png` : null;
      try {
        fs.mkdirSync(WEBP_CACHE_DIR, { recursive: true });
        if (isSvg && tmpPng) {
          // Prefer `rsvg-convert` (fast pure librsvg, ~80ms, no concurrent GTK/Inkscape contention)
          // before falling back to ImageMagick's SVG delegate.
          let rsvgOk = false;
          try {
            await execFileAsync(
              'rsvg-convert',
              ['-w', String(maxWidth), '--keep-aspect-ratio', filePath, '-o', tmpPng],
              { timeout: 12_000 }
            );
            rsvgOk = fs.existsSync(tmpPng);
          } catch {
            rsvgOk = false;
          }
          if (rsvgOk) {
            await execFileAsync(
              'magick',
              [tmpPng, '-strip', '-quality', String(quality), `webp:${tmpPath}`],
              { timeout: 12_000 }
            );
            fs.renameSync(tmpPath, cachePath);
            return cachePath;
          }
        }
        await execFileAsync(
          'magick',
          [
            ...(isSvg ? ['-background', 'none', '-density', '192'] : []),
            filePath,
            '-auto-orient',
            '-strip',
            '-resize',
            `${maxWidth}x${maxWidth}>`,
            '-quality',
            String(quality),
            `webp:${tmpPath}`,
          ],
          { timeout: 12_000 }
        );
        fs.renameSync(tmpPath, cachePath);
        return cachePath;
      } catch {
        return null;
      } finally {
        if (tmpPng) {
          try { fs.unlinkSync(tmpPng); } catch { /* ignore */ }
        }
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        this.webpInFlight.delete(key);
      }
    })();

    this.webpInFlight.set(key, job);
    return job;
  }

  broadcastEvent(event: string, data: unknown): void {
    const rawSessionId =
      SESSION_SCOPED_EVENTS.has(event) && data && typeof data === 'object'
        ? (data as { sessionId?: unknown }).sessionId
        : undefined;
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;

    // Never serialize, buffer, or broadcast massive desktop transcripts if no mobile client watches them.
    if (sessionId && SESSION_SCOPED_EVENTS.has(event) && !this.hasWatcherForSession(sessionId)) {
      return;
    }

    // Cap mobile SSE transcript payloads to the watched tail (max 20) and compact collapsed blocks.
    // Slim SSE `state` broadcasts so every read-mark/setting change sends ~2 KB instead of ~470 KB
    // of uncompressed `masterMessages` / `overrides` / `readMarks` down the SSE pipe.
    let payload: unknown = data;
    if (event === 'state' && data && typeof data === 'object') {
      payload = slimStateForBootstrap(data as { settings?: SuperHarnessSettings; folders?: unknown[] });
    }
    if (event === 'transcript' && data && typeof data === 'object') {
      const tr = data as { messages?: unknown[]; hasMore?: boolean };
      const tailCap = sessionId ? this.maxWatchedLimitForSession(sessionId) : 20;
      const capped =
        Array.isArray(tr.messages) && tr.messages.length > tailCap
          ? { ...tr, messages: tr.messages.slice(-tailCap), hasMore: true }
          : tr;
      payload = compactTranscriptForMobile(capped);
    }

    const serializedPayload = JSON.stringify(payload);
    if (event === 'transcript' && sessionId) {
      if (this.lastTranscriptJsonBySession.get(sessionId) === serializedPayload) {
        return;
      }
      this.lastTranscriptJsonBySession.set(sessionId, serializedPayload);
    }

    const coalesceKey = sseCoalesceKey(event, sessionId);
    const seq = ++this.eventSeq;
    const frame = `id: ${seq}\nevent: ${event}\ndata: ${serializedPayload}\n\n`;
    const transcriptSyncState =
      event === 'transcript' && sessionId ? buildTranscriptSyncState(payload) : null;
    const item: BufferedEvent = {
      seq,
      event,
      frame,
      sessionId,
      ...(transcriptSyncState ? { transcriptSyncState } : {}),
    };
    this.eventBuffer.push(item);
    if (this.eventBuffer.length > this.maxBufferedEvents) {
      this.eventBuffer.splice(0, this.eventBuffer.length - this.maxBufferedEvents);
    }
    if (this.sseClients.size === 0) return;
    for (const client of this.sseClients) {
      if (!this.shouldDeliver(client, item)) continue;
      try {
        if (event === 'transcript' && sessionId && transcriptSyncState && this.sseDeltaClients.has(client)) {
          const prevSync = this.sseTranscriptSyncByRes.get(client)?.get(sessionId);
          const underBackpressure =
            Boolean(coalesceKey) && this.clientQueuedBytes(client) > SSE_BACKPRESSURE_BYTES;
          // Under TCP backpressure, coalesce the FULL `transcript` snapshot rather than a
          // delta so draining can never apply a delta on top of a skipped intermediate frame.
          const delta = underBackpressure
            ? null
            : computeTranscriptDelta(prevSync, payload, transcriptSyncState);
          if (delta) {
            const deltaJson = JSON.stringify(delta);
            if (deltaJson.length < serializedPayload.length) {
              const deltaFrame = `id: ${seq}\nevent: transcript_delta\ndata: ${deltaJson}\n\n`;
              if (coalesceKey) {
                this.ssePendingByRes.get(client)?.delete(coalesceKey);
              }
              this.writeSseFrame(client, deltaFrame, 'transcript_delta');
              this.setClientTranscriptSyncState(client, sessionId, transcriptSyncState);
              this.syncMetrics.recordSseTranscriptDelivery(
                'delta',
                serializedPayload.length - deltaJson.length
              );
              continue;
            }
          }
          this.deliverSseFrame(client, event, frame, coalesceKey);
          this.setClientTranscriptSyncState(client, sessionId, transcriptSyncState);
          this.syncMetrics.recordSseTranscriptDelivery('full');
          continue;
        }
        this.deliverSseFrame(client, event, frame, coalesceKey);
        if (event === 'transcript') {
          this.syncMetrics.recordSseTranscriptDelivery('full');
        }
      } catch {
        this.removeSseClient(client);
      }
    }
  }

  private ensureKeepalive(): void {
    if (this.sseKeepaliveTimer) return;
    // Send 8-byte comment pings every 15s so aggressive plane/hotel Wi-Fi proxies and NATs
    // never reap idle SSE streams (previously 25s).
    this.sseKeepaliveTimer = setInterval(() => {
      if (this.sseClients.size === 0) return;
      for (const client of this.sseClients) {
        try {
          this.writeSseFrame(client, ': ping\n\n', 'ping');
        } catch {
          this.removeSseClient(client);
        }
      }
    }, 15_000);
    this.sseKeepaliveTimer.unref?.();
  }

  // Separate from device IDs and from the process-local MCP listener.
  private readonly legacySockets = new Set<net.Socket>();

  dropLegacyConnections(): void {
    for (const socket of this.legacySockets) socket.destroy();
    this.legacySockets.clear();
  }

  /** Closes every open connection of a paired device (after it was revoked). */
  dropDeviceConnections(deviceId: string): void {
    const sockets = this.socketsByDevice.get(deviceId);
    if (!sockets) return;
    this.socketsByDevice.delete(deviceId);
    for (const sock of sockets) sock.destroy();
  }

  private trackDeviceSocket(deviceId: string, sock: net.Socket): void {
    let set = this.socketsByDevice.get(deviceId);
    if (!set) {
      set = new Set();
      this.socketsByDevice.set(deviceId, set);
    }
    if (set.has(sock)) return;
    set.add(sock);
    sock.once('close', () => {
      set!.delete(sock);
      if (set!.size === 0 && this.socketsByDevice.get(deviceId) === set) this.socketsByDevice.delete(deviceId);
    });
  }

  private createRequestHandler(
    authenticate: (bearer: string, transport?: MobileTransport) => AuthResult | null,
    opts: { mobile: boolean } = { mobile: false }
  ): http.RequestListener {
    return async (req, res) => {
      const reqStart = performance.now();
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const routeKey = normalizeMetricRoute(req.method || 'GET', url);
      const requestTransport: MobileTransport | undefined = opts.mobile
        ? classifyRequestTransport(req.socket.remoteAddress, req.headers['x-superharness-transport'])
        : undefined;
      const metricTransport = requestTransport ?? 'local';
      const acceptsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
      const sendJson = (payload: unknown, statusCode = 200): void => {
        if (res.headersSent || res.writableEnded) {
          if (!res.writableEnded) res.end();
          return;
        }
        const buf = Buffer.from(JSON.stringify(payload), 'utf8');
        // Conditional GETs: on reconnect/foreground the phone re-requests bootstrap and the
        // open transcript; when nothing changed it gets an empty 304 instead of the payload
        // again (iOS URLCache revalidates with If-None-Match and serves its cached body).
        if (req.method === 'GET' && statusCode === 200) {
          const etag = `"${crypto.createHash('sha1').update(buf).digest('base64url')}"`;
          res.setHeader('ETag', etag);
          res.setHeader('Cache-Control', 'no-cache');
          if (req.headers['if-none-match'] === etag) {
            res.statusCode = 304;
            res.end();
            this.syncMetrics.recordRequest({
              routeKey,
              statusCode: 304,
              durationMs: performance.now() - reqStart,
              rawBytes: buf.length,
              wireBytes: 0,
              gzipped: false,
              gzipEligible: false,
              transport: metricTransport,
            });
            return;
          }
        }
        res.statusCode = statusCode;
        res.setHeader('Content-Type', 'application/json');
        const gzipEligible = buf.length > 1024;
        if (acceptsGzip && gzipEligible) {
          // Compress on libuv's thread pool: this process's main thread is also the
          // desktop window's UI thread, so a synchronous gzip of a large transcript stalls it.
          zlib.gzip(buf, { level: 6 }, (err, gz) => {
            if (res.writableEnded) return;
            if (err) {
              res.setHeader('Content-Length', String(buf.length));
              res.end(buf);
              this.syncMetrics.recordRequest({
                routeKey,
                statusCode,
                durationMs: performance.now() - reqStart,
                rawBytes: buf.length,
                wireBytes: buf.length,
                gzipped: false,
                gzipEligible: true,
                transport: metricTransport,
              });
              return;
            }
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', String(gz.length));
            res.end(gz);
            this.syncMetrics.recordRequest({
              routeKey,
              statusCode,
              durationMs: performance.now() - reqStart,
              rawBytes: buf.length,
              wireBytes: gz.length,
              gzipped: true,
              gzipEligible: true,
              transport: metricTransport,
            });
          });
        } else {
          res.setHeader('Content-Length', String(buf.length));
          res.end(buf);
          this.syncMetrics.recordRequest({
            routeKey,
            statusCode,
            durationMs: performance.now() - reqStart,
            rawBytes: buf.length,
            wireBytes: buf.length,
            gzipped: false,
            gzipEligible,
            transport: metricTransport,
          });
        }
      };

      // Pairing routes are the only unauthenticated ones, and only on the phone listener.
      const pairing = this.hooks.pairing;
      if (opts.mobile && pairing && url.pathname === '/api/pair/info' && req.method === 'GET') {
        sendJson({
          ...pairing.info(),
          protocolVersion: MOBILE_PROTOCOL_VERSION,
          detectedTransport: requestTransport,
        });
        return;
      }
      if (opts.mobile && pairing && url.pathname === '/api/pair' && req.method === 'POST') {
        let body: Record<string, unknown> = {};
        try {
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const c of req) {
            total += (c as Buffer).length;
            if (total > 4096) throw new Error('too large');
            chunks.push(c as Buffer);
          }
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          sendJson({ ok: false, error: 'Invalid request body' }, 400);
          return;
        }
        const result = pairing.attempt(body, req.socket.remoteAddress || 'unknown', requestTransport);
        console.log(
          `[ControlServer] /api/pair from ${req.socket.remoteAddress} (${requestTransport ?? 'unknown'}) → ${result.status}`
        );
        if (result.status === 200 && this.hooks.getMobileEndpoints) {
          const endpoints = await this.hooks.getMobileEndpoints().catch(() => undefined);
          sendJson({ ...result.body, ...(endpoints ? { endpoints } : {}) }, result.status);
          return;
        }
        sendJson(result.body, result.status);
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const authResult = bearer ? authenticate(bearer, requestTransport) : null;
      if (!authResult) {
        sendJson(
          opts.mobile && pairing?.isRetiredLegacyToken(bearer) ? LEGACY_TOKEN_RETIRED : { error: 'Unauthorized' },
          401
        );
        return;
      }
      if (authResult.kind === 'device') this.trackDeviceSocket(authResult.deviceId, req.socket);
      if (opts.mobile && authResult.kind === 'legacy' && !this.legacySockets.has(req.socket)) {
        const socket = req.socket;
        this.legacySockets.add(socket);
        socket.once('close', () => this.legacySockets.delete(socket));
      }

      // A paired phone unpairing itself: same as Revoke on the desktop. The legacy token has
      // nothing to unpair, so it gets ok and no change.
      if (opts.mobile && req.method === 'POST' && url.pathname === '/api/unpair') {
        if (authResult.kind === 'device' && pairing) {
          // Reply first: revoking closes this very connection.
          const deviceId = authResult.deviceId;
          res.once('finish', () => pairing.revoke(deviceId));
          sendJson({ ok: true });
        } else {
          sendJson({ ok: true });
        }
        return;
      }
      const readRawBody = async (maxBytes = 55 * 1024 * 1024): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const c of req) {
          const buf = c as Buffer;
          total += buf.length;
          if (total > maxBytes) {
            throw new Error('Request body too large');
          }
          chunks.push(buf);
        }
        return Buffer.concat(chunks);
      };
      const readBody = async (): Promise<Record<string, unknown>> => {
        const raw = (await readRawBody()).toString('utf8').trim();
        return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      };

      try {
        // The phone's connection diagnostics: one line per state change, written to the host
        // log (restart.log) so a phone-side stuck or flapping connection can be read here.
        if (req.method === 'POST' && url.pathname === '/api/client-log') {
          const body = await readBody();
          const line = String(body.line ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300);
          const now = Date.now();
          if (line && now - this.lastClientLogAt >= 200) {
            this.lastClientLogAt = now;
            const who = (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
            console.log(`[phone ${who}] ${line}`);
          }
          sendJson({ ok: true });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/health') {
          sendJson({
            ok: true,
            protocolVersion: MOBILE_PROTOCOL_VERSION,
            seq: this.eventSeq,
            uptimeMs: Date.now() - this.startedAt,
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/metrics') {
          sendJson(
            { ...this.syncMetrics.snapshot({
              seq: this.eventSeq,
              activeSseClients: this.sseClients.size,
              activeGzipSseClients: this.sseGzipByRes.size,
              activeDeltaSseClients: this.sseDeltaClients.size,
              catalog: this.hooks.getCatalogStats?.(),
            }), discovery: this.registry.getDiscoveryStats?.() }
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/metrics/client') {
          const body = await readBody();
          const saved = this.syncMetrics.recordClientRollup(body);
          sendJson({ ok: Boolean(saved) }, saved ? 200 : 400);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/dictate/status') {
          const saved = this.store.getState().settings.dictation;
          const effective = this.hooks.resolveDictationSettings
            ? await this.hooks.resolveDictationSettings(saved, { waitForReady: false })
            : saved;
          sendJson(
            await checkDictationServer(effective, 3000, this.hooks.getLocalDictationState?.() ?? null)
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/dictate') {
          const t0 = Date.now();
          const audioBuf = await readRawBody();
          const readMs = Date.now() - t0;
          const contentType = String(req.headers['content-type'] || 'audio/wav');
          const saved = this.store.getState().settings.dictation;
          const effective = this.hooks.resolveDictationSettings
            ? await this.hooks.resolveDictationSettings(saved, { waitForReady: true })
            : saved;
          try {
            const result = await transcribeAudio(effective, audioBuf, contentType, {
              language: url.searchParams.get('language') || undefined,
              prompt: url.searchParams.get('prompt') || undefined,
            });
            console.log(
              `[ControlServer] /api/dictate ${audioExtensionFor(contentType)} ${audioBuf.length}B read=${readMs}ms upstream=${result.timing.upstreamMs}ms`
            );
            // `timing` lets clients separate transcription time from network/proxy overhead
            // (`yapyapMs` is the older name for `upstreamMs`, kept for existing phone builds).
            sendJson({
              ok: true,
              text: result.text,
              timing: { readMs, upstreamMs: result.timing.upstreamMs, yapyapMs: result.timing.upstreamMs },
            });
          } catch (err) {
            const status = err instanceof DictationError ? err.statusCode : 502;
            sendJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/events') {
          const clientId = (url.searchParams.get('clientId') || '').trim();
          const supportsDelta =
            url.searchParams.get('delta') === '1' || url.searchParams.get('delta') === 'true';
          const lastEventRaw =
            (req.headers['last-event-id'] as string | undefined) ||
            url.searchParams.get('lastEventId') ||
            '';
          const lastSeq = lastEventRaw ? Number(lastEventRaw) : 0;

          req.socket?.setNoDelay?.(true);
          const sseHeaders: Record<string, string> = {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          };
          if (acceptsGzip) {
            sseHeaders['Content-Encoding'] = 'gzip';
            sseHeaders['Vary'] = 'Accept-Encoding';
          }
          res.writeHead(200, sseHeaders);
          this.syncMetrics.recordSseConnect(metricTransport);
          if (acceptsGzip) {
            const gz = zlib.createGzip({ level: 5 });
            gz.on('error', () => this.removeSseClient(res));
            gz.pipe(res);
            gz.on('data', (chunk: Buffer) => {
              this.syncMetrics.recordSseCompressedWireBytes(chunk.length);
            });
            this.sseGzipByRes.set(res, gz);
          }
          const initialFrames: Array<{ event: string; frame: string }> = [
            {
              event: 'connected',
              frame: `id: ${this.eventSeq}\nevent: connected\ndata: ${JSON.stringify({
                ok: true,
                protocolVersion: MOBILE_PROTOCOL_VERSION,
                seq: this.eventSeq,
              })}\n\n`,
            },
          ];

          if (Number.isFinite(lastSeq) && lastSeq > 0) {
            if (lastSeq > this.eventSeq) {
              initialFrames.push({
                event: 'resync_required',
                frame: `id: ${this.eventSeq}\nevent: resync_required\ndata: ${JSON.stringify({
                  reason: 'host_restarted',
                  lastSeq,
                  currentSeq: this.eventSeq,
                })}\n\n`,
              });
            } else if (lastSeq < this.eventSeq) {
              const oldestSeq = this.eventBuffer[0]?.seq ?? this.eventSeq + 1;
              if (lastSeq + 1 < oldestSeq) {
                initialFrames.push({
                  event: 'resync_required',
                  frame: `id: ${this.eventSeq}\nevent: resync_required\ndata: ${JSON.stringify({
                    reason: 'buffer_gap',
                    lastSeq,
                    currentSeq: this.eventSeq,
                  })}\n\n`,
                });
              } else {
                if (clientId) this.sseClientIdByRes.set(res, clientId);
                // Deduplicate replaceable snapshot events (transcript/state/activity/usage/sessions)
                // during Last-Event-ID replay so a reconnecting phone never receives dozens of
                // obsolete full snapshots back-to-back over a slow link.
                const replayable = this.eventBuffer.filter(
                  (item) => item.seq > lastSeq && this.shouldDeliver(res, item)
                );
                const lastSeqByCoalesceKey = new Map<string, number>();
                for (const item of replayable) {
                  const key = sseCoalesceKey(item.event, item.sessionId);
                  if (key) lastSeqByCoalesceKey.set(key, item.seq);
                }
                for (const item of replayable) {
                  const key = sseCoalesceKey(item.event, item.sessionId);
                  if (key && lastSeqByCoalesceKey.get(key) !== item.seq) continue;
                  initialFrames.push({ event: item.event, frame: item.frame });
                  if (supportsDelta && item.event === 'transcript' && item.sessionId && item.transcriptSyncState) {
                    this.setClientTranscriptSyncState(res, item.sessionId, item.transcriptSyncState);
                  }
                }
              }
            }
          }
          for (const f of initialFrames) {
            this.syncMetrics.recordSseFrame(f.event, Buffer.byteLength(f.frame, 'utf8'), acceptsGzip);
          }
          this.writeSseFrame(res, initialFrames.map((f) => f.frame).join(''));

          if (clientId) this.sseClientIdByRes.set(res, clientId);
          if (supportsDelta) this.sseDeltaClients.add(res);
          this.sseClients.add(res);
          this.ensureKeepalive();
          req.on('close', () => {
            this.removeSseClient(res);
            if (clientId && ![...this.sseClientIdByRes.values()].includes(clientId)) {
              const prevSession = this.watchedSessionByClient.get(clientId);
              this.watchedSessionByClient.delete(clientId);
              this.watchedLimitByClient.delete(clientId);
              if (prevSession && !this.hasWatcherForSession(prevSession)) {
                this.lastTranscriptJsonBySession.delete(prevSession);
              }
            }
            if (clientId && this.hooks.watchSession) {
              void this.hooks.watchSession(`mobile:${clientId}`, null);
            }
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
          // Serve the cached discovery snapshot instantly when available (cold discover() can take
          // ~1s); a background refresh then pushes any changes to the client as sessions_delta.
          // `?lite=1` omits `catalog` and `usage` for fast resyncs when the phone already holds them.
          // Optional `?watchSessionId=<sid>&clientId=<cid>&transcriptLimit=<N>` pipelines watch
          // registration + active thread transcript (or incremental delta) into this single RTT.
          const lite = url.searchParams.get('lite') === '1' || url.searchParams.get('lite') === 'true';
          const watchSessionId = (url.searchParams.get('watchSessionId') || '').trim() || null;
          const clientId = String(url.searchParams.get('clientId') || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
          const rawLimit = Number(url.searchParams.get('transcriptLimit') || '40');
          const transcriptLimit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 40, 200));
          const wantDelta = url.searchParams.get('delta') === '1' || url.searchParams.get('delta') === 'true';
          const sinceTailId = (url.searchParams.get('sinceTailId') || '').trim() || null;

          const cached =
            typeof this.registry.getCached === 'function'
              ? this.registry.getCached()
              : { harnesses: [], sessions: [] };
          const useCached = cached.sessions.length > 0;
          const { harnesses, sessions: rawSessions } = useCached ? cached : await this.registry.discover();
          if (useCached) void this.triggerRefresh();
          const activeSet = new Set(this.hooks.getActiveWorkingSessionIds?.() ?? []);
          const sessions = rawSessions.map((s) =>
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
          const [usage, catalog, mobileEndpoints, watchedRawTranscript] = await Promise.all([
            !lite && this.hooks.getUsage ? this.hooks.getUsage(false).catch(() => undefined) : Promise.resolve(undefined),
            !lite && this.hooks.getCatalog ? this.hooks.getCatalog(false).catch(() => undefined) : Promise.resolve(undefined),
            opts.mobile && this.hooks.getMobileEndpoints
              ? this.hooks.getMobileEndpoints().catch(() => undefined)
              : Promise.resolve(undefined),
            watchSessionId
              ? Promise.all([
                  this.applyClientWatch(clientId, watchSessionId, transcriptLimit).catch(() => clientId),
                  this.registry.getTranscript(watchSessionId, transcriptLimit).catch(() => undefined),
                ]).then(([, tr]) => tr)
              : Promise.resolve(undefined),
          ]);
          const watchedPayload =
            watchSessionId && watchedRawTranscript
              ? this.buildClientTranscriptOrDelta(
                  clientId,
                  watchSessionId,
                  watchedRawTranscript,
                  wantDelta,
                  sinceTailId
                )
              : null;
          sendJson({
            protocolVersion: MOBILE_PROTOCOL_VERSION,
            seq: this.eventSeq,
            harnesses,
            sessions,
            activeWorkingSessionIds,
            state: slimStateForBootstrap(this.store.getState()),
            ...(usage !== undefined ? { usage } : {}),
            ...(catalog !== undefined ? { catalog } : {}),
            ...(requestTransport ? { transport: requestTransport } : {}),
            ...(mobileEndpoints ? { mobileEndpoints } : {}),
            ...(watchedPayload?.kind === 'delta'
              ? { watchedTranscriptDelta: watchedPayload.delta }
              : watchedPayload?.kind === 'full'
                ? { watchedTranscript: watchedPayload.transcript }
                : {}),
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/watch') {
          if (!this.hooks.watchSession) {
            sendJson({ ok: true });
            return;
          }
          const body = await readBody();
          const rawClientId = String(body.clientId || 'default');
          const sessionId = body.sessionId ? String(body.sessionId) : null;
          const limit = body.limit ? Number(body.limit) : 80;
          const clientId = await this.applyClientWatch(rawClientId, sessionId, limit);
          sendJson({ ok: true, paneId: `mobile:${clientId}`, sessionId });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/media') {
          const rawPath = url.searchParams.get('path') || '';
          const expanded = normalizeLocalFilePath(rawPath);
          let filePath = expanded;
          const snapshotCache = getMediaSnapshotCache();
          if (filePath && !fs.existsSync(filePath)) {
            const snapshotFallback = snapshotCache.getLatestSnapshotPath(filePath);
            if (snapshotFallback) {
              filePath = snapshotFallback;
            } else {
              const base = path.basename(filePath);
              if (base && base !== '.' && base !== '..') {
                const localConfigAtt = path.join(os.homedir(), '.config', 'super-harness', 'attachments', base);
                const localCacheAtt = path.join(os.homedir(), '.cache', 'super-harness', 'attachments', base);
                if (fs.existsSync(localConfigAtt)) filePath = localConfigAtt;
                else if (fs.existsSync(localCacheAtt)) filePath = localCacheAtt;
              }
            }
          }
          const isImmutableSnapshot = Boolean(filePath && snapshotCache.isSnapshotBlobPath(filePath));
          const ext = path.extname(filePath).toLowerCase();
          const contentType = MEDIA_MIME_TYPES[ext];
          if (!filePath || !contentType || !fs.existsSync(filePath)) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Media not found' }));
            return;
          }
          const stat = fs.statSync(filePath);
          if (!stat.isFile()) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Media not found' }));
            return;
          }

          // A file changed in the last two seconds is probably still being written (e.g. an
          // image generator flushing a PNG). Ask the client to retry instead of handing it a
          // truncated body that it might cache. Content-addressed snapshot blobs are written
          // atomically via rename, so they are always immediately complete.
          if (!isImmutableSnapshot && Date.now() - stat.mtimeMs < MEDIA_SETTLE_MS) {
            res.writeHead(503, { 'Retry-After': '2', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Media is still being written; retry shortly' }));
            return;
          }

          const rawRequested = url.searchParams.get('raw') === '1';
          const widthParam = Number(url.searchParams.get('w') || '0');
          const hasExplicitWidth = Number.isFinite(widthParam) && widthParam > 0;
          const shouldCompressWebp =
            !rawRequested &&
            ((TRANSCODABLE_IMAGE_EXTS.has(ext) &&
              (ext === '.png' || hasExplicitWidth || stat.size > 45_000)) ||
              ext === '.svg');
          const mediaVariant =
            !rawRequested && hasExplicitWidth && contentType.startsWith('video/')
              ? `poster-${Math.max(64, Math.min(1600, Math.round(widthParam)))}`
              : shouldCompressWebp
                ? `webp-${hasExplicitWidth ? Math.max(64, Math.min(2400, Math.round(widthParam))) : 1600}`
                : 'raw';
          const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}-${mediaVariant}"`;
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
          const ifNoneMatch =
            typeof req.headers['if-none-match'] === 'string'
              ? req.headers['if-none-match'].trim()
              : '';
          const cacheControlHeader = isImmutableSnapshot
            ? 'public, max-age=31536000, immutable'
            : 'no-cache';
          if (!rangeHeader && ifNoneMatch && ifNoneMatch === etag) {
            res.writeHead(304, {
              ETag: etag,
              'Cache-Control': cacheControlHeader,
            });
            res.end();
            return;
          }

          // A video asked for at a width (`w`) gets a poster frame, so lists can show a thumbnail
          // without downloading the clip. `raw=1` or no width still streams the video itself.
          if (!rawRequested && hasExplicitWidth && contentType.startsWith('video/')) {
            const maxW = Math.max(64, Math.min(1600, Math.round(widthParam)));
            const poster = await this.videoPosterToCachedJpeg(filePath, stat, maxW);
            if (poster && fs.existsSync(poster)) {
              const posterStat = fs.statSync(poster);
              res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Content-Length': String(posterStat.size),
                ETag: etag,
                'Cache-Control': 'no-cache',
              });
              streamMedia(res, poster, posterStat.size);
              return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: 'No poster frame for this video' }));
            return;
          }

          if (shouldCompressWebp) {
            const maxW = hasExplicitWidth ? Math.max(64, Math.min(2400, Math.round(widthParam))) : 1600;
            const quality = maxW <= 480 ? 74 : 78;
            const cachedWebp = await this.transcodeToCachedWebp(filePath, stat, maxW, quality);
            if (cachedWebp && fs.existsSync(cachedWebp)) {
              const webpStat = fs.statSync(cachedWebp);
              res.writeHead(200, {
                'Content-Type': 'image/webp',
                'Content-Length': String(webpStat.size),
                ETag: etag,
                'Cache-Control': cacheControlHeader,
              });
              streamMedia(res, cachedWebp, webpStat.size);
              return;
            }
          }

          if (rangeHeader) {
            const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
            if (match) {
              const fileSize = stat.size;
              const start = match[1] ? Number(match[1]) : 0;
              const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
              if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < fileSize && start <= end) {
                const chunkSize = end - start + 1;
                res.writeHead(206, {
                  'Content-Type': contentType,
                  'Content-Length': String(chunkSize),
                  'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                  'Accept-Ranges': 'bytes',
                  ETag: etag,
                  'Cache-Control': 'no-cache',
                });
                streamMedia(res, filePath, chunkSize, start);
                return;
              }
              res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
              res.end();
              return;
            }
          }

          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': String(stat.size),
            'Accept-Ranges': 'bytes',
            ETag: etag,
            // Transcoding was wanted but failed (often a damaged or partial image): don't let
            // clients cache this body.
            'Cache-Control': shouldCompressWebp ? 'no-store' : cacheControlHeader,
          });
          streamMedia(res, filePath, stat.size);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/harnesses') {
          const { harnesses } = await this.registry.discover();
          sendJson({ harnesses });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/harnesses/updates') {
          sendJson({ ok: true, jobs: this.hooks.getHarnessUpdateJobs?.() ?? [] });
          return;
        }

        const updateRoute = url.pathname.match(/^\/api\/harnesses\/([a-z]+)\/update(\/cancel)?$/);
        if (req.method === 'POST' && updateRoute) {
          const harness = updateRoute[1] as HarnessGroup;
          if (!this.registry.getDriver(harness)) {
            sendJson({ ok: false, error: `Unknown harness: ${harness}` }, 404);
            return;
          }
          if (updateRoute[2]) {
            sendJson({ ok: this.hooks.cancelHarnessUpdate?.(harness) ?? false });
            return;
          }
          if (!this.hooks.startHarnessUpdate) {
            sendJson({ ok: false, error: 'Updates are not available on this host.' }, 404);
            return;
          }
          const result = this.hooks.startHarnessUpdate(harness);
          sendJson(result, result.ok ? 202 : 409);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/search') {
          const q = (url.searchParams.get('q') || '').trim();
          const harness = url.searchParams.get('harness') || undefined;
          const rawLimit = Number(url.searchParams.get('limit') || '80');
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;
          if (!q) {
            sendJson({
              query: '',
              hits: [],
              indexing: false,
              indexedCount: 0,
              totalCount: 0,
            } satisfies SessionSearchResult);
            return;
          }
          if (this.hooks.searchSessions) {
            sendJson(await this.hooks.searchSessions(q, { harness, limit }));
            return;
          }
          const { sessions } = await this.readSessionInventory();
          const ql = q.toLowerCase();
          const hits = sessions
            .filter((s) => {
              if (s.harness === 'master') return false;
              if (harness && harness !== 'all' && s.harness !== harness && s.harnessGroup !== harness) return false;
              return `${s.title} ${s.summary || ''} ${s.preview} ${s.projectName} ${s.cwd}`
                .toLowerCase()
                .includes(ql);
            })
            .slice(0, limit)
            .map((s) => ({
              sessionId: s.id,
              score: 50,
              matchedIn: 'title' as const,
            }));
          sendJson({
            query: q,
            hits,
            indexing: false,
            indexedCount: sessions.length,
            totalCount: sessions.length,
          } satisfies SessionSearchResult);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          const { harnesses, sessions, activeWorkingSessionIds } = await this.readSessionInventory();
          const q = (url.searchParams.get('q') || '').toLowerCase();
          const harness = url.searchParams.get('harness') || '';
          const folderId = url.searchParams.get('folderId') || '';
          const liveOnly = url.searchParams.get('live') === 'true';
          const includeMaster = url.searchParams.get('includeMaster') === 'true';
          const fullTextHitIds =
            q && this.hooks.searchSessions
              ? new Set(
                  (
                    await this.hooks.searchSessions(q, { harness: harness || undefined, limit: 200 })
                  ).hits.map((h) => h.sessionId)
                )
              : null;
          const filtered = sessions.filter((s) => {
            if (!includeMaster && s.harness === 'master') return false;
            if (liveOnly && !s.isLive) return false;
            if (harness && s.harness !== harness && s.harnessGroup !== harness) return false;
            if (folderId && s.folderId !== folderId) return false;
            if (
              q &&
              !fullTextHitIds?.has(s.id) &&
              !`${s.title} ${s.summary || ''} ${s.projectName} ${s.cwd} ${s.preview} ${s.tags.join(' ')}`
                .toLowerCase()
                .includes(q)
            ) {
              return false;
            }
            return true;
          });
          sendJson({
            count: filtered.length,
            harnesses,
            sessions: filtered.slice(0, 200),
            activeWorkingSessionIds,
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/folders') {
          const state = this.store.getState();
          const cached =
            typeof this.registry.getCached === 'function'
              ? this.registry.getCached()
              : { harnesses: [], sessions: [] };
          const { sessions } =
            cached.sessions.length > 0 ? cached : await this.registry.discover();
          const sessionFolderCounts: Record<string, number> = {};
          for (const s of sessions) {
            if (s.harness === 'master') continue;
            const ov = state.overrides[s.id];
            const fid = ov && 'folderId' in ov ? ov.folderId : s.folderId;
            if (!fid) continue;
            sessionFolderCounts[fid] = (sessionFolderCounts[fid] ?? 0) + 1;
          }
          sendJson({
            folders: state.folders,
            sidebarGroupBy: state.settings.sidebarGroupBy,
            sessionFolderCounts,
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/transcript') {
          const sessionId = url.searchParams.get('sessionId') || '';
          const limit = Number(url.searchParams.get('limit') || '20');
          const clampedLimit = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 20, 200));
          const compact = url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true';
          const wantDelta = url.searchParams.get('delta') === '1' || url.searchParams.get('delta') === 'true';
          const sinceTailId = (url.searchParams.get('sinceTailId') || '').trim() || null;
          const clientId = String(url.searchParams.get('clientId') || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
          const tr = await this.registry.getTranscript(sessionId, clampedLimit);
          if (wantDelta) {
            const payload = this.buildClientTranscriptOrDelta(clientId, sessionId, tr, true, sinceTailId);
            sendJson(payload);
            return;
          }
          // Pre-serialization digest + gzip cache: when `registry.transcriptCache` returns the
          // exact same object identity, reuse its compacted JSON buffer, ETag, and gzipped bytes
          // without re-compacting, re-stringifying, re-hashing, or re-compressing.
          if (tr && typeof tr === 'object') {
            const modeKey = compact ? 'compact' : 'full';
            let byMode = this.transcriptWireCache.get(tr as object);
            let cachedWire = byMode?.get(modeKey);
            if (!cachedWire) {
              const outObj = compact ? compactTranscriptForMobile(tr) : tr;
              const buf = Buffer.from(JSON.stringify(outObj), 'utf8');
              const etag = `"${crypto.createHash('sha1').update(buf).digest('base64url')}"`;
              cachedWire = { buf, etag };
              if (!byMode) {
                byMode = new Map();
                this.transcriptWireCache.set(tr as object, byMode);
              }
              byMode.set(modeKey, cachedWire);
            }
            if (compact && url.searchParams.get('clientId')) {
              const syncState = buildTranscriptSyncState(compactTranscriptForMobile(tr));
              if (syncState) this.seedSseTranscriptSyncForClient(clientId, sessionId, syncState);
            }
            res.setHeader('ETag', cachedWire.etag);
            res.setHeader('Cache-Control', 'no-cache');
            if (req.headers['if-none-match'] === cachedWire.etag) {
              res.statusCode = 304;
              res.end();
              this.syncMetrics.recordRequest({
                routeKey,
                statusCode: 304,
                durationMs: performance.now() - reqStart,
                rawBytes: cachedWire.buf.length,
                wireBytes: 0,
                gzipped: false,
                gzipEligible: false,
                transport: metricTransport,
              });
              return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            const gzipEligible = cachedWire.buf.length > 1024;
            if (acceptsGzip && gzipEligible) {
              if (cachedWire.gzBuf) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Length', String(cachedWire.gzBuf.length));
                res.end(cachedWire.gzBuf);
                this.syncMetrics.recordRequest({
                  routeKey,
                  statusCode: 200,
                  durationMs: performance.now() - reqStart,
                  rawBytes: cachedWire.buf.length,
                  wireBytes: cachedWire.gzBuf.length,
                  gzipped: true,
                  gzipEligible: true,
                  transport: metricTransport,
                });
                return;
              }
              const wireEntry = cachedWire;
              zlib.gzip(wireEntry.buf, { level: 6 }, (err, gz) => {
                if (res.writableEnded) return;
                if (err) {
                  res.setHeader('Content-Length', String(wireEntry.buf.length));
                  res.end(wireEntry.buf);
                  this.syncMetrics.recordRequest({
                    routeKey,
                    statusCode: 200,
                    durationMs: performance.now() - reqStart,
                    rawBytes: wireEntry.buf.length,
                    wireBytes: wireEntry.buf.length,
                    gzipped: false,
                    gzipEligible: true,
                    transport: metricTransport,
                  });
                  return;
                }
                wireEntry.gzBuf = gz;
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Length', String(gz.length));
                res.end(gz);
                this.syncMetrics.recordRequest({
                  routeKey,
                  statusCode: 200,
                  durationMs: performance.now() - reqStart,
                  rawBytes: wireEntry.buf.length,
                  wireBytes: gz.length,
                  gzipped: true,
                  gzipEligible: true,
                  transport: metricTransport,
                });
              });
              return;
            }
            res.setHeader('Content-Length', String(cachedWire.buf.length));
            res.end(cachedWire.buf);
            this.syncMetrics.recordRequest({
              routeKey,
              statusCode: 200,
              durationMs: performance.now() - reqStart,
              rawBytes: cachedWire.buf.length,
              wireBytes: cachedWire.buf.length,
              gzipped: false,
              gzipEligible,
              transport: metricTransport,
            });
            return;
          }
          sendJson(compact ? compactTranscriptForMobile(tr) : tr);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/usage') {
          if (!this.hooks.getUsage) {
            sendJson({ error: 'Usage endpoint not configured' }, 404);
            return;
          }
          const force = url.searchParams.get('force') === 'true';
          const usage = await this.hooks.getUsage(force);
          sendJson(usage);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/catalog') {
          if (!this.hooks.getCatalog) {
            sendJson({ error: 'Catalog endpoint not configured' }, 404);
            return;
          }
          const force = url.searchParams.get('force') === 'true';
          const catalog = await this.hooks.getCatalog(force);
          sendJson(catalog);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/send') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          const rawMessage = String(body.message ?? body.prompt ?? '');
          const rawAttachments = Array.isArray(body.attachments)
            ? (body.attachments as ImageAttachment[])
            : undefined;
          const mode = body.mode === 'queue' ? 'queue' : 'steer';

          // Attachments go through the dispatcher unchanged, exactly like desktop sends: it moves
          // non-image files into the prompt for local sessions, and remote-host drivers copy them.
          const message = rawMessage;
          const attachments = rawAttachments && rawAttachments.length > 0 ? rawAttachments : undefined;

          // Default to immediate steer (force: true); long-press Queue sends mode: 'queue'.
          const result =
            mode === 'queue'
              ? this.hooks.queueMessage
                ? await this.hooks.queueMessage(sessionId, message, attachments)
                : await this.dispatcher.queueToSession(sessionId, message, attachments)
              : await (async () => {
                  const opts = { force: typeof body.force === 'boolean' ? body.force : true };
                  return this.hooks.sendMessage
                    ? this.hooks.sendMessage(sessionId, message, attachments, opts)
                    : this.dispatcher.sendToSession(sessionId, message, attachments, opts);
                })();

          if (result.ok && sessionId) {
            // Ensure liveSync is actively watching this session and immediately broadcast
            // live working activity. Do NOT fabricate transient `mobile-opt-*` messages
            // that vanish on the next disk poll before the harness flushes.
            void this.hooks.watchSession?.('mobile-active', sessionId, 20).catch(() => {});
            const wasQueued =
              result.queued === true ||
              (mode === 'queue' &&
                typeof result.dispatchedVia === 'string' &&
                /\b(queued|queue|held|follow_up)\b/i.test(result.dispatchedVia));
            if (!wasQueued && !result.settled) {
              this.hooks.onMessageSent?.(sessionId);
            }
          }

          sendJson(result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/queue/manage') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          const id = String(body.id || '');
          const action = body.action === 'send' || body.action === 'remove' ? body.action : null;
          if (!sessionId || !id || !action) {
            sendJson({ ok: false, error: 'sessionId, id, and action ("send" | "remove") are required' }, 400);
            return;
          }
          const result = this.hooks.manageQueuedMessage
            ? await this.hooks.manageQueuedMessage(sessionId, id, action)
            : await this.dispatcher.manageQueuedMessage(sessionId, id, action);
          if (result.ok && action === 'send' && !result.queued && !result.settled) {
            void this.hooks.watchSession?.('mobile-active', sessionId, 20).catch(() => {});
            this.hooks.onMessageSent?.(sessionId);
          }
          sendJson(result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/abort') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          // A stop interrupts a live turn, so record who asked for it.
          console.log(
            `[abort] session=${sessionId} from=${req.socket.remoteAddress ?? '?'} ua=${String(req.headers['user-agent'] ?? '').slice(0, 60)}`
          );
          const result = this.hooks.abortRun
            ? await this.hooks.abortRun(sessionId)
            : await this.dispatcher.abort(sessionId);
          sendJson(result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/start') {
          const body = await readBody();
          const result = await this.dispatcher.startNewSession(
            body as unknown as StartSessionRequest
          );
          await this.triggerRefresh();
          sendJson(result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/sessions/read') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          if (!sessionId) {
            sendJson({ ok: false, error: 'sessionId required' }, 400);
            return;
          }
          if (body.unread === true) this.store.markUnread(sessionId);
          else this.store.markRead([{ sessionId, updatedAt: Date.now() }]);
          await this.triggerRefresh();
          sendJson({ ok: true, sessionId, unread: body.unread === true });
          return;
        }

        if (url.pathname === '/api/orchestrator/memory') {
          if (req.method === 'GET') {
            sendJson({ path: ORCHESTRATOR_MEMORY_PATH, content: readOrchestratorMemory() });
            return;
          }
          if (req.method === 'POST' || req.method === 'PUT') {
            const body = await readBody();
            const result = writeOrchestratorMemory(String(body.content ?? ''));
            sendJson({ ...result, path: ORCHESTRATOR_MEMORY_PATH }, result.ok ? 200 : 400);
            return;
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/session-config') {
          const body = await readBody();
          const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
          const result = await this.dispatcher.updateSessionConfig(String(body.sessionId || ''), {
            model: str(body.model),
            reasoningEffort: str(body.reasoningEffort),
            permissionMode: str(body.permissionMode),
            restart: body.restart === true,
          });
          await this.triggerRefresh();
          sendJson(result, result.error && result.results.length === 0 ? 400 : 200);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/organize') {
          const body = await readBody();
          const actions = Array.isArray(body.actions)
            ? (body.actions as OrganizeAction[])
            : [body as unknown as OrganizeAction];
          const state = this.store.applyOrganize(actions);
          this.hooks.onOrganize?.(actions);
          await this.triggerRefresh();
          sendJson({ ok: true, folders: state.folders, state: slimStateForBootstrap(state) });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/archive') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          const killTmux = Boolean(body.killTmux);
          const result = await this.dispatcher.archiveSession(sessionId, { killTmux });
          console.log(
            `[ControlServer] /api/archive session=${sessionId} ok=${result.ok} method=${result.method ?? 'none'}`
          );
          // State is already persisted synchronously inside dispatcher.archiveSession;
          // reply immediately so slow remote-host refreshes cannot time out mobile clients.
          void this.triggerRefresh();
          sendJson(result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/fork') {
          const body = await readBody();
          const sessionId = String(body.sessionId || '');
          const result = await this.dispatcher.forkSession(sessionId);
          console.log(
            `[ControlServer] /api/fork session=${sessionId} ok=${result.ok} new=${result.sessionId ?? '-'}${result.error ? ` error=${result.error}` : ''}`
          );
          void this.triggerRefresh();
          sendJson(result);
          return;
        }

                if (req.method === 'POST' && url.pathname === '/api/attachments') {
          if (!this.hooks.saveAttachment && !this.hooks.saveRawAttachment) {
            sendJson({ error: 'Attachments endpoint not configured' }, 404);
            return;
          }
          const reqContentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (reqContentType && reqContentType !== 'application/json' && this.hooks.saveRawAttachment) {
            const rawBuf = await readRawBody(55 * 1024 * 1024);
            if (rawBuf.length === 0) {
              sendJson({ error: 'Empty attachment payload' }, 400);
              return;
            }
            const headerName = String(req.headers['x-filename'] || url.searchParams.get('filename') || '').trim();
            const decodedName = headerName ? decodeURIComponent(headerName) : undefined;
            const attachment = await this.hooks.saveRawAttachment(rawBuf, reqContentType, decodedName);
            sendJson(
              attachment.path
                ? { ...attachment, previewDataUrl: undefined }
                : attachment
            );
            return;
          }
          const body = await readBody();
          const dataUrl = String(body.dataUrl || '');
          const filename = body.filename ? String(body.filename) : undefined;
          const attachment = await this.hooks.saveAttachment!(dataUrl, filename);
          // Avoid echoing multi-MB base64 dataUrl back down cellular/Tailscale links when saved to disk.
          sendJson(
            attachment.path
              ? { ...attachment, previewDataUrl: undefined }
              : attachment
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/push/register') {
          if (!this.hooks.registerPushDevice) {
            sendJson({ ok: false, error: 'Push notifications not configured on host' }, 404);
            return;
          }
          const body = await readBody();
          const record = this.hooks.registerPushDevice({
            rid: typeof body.rid === 'string' ? body.rid : undefined,
            relayUrl: typeof body.relayUrl === 'string' ? body.relayUrl : undefined,
            enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
            badgeEnabled: typeof body.badgeEnabled === 'boolean' ? body.badgeEnabled : undefined,
            liveActivitiesEnabled:
              typeof body.liveActivitiesEnabled === 'boolean' ? body.liveActivitiesEnabled : undefined,
            authToken: bearer,
            pairedDeviceId: authResult.kind === 'device' ? authResult.deviceId : undefined,
          });
          sendJson({ ok: Boolean(record), device: record });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/push/test') {
          if (!this.hooks.sendTestPush) {
            sendJson({ ok: false, error: 'Push notifications not configured on host' }, 404);
            return;
          }
          const body = await readBody();
          const result = await this.hooks.sendTestPush({
            title: typeof body.title === 'string' ? body.title : undefined,
            body: typeof body.body === 'string' ? body.body : undefined,
          });
          sendJson({ ok: true, result });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/swarm') {
          const sessionId = (url.searchParams.get('sessionId') || '').trim();
          if (!sessionId) {
            sendJson({ error: 'sessionId required' }, 400);
            return;
          }
          const limitRaw = url.searchParams.get('limit');
          const limit = limitRaw && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined;
          const session = this.registry.getSession(sessionId);
          const nativeId = session?.nativeId || sessionId;
          const parentNativeId = session?.parentSessionId
            ? this.registry.getSession(session.parentSessionId)?.nativeId || session.parentSessionId
            : undefined;
          const board = readSwarmBoard(nativeId, {
            parentConversationId: parentNativeId,
            limit,
          });
          if (!board) {
            sendJson({ error: 'Swarm board not found for session' }, 404);
            return;
          }
          sendJson(board);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/files/preview') {
          if (!this.hooks.readFilePreview) {
            sendJson({ error: 'File preview endpoint not configured' }, 404);
            return;
          }
          const filePath = normalizeLocalFilePath(url.searchParams.get('path') || '');
          const startLine = url.searchParams.get('startLine')
            ? Number(url.searchParams.get('startLine'))
            : undefined;
          const endLine = url.searchParams.get('endLine')
            ? Number(url.searchParams.get('endLine'))
            : undefined;
          const preview = await this.hooks.readFilePreview(filePath, startLine, endLine);
          sendJson(preview);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/files/download') {
          const filePath = normalizeLocalFilePath(url.searchParams.get('path') || '');
          if (!filePath || !fs.existsSync(filePath)) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'File not found' }));
            return;
          }
          let stat: fs.Stats;
          try {
            stat = fs.statSync(filePath);
          } catch {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'File not found' }));
            return;
          }
          if (stat.isDirectory()) {
            try {
              const zipped = await zipDirectoryToTempFile(filePath, {
                maxArchiveBytes: MAX_FILE_DOWNLOAD_BYTES,
              });
              res.writeHead(200, {
                'Content-Type': 'application/zip',
                'Content-Length': String(zipped.sizeBytes),
                'Content-Disposition': `attachment; filename="${zipped.fileName}"`,
                'Cache-Control': 'no-store',
              });
              const zipStream = fs.createReadStream(zipped.zipPath);
              zipStream.on('close', zipped.cleanup);
              zipStream.on('error', () => {
                zipped.cleanup();
                if (!res.headersSent) {
                  res.statusCode = 500;
                }
                res.end();
              });
              res.on('close', zipped.cleanup);
              zipStream.pipe(res);
            } catch (err) {
              const status = err instanceof FolderZipError ? err.statusCode : 500;
              const message = err instanceof Error ? err.message : 'Failed to zip folder';
              res.statusCode = status;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: message }));
            }
            return;
          }
          if (!stat.isFile()) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Path is not a file or folder' }));
            return;
          }
          if (stat.size > MAX_FILE_DOWNLOAD_BYTES) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'File exceeds download size limit (200 MB)' }));
            return;
          }
          const ext = path.extname(filePath).toLowerCase();
          const mime =
            MEDIA_MIME_TYPES[ext] ||
            (ext === '.zip'
              ? 'application/zip'
              : ext === '.pdf'
                ? 'application/pdf'
                : ext === '.json'
                  ? 'application/json'
                  : 'application/octet-stream');
          const safeName = path.basename(filePath).replace(/["\r\n\\]/g, '_');
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': String(stat.size),
            'Content-Disposition': `attachment; filename="${safeName}"`,
            'Cache-Control': 'no-store',
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/settings') {
          const body = await readBody();
          for (const key of HOST_ONLY_SETTING_KEYS) delete body[key];
          const state = this.store.updateSettings(body as Partial<SuperHarnessSettings>);
          await this.triggerRefresh();
          sendJson({ ok: true, settings: redactStateForClients(state).settings });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/control-harness') {
          const body = await readBody();
          const result = await this.dispatcher.controlHarness(
            body.harness as HarnessGroup,
            body.action as
              | 'start_remote'
              | 'stop_remote'
              | 'open_desktop'
              | 'apply_setup'
              | 'open_login_terminal'
          );
          await this.triggerRefresh();
          sendJson(result);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/summaries') {
          sendJson({ summaries: this.hooks.getSummaries?.() ?? {} });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/summaries/refresh') {
          const body = await readBody();
          if (!this.hooks.refreshSummaries) {
            sendJson({ ok: false, error: 'Summaries not configured' }, 404);
            return;
          }
          const sessionIds = Array.isArray(body.sessionIds)
            ? body.sessionIds.filter((x: unknown): x is string => typeof x === 'string')
            : undefined;
          sendJson(await this.hooks.refreshSummaries({ force: Boolean(body.force), sessionIds }));
          return;
        }

        if (!opts.mobile && req.method === 'POST' && url.pathname === '/api/pair/open') {
          if (!this.hooks.openPairing) {
            sendJson({ ok: false, error: 'Pairing not configured on host' }, 404);
            return;
          }
          const result = await this.hooks.openPairing();
          if ('error' in result) {
            sendJson({ ok: false, error: result.error }, 409);
            return;
          }
          sendJson({ ok: true, ...result });
          return;
        }

        // Loopback only (the `superharness` CLI on this machine), never from a phone.
        if (!opts.mobile && req.method === 'POST' && url.pathname === '/api/web/rotate-token') {
          if (!this.hooks.rotateWebToken) {
            sendJson({ ok: false, error: 'Rotate hook not configured' }, 404);
            return;
          }
          sendJson(this.hooks.rotateWebToken());
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/restart') {
          const body = await readBody();
          if (!this.hooks.restartApp) {
            sendJson({ ok: false, error: 'Restart hook not configured' }, 404);
            return;
          }
          const result = await this.hooks.restartApp({
            build: Boolean(body.build),
          });
          sendJson(result);
          return;
        }

        sendJson({ error: 'Not found' }, 404);
      } catch (err) {
        sendJson(
          {
            error: err instanceof Error ? err.message : String(err),
          },
          500
        );
      }
    };
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(
        this.createRequestHandler((bearer) => (bearer === this.token ? { kind: 'legacy' } : null))
      );
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
          this.server = srv;
          resolve(this.port);
        } else {
          reject(new Error('Failed to bind control server'));
        }
      });
      srv.on('error', reject);
    });
  }

  async syncMobileListener(cfg?: MobileApiSettings): Promise<number> {
    if (!cfg || !cfg.enabled) {
      this.closeMobileListener();
      return 0;
    }
    const host = cfg.bindHost || '0.0.0.0';
    const port = Number.isFinite(cfg.port) && cfg.port >= 0 ? cfg.port : 47890;
    const nextKey = `${host}:${port}:${cfg.token}`;
    if (this.mobileServer && this.mobileConfigKey === nextKey) {
      return this.mobilePort;
    }

    this.closeMobileListener();

    return new Promise((resolve) => {
      const legacyToken = cfg.token;
      const srv = http.createServer(
        this.createRequestHandler(
          (bearer, transport) =>
            this.hooks.pairing
              ? this.hooks.pairing.authenticate(bearer, transport)
              : legacyToken && bearer === legacyToken
                ? { kind: 'legacy' }
                : null,
          { mobile: true }
        )
      );
      // Keep phone connections open between requests. Node's 5s default closes the connection
      // between a mic tap and the audio upload, so every dictation paid for a new handshake.
      // Allow up to 5 minutes per request so live-streamed voice dictations upload smoothly while speaking.
      // Plain HTTP is only served over Tailscale (encrypted by WireGuard) and to this computer
      // (the Tailcat tunnel's local end). Connections from the LAN or anywhere else are dropped
      // before a byte is read, so tokens, messages and files never cross the LAN unencrypted.
      srv.on('connection', (socket) => {
        if (!isTailnetOrLoopbackPeer(socket.remoteAddress)) socket.destroy();
      });
      srv.keepAliveTimeout = 75_000;
      srv.headersTimeout = 80_000;
      srv.requestTimeout = 5 * 60_000;
      srv.on('error', (err) => {
        console.error('[ControlServer] Mobile API listener failed:', err);
        this.mobileServer = null;
        this.mobilePort = 0;
        this.mobileConfigKey = '';
        resolve(0);
      });
      srv.listen(port, host, () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.mobileServer = srv;
          this.mobilePort = addr.port;
          this.mobileConfigKey = nextKey;
          console.log(`[ControlServer] Mobile API listening on http://${host}:${addr.port}`);
          resolve(addr.port);
        } else {
          resolve(0);
        }
      });
    });
  }

  private closeMobileListener(): void {
    if (this.mobileServer) {
      this.mobileServer.close();
      this.mobileServer = null;
    }
    this.mobilePort = 0;
    this.mobileConfigKey = '';
  }

  close(): void {
    if (this.sseKeepaliveTimer) {
      clearInterval(this.sseKeepaliveTimer);
      this.sseKeepaliveTimer = null;
    }
    for (const timer of this.sseDrainTimerByRes.values()) {
      clearTimeout(timer);
    }
    this.sseDrainTimerByRes.clear();
    this.ssePendingByRes.clear();
    this.sseDrainArmed.clear();
    this.sseDeltaClients.clear();
    this.sseTranscriptSyncByRes.clear();
    this.watchedLimitByClient.clear();
    this.lastTranscriptJsonBySession.clear();
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.closeMobileListener();
    this.server?.close();
    this.server = null;
  }
}

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HarnessCatalog,
  HarnessDetection,
  SuperHarnessState,
  UnifiedMessage,
  UnifiedSession,
} from '../src/shared/types';
import {
  ControlServer,
  buildTranscriptSyncState,
  compactTranscriptForMobile,
  computeTranscriptDelta,
} from '../src/main/services/controlServer';
import { HarnessCatalogService } from '../src/main/services/catalogService';
import { SyncMetricsCollector, normalizeMetricRoute } from '../src/main/services/syncMetrics';
import { OffloadPool } from '../src/main/workers/offloadPool';
import type { HarnessRegistry } from '../src/main/adapters/registry';
import type { ConfigStore } from '../src/main/store/configStore';
import type { HarnessDispatcher } from '../src/main/services/dispatcher';

function makeMsg(id: string, text: string, extraBlocks: unknown[] = []): UnifiedMessage {
  return {
    id,
    role: 'assistant',
    timestamp: 1000,
    blocks: [{ type: 'text', text }, ...extraBlocks] as UnifiedMessage['blocks'],
  };
}

function makeFixtureServer() {
  const sampleHarness: HarnessDetection = {
    id: 'codex',
    name: 'OpenAI Codex',
    installed: true,
    binaryPath: '/usr/bin/codex',
    version: '0.1.0',
    runningProcesses: 1,
    desktopAppRunning: false,
    daemonRunning: true,
    remoteControlEnabled: false,
    activeSessionCount: 1,
    totalSessionCount: 1,
    capabilities: {
      canStartNew: true,
      canResume: true,
      canTmuxMirror: false,
      canControlDaemon: false,
    },
  };

  const sampleSession: UnifiedSession = {
    id: 'codex:s1',
    nativeId: 's1',
    harness: 'codex',
    harnessGroup: 'codex',
    title: 'Sync Perf',
    preview: 'Testing sync optimization',
    cwd: '/tmp/super-harness',
    projectName: 'super-harness',
    status: 'idle',
    isLive: true,
    isRemote: false,
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    folderId: null,
    tags: [],
    hidden: false,
    dispatchMode: 'codex-resume',
  };

  const state = {
    settings: {
      pollIntervalMs: 5000,
      maxSessionsPerHarness: 80,
      sidebarGroupBy: 'native',
      showArchived: false,
      showHidden: false,
      enabledHarnesses: { codex: true, claude: true, antigravity: true },
      master: { harness: 'claude', model: '', cwd: '/tmp', autoApplyActions: true },
      defaultNewSessionCwd: '/tmp',
      apps: {
        fileClickAction: 'internal',
        folderClickAction: 'file-manager',
        editorCommand: '',
        fileManagerCommand: '',
        terminalCommand: '',
      },
      mobileApi: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        token: 'mobile-secret-token',
      },
    },
    folders: [],
    overrides: {},
    masterMessages: [],
  } as SuperHarnessState;

  const store = {
    getState: () => state,
    markRead: () => false,
  } as unknown as ConfigStore;

  const registry = {
    discover: vi.fn(async () => ({ harnesses: [sampleHarness], sessions: [sampleSession] })),
    getCached: vi.fn(() => ({ harnesses: [sampleHarness], sessions: [sampleSession] })),
    getSession: vi.fn(() => sampleSession),
    getTranscript: vi.fn(async (sessionId: string) => ({
      sessionId,
      messages: [makeMsg('m1', 'hello')],
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 1234,
    })),
  } as unknown as HarnessRegistry;

  const dispatcher = {} as unknown as HarnessDispatcher;

  const manageQueuedMessage = vi.fn(async (_sessionId: string, id: string, action: 'send' | 'remove') => ({
    ok: true,
    runId: id,
    dispatchedVia: action === 'send' ? 'steered-now' : undefined,
  }));

  const watchSession = vi.fn(async () => {});
  const server = new ControlServer(store, registry, dispatcher, async () => {}, {
    watchSession,
    manageQueuedMessage,
    getCatalogStats: () => ({
      cached: true,
      updatedAt: 1700000000000,
      lastBuildMs: 42.5,
      lastBuiltOnWorker: true,
    }),
  });

  return { server, manageQueuedMessage, registry, watchSession };
}

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

function openSseCollector(opts: {
  port: number;
  token: string;
  path: string;
  gzip?: boolean;
  lastEventId?: string;
}): Promise<{
  events: ParsedSseEvent[];
  headers: http.IncomingHttpHeaders;
  waitForCount: (n: number, timeoutMs?: number) => Promise<ParsedSseEvent[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.token}`,
      Accept: 'text/event-stream',
    };
    if (opts.gzip) headers['Accept-Encoding'] = 'gzip';
    if (opts.lastEventId) headers['Last-Event-ID'] = opts.lastEventId;

    const req = http.get(
      { host: '127.0.0.1', port: opts.port, path: opts.path, headers },
      (res) => {
        const events: ParsedSseEvent[] = [];
        const waiters: Array<{ n: number; fn: () => void }> = [];
        let buf = '';

        const processText = (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (!raw.trim() || raw.trim().startsWith(':')) continue;
            let id: string | undefined;
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of raw.split('\n')) {
              if (line.startsWith('id:')) id = line.slice(3).trim();
              else if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              const joined = dataLines.join('\n');
              let parsed: unknown = joined;
              try {
                parsed = JSON.parse(joined);
              } catch {
                // keep string
              }
              events.push({ id, event, data: parsed });
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (events.length >= waiters[i].n) {
                  const w = waiters.splice(i, 1)[0];
                  w.fn();
                }
              }
            }
          }
        };

        const stream: NodeJS.ReadableStream =
          res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
        stream.on('data', (chunk: Buffer) => processText(chunk.toString('utf8')));
        stream.on('error', () => {});

        resolve({
          events,
          headers: res.headers,
          waitForCount: (n: number, timeoutMs = 3000) => {
            if (events.length >= n) return Promise.resolve(events);
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(
                () => rejWait(new Error(`Timed out waiting for ${n} SSE events (got ${events.length})`)),
                timeoutMs
              );
              waiters.push({
                n,
                fn: () => {
                  clearTimeout(timer);
                  resWait(events);
                },
              });
            });
          },
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      }
    );
    req.on('error', reject);
  });
}

describe('compactTranscriptForMobile file_change compaction', () => {
  it('compacts file_change.changes[].diff on historical messages and caps extreme recent diffs', () => {
    const bigHistoricalDiff = '+line\n'.repeat(600); // 3600 chars > 1200
    const mediumRecentDiff = '+ok\n'.repeat(600); // 2400 chars <= 8000
    const giantRecentDiff = '+huge\n'.repeat(2500); // 15000 chars > 8000

    const tr = {
      sessionId: 'antigravity:s1',
      messages: [
        makeMsg('m1', 'hist', [
          {
            type: 'file_change',
            changes: [
              { path: 'src/a.ts', kind: 'modify', diff: bigHistoricalDiff },
              { path: 'src/b.ts', kind: 'modify', diff: 'small diff' },
            ],
            status: 'completed',
          },
        ]),
        makeMsg('m2', 'recent-1', [
          {
            type: 'file_change',
            changes: [{ path: 'src/c.ts', kind: 'modify', diff: mediumRecentDiff }],
            status: 'completed',
          },
        ]),
        makeMsg('m3', 'recent-2', [
          {
            type: 'file_change',
            changes: [{ path: 'src/d.ts', kind: 'modify', diff: giantRecentDiff }],
            status: 'completed',
          },
        ]),
        makeMsg('m4', 'running', [
          {
            type: 'file_change',
            changes: [{ path: 'src/e.ts', kind: 'modify', diff: giantRecentDiff }],
            status: 'running',
          },
        ]),
      ],
      totalCount: 4,
      hasMore: false,
      sourceMtimeMs: 100,
    };

    const compacted = compactTranscriptForMobile(tr);
    const m1Changes = (compacted.messages[0].blocks[1] as { changes: Array<{ diff?: string }> }).changes;
    expect(m1Changes[0].diff!.length).toBeLessThan(1210);
    expect(m1Changes[0].diff!.endsWith('\n…')).toBe(true);
    expect(m1Changes[1].diff).toBe('small diff');

    // Recent medium diff preserved in full
    const m2Changes = (compacted.messages[1].blocks[1] as { changes: Array<{ diff?: string }> }).changes;
    expect(m2Changes[0].diff).toBe(mediumRecentDiff);

    // Pathological recent diff capped at 8000 chars
    const m3Changes = (compacted.messages[2].blocks[1] as { changes: Array<{ diff?: string }> }).changes;
    expect(m3Changes[0].diff!.length).toBeLessThan(8010);
    expect(m3Changes[0].diff!.endsWith('\n…')).toBe(true);

    // Actively running block untouched
    const m4Changes = (compacted.messages[3].blocks[1] as { changes: Array<{ diff?: string }> }).changes;
    expect(m4Changes[0].diff).toBe(giantRecentDiff);
  });
});

describe('computeTranscriptDelta pure logic', () => {
  it('computes a compact tail delta when leading prefix matches and falls back on window slide', () => {
    const baseMsgs = [
      makeMsg('m1', 'a'.repeat(500)),
      makeMsg('m2', 'b'.repeat(500)),
      makeMsg('m3', 'c'.repeat(500)),
      makeMsg('m4', 'd'.repeat(500)),
      makeMsg('m5', 'initial tail'),
    ];
    const baseTr = {
      sessionId: 'codex:s1',
      messages: baseMsgs,
      totalCount: 5,
      hasMore: false,
      sourceMtimeMs: 1000,
    };
    const prevSync = buildTranscriptSyncState(baseTr)!;

    // Tail edit -> keepCount = 4, baseTailId = m4, appendMessages = [m5']
    const updatedTr = {
      ...baseTr,
      messages: [...baseMsgs.slice(0, 4), makeMsg('m5', 'updated tail with answer')],
      sourceMtimeMs: 2000,
    };
    const updatedSync = buildTranscriptSyncState(updatedTr)!;
    const delta = computeTranscriptDelta(prevSync, updatedTr, updatedSync);
    expect(delta).not.toBeNull();
    expect(delta!.keepCount).toBe(4);
    expect(delta!.baseTailId).toBe('m4');
    expect(delta!.appendMessages).toHaveLength(1);
    expect((delta!.appendMessages[0] as UnifiedMessage).id).toBe('m5');

    // LiveActivity-only change -> appendMessages = []
    const activityOnlyTr = {
      ...updatedTr,
      sourceMtimeMs: 3000,
      liveActivity: { isWorking: false },
    };
    const activityDelta = computeTranscriptDelta(
      updatedSync,
      activityOnlyTr,
      buildTranscriptSyncState(activityOnlyTr)
    );
    expect(activityDelta).not.toBeNull();
    expect(activityDelta!.keepCount).toBe(5);
    expect(activityDelta!.baseTailId).toBe('m5');
    expect(activityDelta!.appendMessages).toHaveLength(0);

    // Sliding window shift (m1 dropped, m6 added) -> falls back to null (full transcript)
    const slidTr = {
      ...baseTr,
      messages: [...baseMsgs.slice(1), makeMsg('m6', 'new turn')],
      sourceMtimeMs: 4000,
    };
    expect(computeTranscriptDelta(prevSync, slidTr, buildTranscriptSyncState(slidTr))).toBeNull();
  });
});

describe('ControlServer SSE transcript_delta, gzip SSE, and /api/metrics', () => {
  const openServers: ControlServer[] = [];
  const openStreams: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const st of openStreams) st.close();
    openStreams.length = 0;
    for (const s of openServers) s.close();
    openServers.length = 0;
  });

  it('delivers transcript_delta to delta=1 clients, full transcript to legacy clients, and tracks /api/metrics', async () => {
    const { server } = makeFixtureServer();
    openServers.push(server);
    const port = await server.start();

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    // Watch session for both a modern delta client and a legacy client
    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'phone-delta', sessionId: 'codex:s1', limit: 20 }),
    });
    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'phone-legacy', sessionId: 'codex:s1', limit: 20 }),
    });

    const deltaSse = await openSseCollector({
      port,
      token: server.token,
      path: '/api/events?clientId=phone-delta&delta=1',
      gzip: true,
    });
    openStreams.push(deltaSse);
    expect(deltaSse.headers['content-encoding']).toBe('gzip');

    const legacySse = await openSseCollector({
      port,
      token: server.token,
      path: '/api/events?clientId=phone-legacy',
      gzip: false,
    });
    openStreams.push(legacySse);
    expect(legacySse.headers['content-encoding']).toBeUndefined();

    await Promise.all([deltaSse.waitForCount(1), legacySse.waitForCount(1)]);

    // Push 1: baseline full transcript (5 messages with substantial body so delta is much smaller)
    const baseMsgs = [
      makeMsg('m1', 'history-1 '.repeat(120)),
      makeMsg('m2', 'history-2 '.repeat(120)),
      makeMsg('m3', 'history-3 '.repeat(120)),
      makeMsg('m4', 'history-4 '.repeat(120)),
      makeMsg('m5', 'streaming step 1'),
    ];
    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: baseMsgs,
      totalCount: 5,
      hasMore: false,
      sourceMtimeMs: 1000,
    });

    await Promise.all([deltaSse.waitForCount(2), legacySse.waitForCount(2)]);
    expect(deltaSse.events[1].event).toBe('transcript');
    expect(legacySse.events[1].event).toBe('transcript');

    // Push 2: tail message updates in place -> delta client gets transcript_delta, legacy gets full transcript
    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: [...baseMsgs.slice(0, 4), makeMsg('m5', 'streaming step 2 complete')],
      totalCount: 5,
      hasMore: false,
      sourceMtimeMs: 2000,
      liveActivity: { isWorking: false },
    });

    await Promise.all([deltaSse.waitForCount(3), legacySse.waitForCount(3)]);
    expect(deltaSse.events[2].event).toBe('transcript_delta');
    const deltaPayload = deltaSse.events[2].data as {
      sessionId: string;
      keepCount: number;
      baseTailId: string;
      appendMessages: UnifiedMessage[];
    };
    expect(deltaPayload.sessionId).toBe('codex:s1');
    expect(deltaPayload.keepCount).toBe(4);
    expect(deltaPayload.baseTailId).toBe('m4');
    expect(deltaPayload.appendMessages).toHaveLength(1);
    expect(deltaPayload.appendMessages[0].id).toBe('m5');

    // Legacy client STILL receives full transcript
    expect(legacySse.events[2].event).toBe('transcript');

    // Reconnect with Last-Event-ID before Push 2 -> replay MUST send full `transcript`, then next live update sends delta!
    const baselineSeq = deltaSse.events[1].id!;
    const reconnected = await openSseCollector({
      port,
      token: server.token,
      path: '/api/events?clientId=phone-delta&delta=1',
      gzip: true,
      lastEventId: baselineSeq,
    });
    openStreams.push(reconnected);
    await reconnected.waitForCount(2);
    expect(reconnected.events[0].event).toBe('connected');
    expect(reconnected.events[1].event).toBe('transcript');

    // Push 3 after reconnect: seeded from replay, so reconnected delta client gets transcript_delta immediately!
    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: [...baseMsgs.slice(0, 4), makeMsg('m5', 'streaming step 3')],
      totalCount: 5,
      hasMore: false,
      sourceMtimeMs: 3000,
    });
    await reconnected.waitForCount(3);
    expect(reconnected.events[2].event).toBe('transcript_delta');

    // Post iOS client sync metrics rollup
    const postRollup = await fetch(`http://127.0.0.1:${port}/api/metrics/client`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        clientId: 'phone-delta',
        appVersion: '0.1.12',
        transport: 'tailcat',
        restCount: 12,
        restP50Ms: 42.3,
        restP95Ms: 118.9,
        decodeP50Ms: 1.8,
        decodeP95Ms: 5.4,
        sseFrames: 18,
        sseChunks: 19,
        sseBytes: 14200,
        sseReconnects: 1,
        deltaApplied: 10,
        deltaFallback: 0,
      }),
    });
    expect(postRollup.status).toBe(200);

    // Trigger a conditional GET 304 on /api/bootstrap?lite=1 to verify 304 metrics
    const b1 = await fetch(`http://127.0.0.1:${port}/api/bootstrap?lite=1`, {
      headers: { Authorization: `Bearer ${server.token}` },
    });
    const etag = b1.headers.get('etag');
    expect(etag).toBeTruthy();
    const b2 = await fetch(`http://127.0.0.1:${port}/api/bootstrap?lite=1`, {
      headers: { Authorization: `Bearer ${server.token}`, 'If-None-Match': etag! },
    });
    expect(b2.status).toBe(304);

    // Query GET /api/metrics
    const metricsRes = await fetch(`http://127.0.0.1:${port}/api/metrics`, {
      headers: { Authorization: `Bearer ${server.token}` },
    });
    expect(metricsRes.status).toBe(200);
    const metrics = (await metricsRes.json()) as {
      routes: Record<string, { count: number; status304: number }>;
      sse: {
        activeClients: number;
        activeGzipClients: number;
        activeDeltaClients: number;
        transcriptDeltaSent: number;
        transcriptFullSent: number;
        transcriptDeltaBytesSaved: number;
        totalRawBytes: number;
        totalWireBytes: number;
      };
      catalog?: { cached: boolean; lastBuiltOnWorker: boolean };
      clients: Array<{ clientId: string; deltaApplied: number; transport?: string }>;
    };

    expect(metrics.routes['GET /api/bootstrap?lite=1'].count).toBe(2);
    expect(metrics.routes['GET /api/bootstrap?lite=1'].status304).toBe(1);
    expect(metrics.sse.activeClients).toBe(3);
    expect(metrics.sse.activeGzipClients).toBe(2);
    expect(metrics.sse.activeDeltaClients).toBe(2);
    expect(metrics.sse.transcriptDeltaSent).toBeGreaterThanOrEqual(2);
    expect(metrics.sse.transcriptDeltaBytesSaved).toBeGreaterThan(2000);
    expect(metrics.sse.totalWireBytes).toBeLessThan(metrics.sse.totalRawBytes);
    expect(metrics.catalog?.lastBuiltOnWorker).toBe(true);
    expect(metrics.clients).toHaveLength(1);
    expect(metrics.clients[0]).toMatchObject({
      clientId: 'phone-delta',
      deltaApplied: 10,
      transport: 'tailcat',
    });
  });

  it('resets delta baseline when /api/watch switches sessions so re-entering sends a fresh baseline', async () => {
    const { server } = makeFixtureServer();
    openServers.push(server);
    const port = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'p1', sessionId: 'codex:s1', limit: 20 }),
    });
    const sse = await openSseCollector({
      port,
      token: server.token,
      path: '/api/events?clientId=p1&delta=1',
    });
    openStreams.push(sse);
    await sse.waitForCount(1);

    const msgs = [
      makeMsg('m1', 'x'.repeat(300)),
      makeMsg('m2', 'x'.repeat(300)),
      makeMsg('m3', 'x'.repeat(300)),
      makeMsg('m4', 'v1'),
    ];
    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: msgs,
      totalCount: 4,
      hasMore: false,
      sourceMtimeMs: 100,
    });
    await sse.waitForCount(2);
    expect(sse.events[1].event).toBe('transcript');

    // Switch away to null, then back to codex:s1
    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'p1', sessionId: null }),
    });
    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'p1', sessionId: 'codex:s1', limit: 20 }),
    });

    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: [...msgs.slice(0, 3), makeMsg('m4', 'v2')],
      totalCount: 4,
      hasMore: false,
      sourceMtimeMs: 200,
    });
    await sse.waitForCount(3);
    // Must be a full baseline `transcript`, NOT a delta!
    expect(sse.events[2].event).toBe('transcript');
  });

  it('pipelines watch + active transcript (and incremental delta) into 1-RTT /api/bootstrap and supports HTTP /api/transcript deltas + ETag cache', async () => {
    const { server, registry, watchSession } = makeFixtureServer();
    openServers.push(server);
    const port = await server.start();
    const authHeaders = { Authorization: `Bearer ${server.token}` };

    const baseMsgs = [
      makeMsg('m1', 'a'.repeat(500)),
      makeMsg('m2', 'b'.repeat(500)),
      makeMsg('m3', 'c'.repeat(500)),
      makeMsg('m4', 'd'.repeat(500)),
    ];
    let currentTr = {
      sessionId: 'codex:s1',
      messages: baseMsgs,
      totalCount: 4,
      hasMore: false,
      sourceMtimeMs: 1000,
    };
    (registry.getTranscript as ReturnType<typeof vi.fn>).mockImplementation(async () => currentTr);

    // 1. Cold 1-RTT bootstrap with watchSessionId registers watch and returns watchedTranscript inline
    const boot1 = await fetch(
      `http://127.0.0.1:${port}/api/bootstrap?lite=1&watchSessionId=codex%3As1&clientId=ios-1&transcriptLimit=40&delta=1`,
      { headers: authHeaders }
    );
    expect(boot1.status).toBe(200);
    const body1 = (await boot1.json()) as {
      watchedTranscript?: { sessionId: string; messages: UnifiedMessage[] };
      watchedTranscriptDelta?: unknown;
    };
    expect(watchSession).toHaveBeenCalledWith('mobile:ios-1', 'codex:s1', 40);
    expect(body1.watchedTranscript?.sessionId).toBe('codex:s1');
    expect(body1.watchedTranscript?.messages).toHaveLength(4);
    expect(body1.watchedTranscriptDelta).toBeUndefined();

    // 2. Append 1 new message -> warm 1-RTT bootstrap with sinceTailId=m4 returns watchedTranscriptDelta
    currentTr = {
      sessionId: 'codex:s1',
      messages: [...baseMsgs, makeMsg('m5', 'fresh reply')],
      totalCount: 5,
      hasMore: false,
      sourceMtimeMs: 2000,
    };
    const boot2 = await fetch(
      `http://127.0.0.1:${port}/api/bootstrap?lite=1&watchSessionId=codex%3As1&clientId=ios-1&transcriptLimit=40&delta=1&sinceTailId=m4`,
      { headers: authHeaders }
    );
    expect(boot2.status).toBe(200);
    const body2 = (await boot2.json()) as {
      watchedTranscript?: unknown;
      watchedTranscriptDelta?: {
        sessionId: string;
        keepCount: number;
        baseTailId: string;
        appendMessages: UnifiedMessage[];
      };
    };
    expect(body2.watchedTranscript).toBeUndefined();
    expect(body2.watchedTranscriptDelta?.keepCount).toBe(4);
    expect(body2.watchedTranscriptDelta?.baseTailId).toBe('m4');
    expect(body2.watchedTranscriptDelta?.appendMessages.map((m) => m.id)).toEqual(['m5']);

    // 3. HTTP GET /api/transcript?delta=1 after another append returns { kind: 'delta', delta }
    currentTr = {
      sessionId: 'codex:s1',
      messages: [...currentTr.messages, makeMsg('m6', 'second fresh reply')],
      totalCount: 6,
      hasMore: false,
      sourceMtimeMs: 3000,
    };
    const trDeltaRes = await fetch(
      `http://127.0.0.1:${port}/api/transcript?sessionId=codex%3As1&limit=40&compact=1&delta=1&clientId=ios-1&sinceTailId=m5`,
      { headers: authHeaders }
    );
    expect(trDeltaRes.status).toBe(200);
    const trDelta = (await trDeltaRes.json()) as {
      kind: string;
      delta?: { baseTailId: string; appendMessages: UnifiedMessage[] };
    };
    expect(trDelta.kind).toBe('delta');
    expect(trDelta.delta?.baseTailId).toBe('m5');
    expect(trDelta.delta?.appendMessages.map((m) => m.id)).toEqual(['m6']);

    // 4. Mismatched sinceTailId falls back safely to { kind: 'full', transcript }
    const trMismatchRes = await fetch(
      `http://127.0.0.1:${port}/api/transcript?sessionId=codex%3As1&limit=40&compact=1&delta=1&clientId=ios-1&sinceTailId=unknown-id`,
      { headers: authHeaders }
    );
    const trMismatch = (await trMismatchRes.json()) as {
      kind: string;
      transcript?: { messages: UnifiedMessage[] };
    };
    expect(trMismatch.kind).toBe('full');
    expect(trMismatch.transcript?.messages).toHaveLength(6);

    // 5. Non-delta GET /api/transcript hits pre-serialization wire cache & returns 304 on If-None-Match
    const trFull1 = await fetch(
      `http://127.0.0.1:${port}/api/transcript?sessionId=codex%3As1&limit=40&compact=1`,
      { headers: authHeaders }
    );
    expect(trFull1.status).toBe(200);
    const etag = trFull1.headers.get('etag');
    expect(etag).toBeTruthy();
    const trFull2 = await fetch(
      `http://127.0.0.1:${port}/api/transcript?sessionId=codex%3As1&limit=40&compact=1`,
      { headers: { ...authHeaders, 'If-None-Match': etag! } }
    );
    expect(trFull2.status).toBe(304);
  });

  it('coalesces a full transcript snapshot instead of a delta when a delta client is under TCP backpressure', async () => {
    const { server } = makeFixtureServer();
    openServers.push(server);
    const port = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    await fetch(`http://127.0.0.1:${port}/api/watch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'bp1', sessionId: 'codex:s1', limit: 20 }),
    });
    const sse = await openSseCollector({
      port,
      token: server.token,
      path: '/api/events?clientId=bp1&delta=1',
    });
    openStreams.push(sse);
    await sse.waitForCount(1);

    const msgs = [
      makeMsg('m1', 'p'.repeat(400)),
      makeMsg('m2', 'p'.repeat(400)),
      makeMsg('m3', 'p'.repeat(400)),
      makeMsg('m4', 'v1'),
    ];
    server.broadcastEvent('transcript', {
      sessionId: 'codex:s1',
      messages: msgs,
      totalCount: 4,
      hasMore: false,
      sourceMtimeMs: 100,
    });
    await sse.waitForCount(2);
    expect(sse.events[1].event).toBe('transcript');

    // Simulate TCP Send-Q backpressure exceeding SSE_BACKPRESSURE_BYTES (16 KB), then release
    let simulatedQueuedBytes = 64 * 1024;
    const origQueued = (server as unknown as { clientQueuedBytes: (r: unknown) => number }).clientQueuedBytes;
    (server as unknown as { clientQueuedBytes: (r: unknown) => number }).clientQueuedBytes = () =>
      simulatedQueuedBytes;

    try {
      server.broadcastEvent('transcript', {
        sessionId: 'codex:s1',
        messages: [...msgs.slice(0, 3), makeMsg('m4', 'v2-skipped')],
        totalCount: 4,
        hasMore: false,
        sourceMtimeMs: 200,
      });
      server.broadcastEvent('transcript', {
        sessionId: 'codex:s1',
        messages: [...msgs.slice(0, 3), makeMsg('m4', 'v3-final')],
        totalCount: 4,
        hasMore: false,
        sourceMtimeMs: 300,
      });

      // Drain releases and the coalesced pending entry flushes
      simulatedQueuedBytes = 0;
      await sse.waitForCount(3, 2000);
      expect(sse.events[2].event).toBe('transcript');
      const drained = sse.events[2].data as { messages: UnifiedMessage[] };
      expect((drained.messages[3].blocks[0] as { text: string }).text).toBe('v3-final');
    } finally {
      (server as unknown as { clientQueuedBytes: (r: unknown) => number }).clientQueuedBytes = origQueued;
    }
  });

  it('exposes POST /api/queue/manage for mobile Send Now and Delete queued message actions', async () => {
    const { server, manageQueuedMessage } = makeFixtureServer();
    openServers.push(server);
    const port = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    const badRes = await fetch(`http://127.0.0.1:${port}/api/queue/manage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sessionId: 'codex:s1', id: 'q1', action: 'bogus' }),
    });
    expect(badRes.status).toBe(400);

    const sendRes = await fetch(`http://127.0.0.1:${port}/api/queue/manage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sessionId: 'codex:s1', id: 'codex-q-1', action: 'send' }),
    });
    expect(sendRes.status).toBe(200);
    expect(await sendRes.json()).toMatchObject({ ok: true, runId: 'codex-q-1', dispatchedVia: 'steered-now' });
    expect(manageQueuedMessage).toHaveBeenCalledWith('codex:s1', 'codex-q-1', 'send');

    const delRes = await fetch(`http://127.0.0.1:${port}/api/queue/manage`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sessionId: 'codex:s1', id: 'sh-held-2', action: 'remove' }),
    });
    expect(delRes.status).toBe(200);
    expect(manageQueuedMessage).toHaveBeenCalledWith('codex:s1', 'sh-held-2', 'remove');
  });
});

describe('SyncMetricsCollector helpers', () => {
  it('normalizes routes cleanly and caps client rollups at 8', () => {
    expect(normalizeMetricRoute('GET', new URL('http://127.0.0.1/api/bootstrap?lite=1'))).toBe(
      'GET /api/bootstrap?lite=1'
    );
    expect(normalizeMetricRoute('GET', new URL('http://127.0.0.1/api/transcript?sessionId=a&compact=1'))).toBe(
      'GET /api/transcript?compact=1'
    );
    expect(normalizeMetricRoute('POST', new URL('http://127.0.0.1/api/harnesses/codex/update'))).toBe(
      'POST /api/harnesses/:harness/update'
    );

    const col = new SyncMetricsCollector();
    expect(col.recordClientRollup({})).toBeNull();
    for (let i = 0; i < 12; i++) {
      col.recordClientRollup({ clientId: `c-${i}`, restCount: i });
    }
    const snap = col.snapshot({ seq: 1, activeSseClients: 0, activeGzipSseClients: 0, activeDeltaSseClients: 0 });
    expect(snap.clients).toHaveLength(8);
    expect(snap.clients[0].clientId).toBe('c-4');
    expect(snap.clients[7].clientId).toBe('c-11');
  });
});

describe('HarnessCatalogService out-of-band prewarm & worker_threads offload', () => {
  const fakeCatalog = (updatedAt: number): HarnessCatalog => ({
    models: { antigravity: [], codex: [], claude: [], muse: [], pi: [], opencode: [], grok: [] },
    defaultReasoningEffort: {},
    projects: [],
    acpAgents: [],
    updatedAt,
  });

  it('deduplicates prewarm with getCatalog and performs stale-while-revalidate without blocking', async () => {
    let calls = 0;
    let resolveFirst!: (c: HarnessCatalog) => void;
    let resolveSecond!: (c: HarnessCatalog) => void;

    const svc = new HarnessCatalogService(() => {
      calls += 1;
      if (calls === 1) return new Promise((r) => { resolveFirst = r; });
      return new Promise((r) => { resolveSecond = r; });
    });

    // prewarm starts out-of-band; concurrent getCatalog joins the exact same in-flight job
    svc.prewarm([]);
    const p = svc.getCatalog([]);
    expect(calls).toBe(1);

    // Resolve with an already-stale timestamp (10 minutes ago)
    const staleTs = Date.now() - 10 * 60_000;
    resolveFirst(fakeCatalog(staleTs));
    const first = await p;
    expect(first.updatedAt).toBe(staleTs);

    // Stale-while-revalidate: returns cached immediately AND kicks off refresh #2 in background
    const immediate = await svc.getCatalog([]);
    expect(immediate.updatedAt).toBe(staleTs);
    expect(calls).toBe(2);

    const freshTs = Date.now();
    resolveSecond(fakeCatalog(freshTs));
    await new Promise((r) => setTimeout(r, 10));
    const updated = await svc.getCatalog([]);
    expect(updated.updatedAt).toBe(freshTs);
    expect(calls).toBe(2);
  });

  it('runs buildCatalog on a real worker_threads worker when compiled dist worker exists', async () => {
    const compiledWorker = path.resolve(__dirname, '../dist/main/main/workers/offloadWorker.js');
    const pool = new OffloadPool(1, compiledWorker);
    try {
      if (fs.existsSync(compiledWorker)) {
        expect(pool.usesWorkers).toBe(true);
      }
      const result = await pool.run('buildCatalog', []);
      expect(result).toHaveProperty('models');
      expect(result).toHaveProperty('projects');
      expect(typeof result.updatedAt).toBe('number');
    } finally {
      pool.close();
    }
  }, 20_000);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HarnessCatalog,
  HarnessDetection,
  SuperHarnessState,
  UnifiedSession,
  UsageSnapshot,
} from '../src/shared/types';
import { ControlServer, compactTranscriptForMobile, slimStateForBootstrap } from '../src/main/services/controlServer';
import type { HarnessRegistry } from '../src/main/adapters/registry';
import type { ConfigStore } from '../src/main/store/configStore';
import type { HarnessDispatcher } from '../src/main/services/dispatcher';

function makeFixtureServer(activeWorkingSessionIds: string[] = []) {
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
    id: 'codex:t1',
    nativeId: 't1',
    harness: 'codex',
    harnessGroup: 'codex',
    title: 'Mobile API',
    preview: 'Wire up bootstrap endpoint',
    cwd: '/tmp/super-harness',
    projectName: 'super-harness',
    gitBranch: 'main',
    model: 'gpt-5.4',
    status: 'idle',
    isLive: true,
    isRemote: false,
    createdAt: 1000,
    updatedAt: 2000,
    pinned: true,
    pinnedToTop: true,
    folderId: null,
    tags: ['ios'],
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
    applyOrganize: vi.fn((actions: Array<Record<string, unknown>>) => {
      for (const a of actions) {
        if (a.action === 'create_folder' && typeof a.name === 'string') {
          state.folders.push({ id: `folder-${state.folders.length + 1}`, name: a.name });
        } else if (a.action === 'assign_folder' && typeof a.sessionId === 'string') {
          state.overrides[a.sessionId] = {
            ...state.overrides[a.sessionId],
            folderId: typeof a.folderId === 'string' ? a.folderId : undefined,
          };
        }
      }
      return state;
    }),
    updateSettings: vi.fn(() => state),
  } as unknown as ConfigStore;

  const registry = {
    discover: vi.fn(async () => ({
      harnesses: [sampleHarness],
      sessions: [sampleSession],
    })),
    getTranscript: vi.fn(async (sessionId: string) => ({
      sessionId,
      messages: [],
      totalCount: 0,
      hasMore: false,
      sourceMtimeMs: 1234,
    })),
  } as unknown as HarnessRegistry;

  const dispatcher = {
    sendToSession: vi.fn(async () => ({ ok: true, dispatchedVia: 'codex' })),
    abort: vi.fn(() => true),
    startNewSession: vi.fn(async () => ({ ok: true, sessionId: 'codex:new' })),
    archiveSession: vi.fn(async () => ({ ok: true, method: 'native' })),
    controlHarness: vi.fn(async () => ({ ok: true })),
  } as unknown as HarnessDispatcher;

  const usage = {
    codex: {
      harness: 'codex',
      updatedAt: 2000,
      barPercent: 42,
      windows: [],
      spend5hUsd: 0,
      spend24hUsd: 1,
      spend7dUsd: 5,
      spend14dUsd: 9,
      tokens7d: 1000,
      dailySpend7d: [],
      spendIsEstimated: false,
    },
  } as unknown as UsageSnapshot;

  const catalog: HarnessCatalog = {
    models: { codex: [], claude: [], antigravity: [] },
    projects: [{ name: 'super-harness', path: '/tmp/super-harness', harnesses: ['codex'] }],
    updatedAt: 2000,
  };

  const watchSession = vi.fn(async () => {});
  const server = new ControlServer(
    store,
    registry,
    dispatcher,
    async () => {},
    {
      getUsage: vi.fn(async () => usage),
      getCatalog: vi.fn(async () => catalog),
      sendMessage: vi.fn(async () => ({ ok: true, dispatchedVia: 'hook' })),
      abortRun: vi.fn(async () => ({ ok: true })),
      saveAttachment: vi.fn(async (dataUrl, filename) => ({
        id: 'att-1',
        name: filename ?? 'img.png',
        path: '/tmp/img.png',
        mimeType: 'image/png',
        previewDataUrl: dataUrl,
      })),
      watchSession,
      getActiveWorkingSessionIds: () => activeWorkingSessionIds,
    }
  );

  return { server, sampleSession, dispatcher, watchSession };
}

describe('ControlServer mobile API gateway', () => {
  let activeServer: ControlServer | null = null;

  afterEach(() => {
    activeServer?.close();
    activeServer = null;
  });

  it('supplies the live working-state overlay to the host inventory without needing an HTTP listener', async () => {
    const { server, sampleSession } = makeFixtureServer(['codex:t1']);
    const inventory = await server.readSessionInventory();
    expect(inventory.sessions).toEqual([{ ...sampleSession, status: 'running' }]);
    expect(inventory.activeWorkingSessionIds).toEqual(['codex:t1']);
    expect(sampleSession.status).toBe('idle');
  });

  it('serves authenticated bootstrap, sessions, usage, catalog, abort, archive, and attachments on mobile listener', async () => {
    const { server, sampleSession, dispatcher } = makeFixtureServer();
    activeServer = server;
    await server.start();
    const mobilePort = await server.syncMobileListener({
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
      token: 'test-mobile-token',
    });
    expect(mobilePort).toBeGreaterThan(0);

    const base = `http://127.0.0.1:${mobilePort}`;
    const headers = { Authorization: 'Bearer test-mobile-token' };

    // Rejects missing/wrong token
    const unauth = await fetch(`${base}/api/bootstrap`);
    expect(unauth.status).toBe(401);

    // Bootstrap returns full sessions + usage + catalog
    const bootRes = await fetch(`${base}/api/bootstrap`, { headers });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as {
      sessions: UnifiedSession[];
      usage: UsageSnapshot;
      catalog: HarnessCatalog;
    };
    expect(boot.sessions).toHaveLength(1);
    expect(boot.sessions[0].preview).toBe(sampleSession.preview);
    expect(boot.sessions[0].pinnedToTop).toBe(true);
    expect(boot.usage.codex.barPercent).toBe(42);
    expect(boot.catalog.projects[0].name).toBe('super-harness');

    // Usage, catalog, and folders direct endpoints
    expect((await fetch(`${base}/api/usage?force=true`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/api/catalog`, { headers })).status).toBe(200);
    const foldersRes = await fetch(`${base}/api/folders`, { headers });
    expect(foldersRes.status).toBe(200);
    const foldersJson = (await foldersRes.json()) as {
      folders: Array<{ id: string; name: string }>;
      sidebarGroupBy: string;
      sessionFolderCounts: Record<string, number>;
    };
    expect(Array.isArray(foldersJson.folders)).toBe(true);
    expect(typeof foldersJson.sidebarGroupBy).toBe('string');

    // Create a folder & assign sample session via /api/organize, then verify /api/folders counts
    const createFolderRes = await fetch(`${base}/api/organize`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_folder', name: 'Superharness' }),
    });
    expect(createFolderRes.status).toBe(200);
    const createdState = (await createFolderRes.json()) as {
      folders: Array<{ id: string; name: string }>;
    };
    const shFolder = createdState.folders.find((f) => f.name === 'Superharness');
    expect(shFolder).toBeTruthy();

    const assignRes = await fetch(`${base}/api/organize`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'assign_folder',
        sessionId: 'codex:t1',
        folderId: shFolder!.id,
      }),
    });
    expect(assignRes.status).toBe(200);

    const foldersAfterRes = await fetch(`${base}/api/folders`, { headers });
    expect(foldersAfterRes.status).toBe(200);
    const foldersAfter = (await foldersAfterRes.json()) as {
      folders: Array<{ id: string; name: string }>;
      sessionFolderCounts: Record<string, number>;
    };
    expect(foldersAfter.sessionFolderCounts[shFolder!.id]).toBe(1);

    // Abort, archive, and attachment upload
    const abortRes = await fetch(`${base}/api/abort`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'codex:t1' }),
    });
    expect(await abortRes.json()).toEqual({ ok: true });

    const archiveRes = await fetch(`${base}/api/archive`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'codex:t1', killTmux: false }),
    });
    expect(await archiveRes.json()).toEqual({ ok: true, method: 'native' });
    expect(dispatcher.archiveSession).toHaveBeenCalledWith('codex:t1', { killTmux: false });

    const attRes = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl: 'data:image/png;base64,AAAA', filename: 'snap.png' }),
    });
    const att = (await attRes.json()) as { id: string; name: string; previewDataUrl?: string };
    expect(att.id).toBe('att-1');
    expect(att.name).toBe('snap.png');
    expect(att.previewDataUrl).toBeUndefined();

    // Health + watch + SSE Last-Event-ID replay
    const health = (await (await fetch(`${base}/api/health`, { headers })).json()) as {
      ok: boolean;
      protocolVersion: number;
      seq: number;
    };
    expect(health.ok).toBe(true);
    expect(health.protocolVersion).toBe(2);

    const watchRes = await fetch(`${base}/api/watch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'iphone-1', sessionId: 'codex:t1', limit: 60 }),
    });
    expect(await watchRes.json()).toEqual({
      ok: true,
      paneId: 'mobile:iphone-1',
      sessionId: 'codex:t1',
    });

    server.broadcastEvent('stream', { sessionId: 'codex:t1', runId: 'r1', kind: 'delta', text: 'hi' });
    server.broadcastEvent('stream', { sessionId: 'codex:t1', runId: 'r1', kind: 'done' });

    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events?clientId=iphone-1`, {
      headers: { ...headers, 'Last-Event-ID': '1' },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(chunk).toContain('event: connected');
    expect(chunk).toContain('id: 2');
    expect(chunk).toContain('"kind":"done"');
  });

  it('never floods unwatched SSE clients with transcripts and tail-caps watched transcript pushes to 20 messages', async () => {
    const { server } = makeFixtureServer();
    activeServer = server;
    await server.start();
    const mobilePort = await server.syncMobileListener({
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
      token: 'test-mobile-token',
    });
    const base = `http://127.0.0.1:${mobilePort}`;
    const headers = { Authorization: 'Bearer test-mobile-token' };

    // Connect an unwatched client (e.g. sitting on the session list)
    const acUnwatched = new AbortController();
    const unwatchedRes = await fetch(`${base}/api/events?clientId=list-only`, {
      headers,
      signal: acUnwatched.signal,
    });
    const unwatchedReader = unwatchedRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await unwatchedReader.read()).value);
    expect(firstChunk).toContain('event: connected');

    // Broadcast a huge 50-message transcript while nobody is watching it
    const manyMessages = Array.from({ length: 50 }, (_, i) => ({
      id: `m-${i}`,
      role: 'assistant' as const,
      timestamp: 1000 + i,
      blocks: [{ type: 'text' as const, text: `msg ${i}` }],
    }));
    server.broadcastEvent('transcript', {
      sessionId: 'codex:t1',
      messages: manyMessages,
      totalCount: 50,
      hasMore: false,
      sourceMtimeMs: 1234,
    });

    // Now have a second client watch codex:t1 and verify tail-cap to 20 messages
    await fetch(`${base}/api/watch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'watcher-1', sessionId: 'codex:t1', limit: 20 }),
    });
    const acWatched = new AbortController();
    const watchedRes = await fetch(`${base}/api/events?clientId=watcher-1`, {
      headers,
      signal: acWatched.signal,
    });
    const watchedReader = watchedRes.body!.getReader();
    await watchedReader.read(); // connected

    server.broadcastEvent('transcript', {
      sessionId: 'codex:t1',
      messages: manyMessages,
      totalCount: 50,
      hasMore: false,
      sourceMtimeMs: 1235,
    });
    // Also send a non-scoped event so unwatchedReader resolves cleanly
    server.broadcastEvent('activity', { activeWorkingSessionIds: ['codex:t1'] });

    const watchedFrame = new TextDecoder().decode((await watchedReader.read()).value);
    const unwatchedFrame = new TextDecoder().decode((await unwatchedReader.read()).value);
    acWatched.abort();
    acUnwatched.abort();

    expect(watchedFrame).toContain('event: transcript');
    expect(watchedFrame).toContain('"hasMore":true');
    expect(watchedFrame).toContain('"m-49"');
    expect(watchedFrame).not.toContain('"m-0"');
    expect(unwatchedFrame).toContain('event: activity');
    expect(unwatchedFrame).not.toContain('event: transcript');
  });

  it('slims state on /api/bootstrap, /api/organize, and SSE state events, and supports /api/bootstrap?lite=1', async () => {
    const slimmed = slimStateForBootstrap({
      settings: {
        pollIntervalMs: 5000,
        mobileApi: { enabled: true, bindHost: '127.0.0.1', port: 47890, token: 'secret' },
      } as SuperHarnessState['settings'],
      folders: [{ id: 'f1', name: 'Work' }],
      overrides: { 'codex:t1': { pinned: true } },
      readMarks: { 'codex:t1': 12345 },
      masterMessages: [{ id: 'm1', role: 'assistant', timestamp: 1, blocks: [{ type: 'text', text: 'huge' }] }],
    } as unknown as SuperHarnessState);
    expect(slimmed.folders).toEqual([{ id: 'f1', name: 'Work' }]);
    expect(slimmed.overrides).toEqual({});
    expect(slimmed.masterMessages).toEqual([]);
    expect('readMarks' in slimmed).toBe(false);

    const { server } = makeFixtureServer();
    activeServer = server;
    await server.start();
    const mobilePort = await server.syncMobileListener({
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
      token: 'test-mobile-token',
    });
    const base = `http://127.0.0.1:${mobilePort}`;
    const headers = { Authorization: 'Bearer test-mobile-token' };

    // Lite bootstrap omits catalog & usage while keeping harnesses, sessions, and slim state
    const liteRes = await fetch(`${base}/api/bootstrap?lite=1`, { headers });
    expect(liteRes.status).toBe(200);
    const lite = (await liteRes.json()) as Record<string, unknown>;
    expect(Array.isArray(lite.sessions)).toBe(true);
    expect(Array.isArray(lite.harnesses)).toBe(true);
    expect(lite.usage).toBeUndefined();
    expect(lite.catalog).toBeUndefined();
    expect((lite.state as Record<string, unknown>).masterMessages).toEqual([]);
    expect((lite.state as Record<string, unknown>).overrides).toEqual({});

    // SSE state broadcast also strips bulky masterMessages/overrides/readMarks
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events?clientId=slim-test`, { headers, signal: ac.signal });
    const reader = sseRes.body!.getReader();
    await reader.read(); // connected
    server.broadcastEvent('state', {
      settings: { pollIntervalMs: 5000 },
      folders: [{ id: 'f2', name: 'Pinned' }],
      overrides: { 'codex:t1': { title: 'Custom' } },
      readMarks: { 'codex:t1': 99999 },
      masterMessages: [{ id: 'big-master-msg', text: 'SHOULD_NOT_BE_SENT' }],
    });
    const stateFrame = new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(stateFrame).toContain('event: state');
    expect(stateFrame).toContain('Pinned');
    expect(stateFrame).not.toContain('SHOULD_NOT_BE_SENT');
    expect(stateFrame).not.toContain('readMarks');
  });

  it('compacts older thinking/diffs while keeping recent messages intact and deduplicates SSE transcript replays', async () => {
    const longThinking = 'T'.repeat(2000);
    const longDiff = 'D'.repeat(3000);
    const compacted = compactTranscriptForMobile({
      sessionId: 'codex:t1',
      messages: [
        { id: 'old-0', role: 'assistant', timestamp: 1, blocks: [{ type: 'thinking', text: longThinking }, { type: 'file_change', path: 'a.ts', diff: longDiff }] },
        { id: 'recent-1', role: 'assistant', timestamp: 2, blocks: [{ type: 'text', text: 'prose' }] },
        { id: 'recent-2', role: 'assistant', timestamp: 3, blocks: [{ type: 'thinking', text: longThinking }] },
        { id: 'recent-3', role: 'assistant', timestamp: 4, blocks: [{ type: 'file_change', path: 'b.ts', diff: longDiff }] },
      ],
    });
    const oldBlocks = compacted.messages[0].blocks as Array<{ text?: string; diff?: string }>;
    const recentThinking = compacted.messages[2].blocks as Array<{ text?: string }>;
    const recentDiff = compacted.messages[3].blocks as Array<{ diff?: string }>;
    expect(oldBlocks[0].text!.length).toBeLessThan(700);
    expect(oldBlocks[1].diff!.length).toBeLessThan(1300);
    // Most recent 3 messages stay full-fidelity
    expect(recentThinking[0].text).toBe(longThinking);
    expect(recentDiff[0].diff).toBe(longDiff);

    const { server } = makeFixtureServer();
    activeServer = server;
    await server.start();
    const mobilePort = await server.syncMobileListener({
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
      token: 'test-mobile-token',
    });
    const base = `http://127.0.0.1:${mobilePort}`;
    const headers = { Authorization: 'Bearer test-mobile-token' };

    await fetch(`${base}/api/watch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'replay-client', sessionId: 'codex:t1', limit: 15 }),
    });

    // Broadcast 3 updates (plus 1 identical duplicate) while client is disconnected
    const makeTr = (tag: string) => ({
      sessionId: 'codex:t1',
      messages: [{ id: tag, role: 'assistant', timestamp: 1, blocks: [{ type: 'text', text: tag }] }],
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 1,
    });
    server.broadcastEvent('transcript', makeTr('SNAP_1'));
    server.broadcastEvent('transcript', makeTr('SNAP_1')); // identical duplicate -> skipped
    server.broadcastEvent('transcript', makeTr('SNAP_2'));
    server.broadcastEvent('transcript', makeTr('SNAP_3'));

    // Reconnect with Last-Event-ID=1: should ONLY replay the latest snapshot (SNAP_3), not SNAP_1/SNAP_2
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events?clientId=replay-client`, {
      headers: { ...headers, 'Last-Event-ID': '1' },
      signal: ac.signal,
    });
    const reader = sseRes.body!.getReader();
    const burst = new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(burst).toContain('SNAP_3');
    expect(burst).not.toContain('SNAP_1');
    expect(burst).not.toContain('SNAP_2');
  });

  it('serves /api/media with ETag + no-cache, answers 304 when unchanged, and returns fresh bytes when overwritten in place', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-media-etag-'));
    const imgPath = path.join(tmpDir, 'chart.png');
    const pngV1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    const pngV2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR42mP8z8AARAwMBgAJ/wH9/9mF0wAAAABJRU5ErkJggg==',
      'base64'
    );
    const past1 = new Date(Date.now() - 10_000);
    fs.writeFileSync(imgPath, pngV1);
    fs.utimesSync(imgPath, past1, past1);

    try {
      const { server } = makeFixtureServer();
      activeServer = server;
      await server.start();
      const mobilePort = await server.syncMobileListener({
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        token: 'test-media-token',
      });
      const base = `http://127.0.0.1:${mobilePort}`;
      const auth = { Authorization: 'Bearer test-media-token' };
      const mediaUrl = `${base}/api/media?path=${encodeURIComponent(imgPath)}&raw=1`;

      // 1. First fetch returns 200 OK with ETag and Cache-Control: no-cache
      const r1 = await fetch(mediaUrl, { headers: auth });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('cache-control')).toBe('no-cache');
      const etag1 = r1.headers.get('etag');
      expect(etag1).toBeTruthy();
      expect(Buffer.from(await r1.arrayBuffer()).equals(pngV1)).toBe(true);

      // 2. Conditional revalidation with matching ETag returns 304 Not Modified
      const r2 = await fetch(mediaUrl, { headers: { ...auth, 'If-None-Match': etag1! } });
      expect(r2.status).toBe(304);
      expect(r2.headers.get('etag')).toBe(etag1);

      // 3. Overwrite the exact same filename in place -> old ETag returns 200 with new bytes & ETag
      const past2 = new Date(Date.now() - 5_000);
      fs.writeFileSync(imgPath, pngV2);
      fs.utimesSync(imgPath, past2, past2);
      const r3 = await fetch(mediaUrl, { headers: { ...auth, 'If-None-Match': etag1! } });
      expect(r3.status).toBe(200);
      const etag2 = r3.headers.get('etag');
      expect(etag2).toBeTruthy();
      expect(etag2).not.toBe(etag1);
      expect(Buffer.from(await r3.arrayBuffer()).equals(pngV2)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rasterizes /api/media SVGs to WebP by default (even without w=) while raw=1 returns raw SVG XML', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-media-svg-'));
    const svgPath = path.join(tmpDir, 'chart.svg');
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><rect width="200" height="100" fill="#0f172a"/></svg>';
    fs.writeFileSync(svgPath, svgText);
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(svgPath, past, past);

    try {
      const { server } = makeFixtureServer();
      activeServer = server;
      await server.start();
      const mobilePort = await server.syncMobileListener({
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        token: 'test-svg-token',
      });
      const base = `http://127.0.0.1:${mobilePort}`;
      const auth = { Authorization: 'Bearer test-svg-token' };

      const rawRes = await fetch(`${base}/api/media?path=${encodeURIComponent(svgPath)}&raw=1`, { headers: auth });
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('content-type')).toBe('image/svg+xml');
      expect(await rawRes.text()).toBe(svgText);

      const rasterRes = await fetch(`${base}/api/media?path=${encodeURIComponent(svgPath)}`, { headers: auth });
      expect(rasterRes.status).toBe(200);
      expect(rasterRes.headers.get('content-type')).toBe('image/webp');
      const webp = Buffer.from(await rasterRes.arrayBuffer());
      expect(webp.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(webp.subarray(8, 12).toString('ascii')).toBe('WEBP');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

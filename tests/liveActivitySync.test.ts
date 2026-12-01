import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedSession } from '../src/shared/types';
import {
  buildLiveActivitySnapshot,
  LiveActivitySyncService,
  type OpenQuestionInfo,
} from '../src/main/services/liveActivitySync';
import {
  deriveRelayCredentials,
  signRelayRequest,
  type LiveActivityPushPayload,
} from '../src/main/services/pushNotifier';
import worker from '../push-relay/src/index.js';

function makeSession(overrides: Partial<UnifiedSession> & { id: string }): UnifiedSession {
  return {
    id: overrides.id,
    nativeId: overrides.nativeId ?? overrides.id,
    harness: overrides.harness ?? 'claude-tmux',
    harnessGroup: overrides.harnessGroup ?? 'claude',
    title: overrides.title ?? 'Session',
    preview: overrides.preview ?? '',
    cwd: overrides.cwd ?? '/tmp/project',
    projectName: overrides.projectName ?? 'project',
    status: overrides.status ?? 'idle',
    isLive: overrides.isLive ?? true,
    isRemote: overrides.isRemote ?? false,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_010_000,
    pinned: overrides.pinned ?? false,
    folderId: overrides.folderId ?? null,
    tags: overrides.tags ?? [],
    hidden: overrides.hidden ?? false,
    dispatchMode: overrides.dispatchMode ?? 'claude-tmux',
    ...overrides,
  };
}

describe('buildLiveActivitySnapshot', () => {
  it('folds running subagents into their parent so headline working count stays accurate', () => {
    const parent = makeSession({
      id: 'antigravity:parent-1',
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title: 'Refactor networking',
      status: 'running',
      updatedAt: 1_700_000_020_000,
    });
    const childA = makeSession({
      id: 'antigravity:child-a',
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title: 'Research subagent A',
      status: 'running',
      isSubagent: true,
      parentSessionId: parent.id,
      updatedAt: 1_700_000_025_000,
    });
    const childB = makeSession({
      id: 'antigravity:child-b',
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title: 'Research subagent B',
      status: 'running',
      isSubagent: true,
      parentSessionId: parent.id,
      updatedAt: 1_700_000_026_000,
    });

    const snap = buildLiveActivitySnapshot({
      sessions: [parent, childA, childB],
      workingSessionIds: [parent.id, childA.id, childB.id],
      openQuestionsBySession: new Map(),
      nowMs: 1_700_000_030_000,
    });

    expect(snap.isActive).toBe(true);
    expect(snap.contentState.phase).toBe('working');
    expect(snap.contentState.workingCount).toBe(1);
    expect(snap.contentState.attentionCount).toBe(0);
    expect(snap.contentState.items).toHaveLength(1);
    expect(snap.contentState.items[0].id).toBe(parent.id);
    expect(snap.contentState.deepLinkSessionId).toBe(parent.id);
  });

  it('prioritizes attention sessions over working sessions without double-counting', () => {
    const workingA = makeSession({
      id: 'codex:w1',
      harness: 'codex',
      harnessGroup: 'codex',
      title: 'Run unit tests',
      status: 'running',
      updatedAt: 1_700_000_040_000,
    });
    const workingB = makeSession({
      id: 'claude:w2',
      harness: 'claude-tmux',
      harnessGroup: 'claude',
      title: 'Update docs',
      status: 'running',
      updatedAt: 1_700_000_030_000,
    });
    const asking = makeSession({
      id: 'antigravity:q1',
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title: 'Live Activity Design',
      status: 'running', // still marked running while question block is open
      updatedAt: 1_700_000_035_000,
    });

    const openQuestions = new Map<string, OpenQuestionInfo>([
      [asking.id, { detail: 'Should Live Activities respect Quiet phone?', sinceMs: 1_700_000_035_000 }],
    ]);

    const snap = buildLiveActivitySnapshot({
      sessions: [workingA, workingB, asking],
      workingSessionIds: [workingA.id, workingB.id, asking.id],
      openQuestionsBySession: openQuestions,
      nowMs: 1_700_000_050_000,
    });

    expect(snap.isActive).toBe(true);
    expect(snap.contentState.phase).toBe('attention');
    expect(snap.contentState.attentionCount).toBe(1);
    expect(snap.contentState.workingCount).toBe(2);
    expect(snap.contentState.items).toHaveLength(2);
    expect(snap.contentState.items[0]).toMatchObject({
      id: asking.id,
      needsAttention: true,
      detail: 'Should Live Activities respect Quiet phone?',
    });
    expect(snap.contentState.items[1]).toMatchObject({
      id: workingA.id,
      needsAttention: false,
    });
    expect(snap.contentState.deepLinkSessionId).toBe(asking.id);
  });

  it('sets deepLinkSessionId to null when multiple agents work and none need attention', () => {
    const s1 = makeSession({ id: 'codex:1', status: 'running', updatedAt: 1_700_000_020_000 });
    const s2 = makeSession({ id: 'claude:2', status: 'running', updatedAt: 1_700_000_025_000 });
    const snap = buildLiveActivitySnapshot({
      sessions: [s1, s2],
      workingSessionIds: [s1.id, s2.id],
      openQuestionsBySession: new Map(),
      nowMs: 1_700_000_030_000,
    });
    expect(snap.contentState.workingCount).toBe(2);
    expect(snap.contentState.deepLinkSessionId).toBeNull();
  });
});

describe('LiveActivitySyncService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches start immediately, debounces steady updates, interrupts on attention, and ends with 20s linger', () => {
    vi.useFakeTimers();
    const sent: LiveActivityPushPayload[] = [];
    const svc = new LiveActivitySyncService({
      getMachineName: () => 'Workstation',
      send: async (p) => {
        sent.push(p);
      },
      debounceMs: 1500,
      doneLingerSeconds: 20,
    });

    const s1 = makeSession({ id: 'claude:1', title: 'Build widget', status: 'running' });
    const s2 = makeSession({ id: 'codex:2', title: 'Fix tests', status: 'running' });

    // 1. Fresh start dispatches immediately.
    svc.reconcile([s1], [s1.id], 1_700_000_000_000);
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toBe('sync');
    expect(sent[0].contentState.workingCount).toBe(1);

    // 2. Adding a second working agent is debounced for 1.5s.
    svc.reconcile([s1, s2], [s1.id, s2.id], 1_700_000_000_500);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(sent).toHaveLength(2);
    expect(sent[1].contentState.workingCount).toBe(2);

    // 3. Open question interrupts immediately with zero debounce delay.
    svc.noteOpenQuestion(s1.id, 'Allow deploy?', 1_700_000_003_000);
    svc.reconcile([s1, s2], [s1.id, s2.id], 1_700_000_003_000);
    expect(sent).toHaveLength(3);
    expect(sent[2].contentState.phase).toBe('attention');
    expect(sent[2].contentState.attentionCount).toBe(1);
    expect(sent[2].contentState.workingCount).toBe(1);

    // 4. All agents finish -> immediate end with done phase and 20s dismissalDate.
    svc.clearOpenQuestion(s1.id);
    const idle1 = { ...s1, status: 'idle' as const };
    const idle2 = { ...s2, status: 'idle' as const };
    svc.reconcile([idle1, idle2], [], 1_700_000_010_000);
    expect(sent).toHaveLength(4);
    expect(sent[3].event).toBe('end');
    expect(sent[3].contentState.phase).toBe('done');
    expect(sent[3].contentState.completedCount).toBe(2);
    expect(sent[3].dismissalDate).toBe(1_700_000_010 + 20);

    // 5. Subsequent idle reconciles emit nothing.
    svc.reconcile([idle1, idle2], [], 1_700_000_020_000);
    expect(sent).toHaveLength(4);

    svc.dispose();
  });
});

describe('push-relay Live Activity routing', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function createMockEnv() {
    const kv = new Map<string, string>();
    // Pre-seed a dummy cached JWT so apnsJwt skips PEM import during unit tests.
    kv.set('_jwt', JSON.stringify({ token: 'mock.jwt.token', iat: Math.floor(Date.now() / 1000) }));
    return {
      kv,
      env: {
        BUNDLE_ID: 'com.lxe.superharness',
        APNS_KEY: '',
        APNS_KEY_ID: 'KEYID',
        APNS_TEAM_ID: 'TEAMID',
        PAUSED: '',
        DEVICES: {
          async get(key: string, type?: string) {
            const val = kv.get(key);
            if (val === undefined) return null;
            return type === 'json' ? JSON.parse(val) : val;
          },
          async put(key: string, value: string) {
            kv.set(key, value);
          },
        },
      },
    };
  }

  function makeSignedRequest(method: string, urlPath: string, bodyObj: unknown, key: Buffer): Request {
    const bodyText = JSON.stringify(bodyObj);
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const sigHeaders = signRelayRequest(key, method, urlPath, bodyBuf);
    return new Request(`https://relay.example${urlPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...sigHeaders,
      },
      body: bodyText,
    });
  }

  it('handles start-token registration, push-to-start, quiet-desktop skip, live update, and end', async () => {
    const { env } = createMockEnv();
    const { rid, key } = deriveRelayCredentials('test-mobile-token-123');
    const keyB64 = key.toString('base64url');
    const apnsCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      apnsCalls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response('', { status: 200 });
    }) as typeof fetch;

    const startToken = crypto.randomBytes(32).toString('hex');
    const updateToken = crypto.randomBytes(32).toString('hex');

    // 1. Register push-to-start token.
    const r1 = await worker.fetch(
      makeSignedRequest('PUT', `/v1/devices/${rid}`, { key: keyB64, laStartToken: startToken, env: 'production' }, key),
      env
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ ok: true, laStartCount: 1, laUpdateCount: 0 });

    const contentState = {
      phase: 'working',
      workingCount: 1,
      attentionCount: 0,
      startedAtEpoch: 1_700_000_000,
      items: [],
      deepLinkSessionId: 'claude:1',
      completedCount: 0,
    };

    // 2. Desktop active (allowStart: false) with no running activity -> skipped_start, zero APNs calls.
    const r2 = await worker.fetch(
      makeSignedRequest(
        'POST',
        `/v1/live-activity/${rid}`,
        { event: 'sync', allowStart: false, machineName: 'Desk', contentState },
        key
      ),
      env
    );
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ ok: true, action: 'skipped_start', sent: 0 });
    expect(apnsCalls).toHaveLength(0);

    // 3. Away from desktop (allowStart: true) -> sends APNs event: "start" to startToken.
    const r3 = await worker.fetch(
      makeSignedRequest(
        'POST',
        `/v1/live-activity/${rid}`,
        {
          event: 'sync',
          allowStart: true,
          machineName: 'Desk',
          contentState,
          alert: { title: 'Superharness', body: '1 agent working' },
        },
        key
      ),
      env
    );
    expect(r3.status).toBe(200);
    expect(await r3.json()).toMatchObject({ ok: true, action: 'start', sent: 1 });
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0].url).toContain(`/3/device/${startToken}`);
    expect(apnsCalls[0].headers['apns-push-type']).toBe('liveactivity');
    expect(apnsCalls[0].headers['apns-topic']).toBe('com.lxe.superharness.push-type.liveactivity');
    expect(apnsCalls[0].body.aps.event).toBe('start');
    expect(apnsCalls[0].body.aps['attributes-type']).toBe('SuperHarnessActivityAttributes');
    expect(apnsCalls[0].body.aps.alert).toEqual({ title: 'Superharness', body: '1 agent working' });
    expect(apnsCalls[0].body.aps.alert.sound).toBeUndefined();

    // 4. Immediate second sync before phone uploads updateToken -> cooldown prevents duplicate start.
    const r4 = await worker.fetch(
      makeSignedRequest(
        'POST',
        `/v1/live-activity/${rid}`,
        { event: 'sync', allowStart: true, machineName: 'Desk', contentState },
        key
      ),
      env
    );
    expect(r4.status).toBe(200);
    expect(await r4.json()).toMatchObject({ ok: true, action: 'start_pending', sent: 0 });
    expect(apnsCalls).toHaveLength(1);

    // 5. Phone wakes and registers updateToken for act-1.
    const r5 = await worker.fetch(
      makeSignedRequest(
        'PUT',
        `/v1/devices/${rid}`,
        { laUpdateToken: updateToken, laActivityId: 'act-1', env: 'production' },
        key
      ),
      env
    );
    expect(r5.status).toBe(200);
    expect(await r5.json()).toMatchObject({ ok: true, laUpdateCount: 1 });

    // 6. Update succeeds even when allowStart is false (already-running Live Activity stays fresh).
    const r6 = await worker.fetch(
      makeSignedRequest(
        'POST',
        `/v1/live-activity/${rid}`,
        {
          event: 'sync',
          allowStart: false,
          machineName: 'Desk',
          contentState: { ...contentState, workingCount: 2 },
        },
        key
      ),
      env
    );
    expect(r6.status).toBe(200);
    expect(await r6.json()).toMatchObject({ ok: true, action: 'update', sent: 1 });
    expect(apnsCalls).toHaveLength(2);
    expect(apnsCalls[1].url).toContain(`/3/device/${updateToken}`);
    expect(apnsCalls[1].body.aps.event).toBe('update');
    expect(apnsCalls[1].body.aps['content-state'].workingCount).toBe(2);

    // 7. End sends event: "end" with dismissal-date and clears active update token.
    const r7 = await worker.fetch(
      makeSignedRequest(
        'POST',
        `/v1/live-activity/${rid}`,
        {
          event: 'end',
          machineName: 'Desk',
          contentState: { ...contentState, phase: 'done', workingCount: 0, completedCount: 2 },
          dismissalDate: 1_700_000_020,
        },
        key
      ),
      env
    );
    expect(r7.status).toBe(200);
    expect(await r7.json()).toMatchObject({ ok: true, action: 'end', sent: 1 });
    expect(apnsCalls).toHaveLength(3);
    expect(apnsCalls[2].body.aps.event).toBe('end');
    expect(apnsCalls[2].body.aps['dismissal-date']).toBe(1_700_000_020);
  });
});

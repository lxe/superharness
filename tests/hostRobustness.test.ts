import { describe, expect, it, vi } from 'vitest';
import type { SendMessageResult, UnifiedSession } from '../src/shared/types';
import {
  createDisabledDetection,
  formatPromptWithImagePaths,
  moveFileAttachmentsIntoPrompt,
  type HarnessDriver,
} from '../src/main/adapters/types';
import { HarnessRegistry } from '../src/main/adapters/registry';
import { HarnessDispatcher } from '../src/main/services/dispatcher';
import { LiveSyncService } from '../src/main/services/liveSync';
import type { ConfigStore } from '../src/main/store/configStore';

function session(id: string, status: UnifiedSession['status'] = 'idle'): UnifiedSession {
  const [group, nativeId] = id.split(':');
  return {
    id, nativeId, harness: group, harnessGroup: group, title: 't', preview: '', cwd: '/tmp',
    projectName: 'tmp', status, isLive: true, isRemote: false, createdAt: 1, updatedAt: 2,
    pinned: false, folderId: null, tags: [], hidden: false, dispatchMode: 'muse-msp',
  } as UnifiedSession;
}

const fakeStore = {
  getMasterNativeIds: () => new Set<string>(),
  markRead: () => false,
  getReadMark: () => 0,
  getState: () => ({
    version: 1, folders: [], overrides: {}, masterMessages: [],
    settings: {
      maxSessionsPerHarness: 50, showArchived: false, showHidden: false,
      enabledHarnesses: { codex: true },
      master: { harness: 'claude', cwd: '/tmp', model: '' },
      sidebarGroupBy: 'native', pollIntervalMs: 5000, defaultNewSessionCwd: '/tmp', apps: {},
    },
  }),
} as unknown as ConfigStore;

function mockDriver(overrides: Partial<HarnessDriver> = {}): HarnessDriver {
  return {
    id: 'codex',
    displayName: 'Mock',
    detect: vi.fn(async () => ({
      detection: { ...createDisabledDetection('codex', 'Mock'), installed: true },
      sessions: [session('codex:a')],
    })),
    getTranscriptFingerprint: vi.fn(async () => 'fp'),
    loadTranscript: vi.fn(async () => ({
      sessionId: 'codex:a', messages: [], totalCount: 0, hasMore: false, sourceMtimeMs: 1,
    })),
    getGlobalWatchDirs: () => [],
    getSessionWatchFiles: () => [],
    sendMessage: async () => ({ ok: true }),
    startSession: async () => ({ ok: true }),
    controlDaemon: async () => ({ ok: true }),
    archiveSession: async () => null,
    ...overrides,
  };
}

describe('attachments: one format for desktop and phone sends', () => {
  it('labels videos as [Attached video: …] so both apps show them as video blocks', () => {
    const out = moveFileAttachmentsIntoPrompt('look', [
      { id: '1', name: 'v.mp4', path: '/tmp/v.mp4', mimeType: 'video/mp4', previewDataUrl: '' },
      { id: '2', name: 'a.pdf', path: '/tmp/a.pdf', mimeType: 'application/pdf', previewDataUrl: '' },
      { id: '3', name: 'i.png', path: '/tmp/i.png', mimeType: 'image/png', previewDataUrl: '' },
    ]);
    expect(out.prompt).toBe('[Attached video: /tmp/v.mp4]\n[Attached file: /tmp/a.pdf]\n\nlook');
    expect(out.attachments?.map((a) => a.path)).toEqual(['/tmp/i.png']);
    expect(formatPromptWithImagePaths('', [
      { id: '1', name: 'v.mp4', path: '/tmp/v.mp4', mimeType: 'video/mp4', previewDataUrl: '' },
    ])).toContain('[Attached video: /tmp/v.mp4]');
  });
});

describe('held messages', () => {
  it('a throwing send keeps that message and still sends the others', async () => {
    const sent: string[] = [];
    let throwFor = 'muse:a';
    const state: Record<string, UnifiedSession> = {
      'muse:a': session('muse:a', 'running'),
      'muse:b': session('muse:b', 'running'),
    };
    const driver = {
      sendMessage: vi.fn(async (s: UnifiedSession, p: string): Promise<SendMessageResult> => {
        if (s.status === 'running') return { ok: false, holdUntilIdle: true };
        if (s.id === throwFor) throw new Error('boom');
        sent.push(p);
        return { ok: true };
      }),
    };
    const registry = { getSession: (id: string) => state[id], getDriver: () => driver, discover: async () => ({}) } as never;
    const d = new HarnessDispatcher(registry, {} as never, () => {}, () => {});
    await d.sendToSession('muse:a', 'to a', undefined, { force: true });
    await d.sendToSession('muse:b', 'to b', undefined, { force: true });
    state['muse:a'] = session('muse:a');
    state['muse:b'] = session('muse:b');
    await d.flushHeld();
    await d.flushHeld(); // second idle check: a throws, b is sent
    expect(sent).toEqual(['to b']);
    throwFor = '';
    await d.flushHeld();
    await d.flushHeld(); // a kept and retried after two fresh idle checks
    expect(sent).toEqual(['to b', 'to a']);
  });

  it('overlapping flushes never send the same message twice', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const state = { s: session('muse:a', 'running') };
    const sendMessage = vi.fn(async (s: UnifiedSession): Promise<SendMessageResult> => {
      if (s.status === 'running') return { ok: false, holdUntilIdle: true };
      await gate;
      return { ok: true };
    });
    const registry = { getSession: () => state.s, getDriver: () => ({ sendMessage }), discover: async () => ({}) } as never;
    const d = new HarnessDispatcher(registry, {} as never, () => {}, () => {});
    await d.sendToSession('muse:a', 'x', undefined, { force: true });
    state.s = session('muse:a');
    await d.flushHeld();
    const slow = d.flushHeld(); // sends, blocks on gate
    await d.flushHeld(); // re-entry while the first pass awaits: no-op
    release();
    await slow;
    expect(sendMessage).toHaveBeenCalledTimes(2); // the held attempt + one real send
  });

  it('queueToSession holds messages while Antigravity or Claude is busy, surfaces them in transcripts, and drains FIFO after idle', async () => {
    const sent: Array<{ id: string; prompt: string }> = [];
    let agyWorking = true;
    const agySession = session('antigravity:busy-1', 'idle'); // discovery lags behind live working
    const claudeSession = session('claude:busy-2', 'running');

    const agyDriver = mockDriver({
      id: 'antigravity',
      detect: vi.fn(async () => ({
        detection: { ...createDisabledDetection('antigravity', 'Antigravity'), installed: true },
        sessions: [agySession],
      })),
      loadTranscript: vi.fn(async () => ({
        sessionId: agySession.id,
        messages: [],
        totalCount: 0,
        hasMore: false,
        sourceMtimeMs: 100,
        liveActivity: { isWorking: agyWorking },
      })),
      sendMessage: vi.fn(async (s: UnifiedSession, p: string): Promise<SendMessageResult> => {
        sent.push({ id: s.id, prompt: p });
        return { ok: true, dispatchedVia: 'Antigravity Desktop' };
      }),
    });
    const claudeQueueSpy = vi.fn(async () => ({ ok: true, dispatchedVia: 'tmux typing' }));
    const claudeDriver = mockDriver({
      id: 'claude',
      detect: vi.fn(async () => ({
        detection: { ...createDisabledDetection('claude', 'Claude'), installed: true },
        sessions: [claudeSession],
      })),
      sendMessage: vi.fn(async (s: UnifiedSession, p: string): Promise<SendMessageResult> => {
        sent.push({ id: s.id, prompt: p });
        return { ok: true, dispatchedVia: 'tmux typing' };
      }),
      queueMessage: claudeQueueSpy,
    });

    const store = {
      ...fakeStore,
      getState: () => ({
        ...fakeStore.getState(),
        settings: {
          ...fakeStore.getState().settings,
          enabledHarnesses: { antigravity: true, claude: true },
        },
      }),
    } as unknown as ConfigStore;

    const registry = new HarnessRegistry(store, [agyDriver, claudeDriver]);
    await registry.discover();

    const changed: string[] = [];
    const dispatched: string[] = [];
    const d = new HarnessDispatcher(registry, store, () => {}, () => {});
    d.setIsWorkingLookup((id) => id === agySession.id && agyWorking);
    d.setOnHeldChanged((id) => changed.push(id));
    d.setOnHeldDispatched((id) => {
      dispatched.push(id);
      if (id === agySession.id) agyWorking = true;
    });
    registry.setHeldMessagesLookup((id) => d.getHeldMessages(id));

    try {
      // 1. Busy Antigravity via liveWorkingLookup: queue holds without steering.
      const q1 = await d.queueToSession(agySession.id, 'first queued');
      const q2 = await d.queueToSession(agySession.id, 'second queued');
      expect(q1.ok).toBe(true);
      expect(q1.queued).toBe(true);
      expect(q2.queued).toBe(true);
      expect(sent).toEqual([]);
      expect(d.getHeldMessages(agySession.id).map((m) => m.text)).toEqual([
        'first queued',
        'second queued',
      ]);

      // Transcript merges held items as source: 'super-harness' without mutating cached copy.
      const tr = await registry.getTranscript(agySession.id, 20);
      expect(tr.liveActivity?.queuedMessages?.map((m) => ({ text: m.text, source: m.source }))).toEqual([
        { text: 'first queued', source: 'super-harness' },
        { text: 'second queued', source: 'super-harness' },
      ]);

      // 2. Busy Claude: holds instead of calling claudeDriver.queueMessage (which steers mid-turn).
      const qc = await d.queueToSession(claudeSession.id, 'after claude turn');
      expect(qc.ok).toBe(true);
      expect(qc.queued).toBe(true);
      expect(claudeQueueSpy).not.toHaveBeenCalled();
      expect(d.getHeldMessages(claudeSession.id).map((m) => m.text)).toEqual(['after claude turn']);

      // 3. While still working, flushHeld sends nothing.
      await d.flushHeld();
      await d.flushHeld();
      expect(sent).toEqual([]);

      // 4. Antigravity finishes Turn 1 -> after 2 idle checks, ONLY 'first queued' dispatches
      // and onHeldDispatched marks it working again so 'second queued' waits for Turn 2!
      agyWorking = false;
      await d.flushHeld();
      expect(sent).toEqual([]);
      await d.flushHeld();
      expect(sent).toEqual([{ id: agySession.id, prompt: 'first queued' }]);
      expect(dispatched).toEqual([agySession.id]);
      expect(d.getHeldMessages(agySession.id).map((m) => m.text)).toEqual(['second queued']);

      // 5. Turn 2 ends -> 'second queued' dispatches after 2 idle checks.
      agyWorking = false;
      await d.flushHeld();
      await d.flushHeld();
      expect(sent).toEqual([
        { id: agySession.id, prompt: 'first queued' },
        { id: agySession.id, prompt: 'second queued' },
      ]);
      expect(d.getHeldMessages(agySession.id)).toEqual([]);
      expect(changed).toContain(agySession.id);

      // 6. When Antigravity is idle with empty queue, queueToSession dispatches immediately.
      agyWorking = false;
      const immediate = await d.queueToSession(agySession.id, 'idle send');
      expect(immediate.ok).toBe(true);
      expect(immediate.queued).toBeFalsy();
      expect(sent[sent.length - 1]).toEqual({ id: agySession.id, prompt: 'idle send' });
    } finally {
      d.shutdown();
    }
  });
});

describe('registry discovery', () => {
  it('joins a running sweep and shares a single forced follow-up', async () => {
    let calls = 0;
    const releases: Array<() => void> = [];
    const driver = mockDriver({
      detect: vi.fn(async () => {
        calls++;
        await new Promise<void>((r) => releases.push(r));
        return {
          detection: { ...createDisabledDetection('codex', 'Mock'), installed: true },
          sessions: [session(`codex:pass${calls}`)],
        };
      }),
    });
    const registry = new HarnessRegistry(fakeStore, [driver]);
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    };
    const first = registry.discover();
    await until(() => releases.length === 1);
    expect(registry.discover()).toBe(first);
    const second = registry.discover({ force: true });
    const third = registry.discover({ force: true });
    expect(second).toBe(third);
    expect(calls).toBe(1);
    releases.shift()!();
    await first;
    await until(() => releases.length === 1);
    expect(calls).toBe(2);
    releases.shift()!();
    const res = await second;
    expect(res.sessions.map((s) => s.id)).toContain('codex:pass2');
    expect(registry.getSession('codex:pass2')).toBeTruthy();
  });
});

describe('driver activity pushes', () => {
  it('a push makes the next transcript read reload instead of serving the cached copy', async () => {
    const driver = mockDriver();
    const registry = new HarnessRegistry(fakeStore, [driver]);
    await registry.discover();
    await registry.getTranscript('codex:a', 40);
    await registry.getTranscript('codex:a', 40);
    expect(driver.loadTranscript).toHaveBeenCalledTimes(1);
    registry.noteActivity('codex:a');
    await registry.getTranscript('codex:a', 40);
    expect(driver.loadTranscript).toHaveBeenCalledTimes(2);
  });
});

describe('live sync pane watches', () => {
  it('an unwatch while a watch is still discovering cancels it', async () => {
    let finishDiscover!: () => void;
    let known = false;
    const registry = {
      getDrivers: () => [],
      getSession: (id: string) => (known ? session(id) : undefined),
      getDriver: () => mockDriver(),
      discover: () => new Promise<void>((r) => (finishDiscover = () => { known = true; r(); })),
    } as never;
    const live = new LiveSyncService(registry, () => {}, () => {});
    const pending = live.watchPane('p1', 'codex:a');
    live.unwatchPane('p1');
    finishDiscover();
    await pending;
    expect(live.getWatchedSessionIds().size).toBe(0);
  });
});

it('measures idle discovery over three simulated polling intervals', async () => {
  const driver = mockDriver();
  const registry = new HarnessRegistry(fakeStore, [driver]);
  const now = vi.spyOn(Date, 'now');
  try {
    for (let i = 0; i < 3; i++) {
      now.mockReturnValue(1_800_000_000_000 + i * 5000);
      await Promise.all([registry.discover(), registry.discover(), registry.discover()]);
      await registry.discover();
    }
    expect(driver.detect).toHaveBeenCalledTimes(3);
    expect(registry.getDiscoveryStats()).toMatchObject({ sweeps: 3, joined: 6, reused: 3 });
  } finally { now.mockRestore(); }
});

it('discovers a missing session inside the reuse window and retries failed sweeps', async () => {
  const driver = mockDriver();
  const detect = vi.mocked(driver.detect);
  detect.mockRejectedValueOnce(new Error('temporary'));
  detect.mockResolvedValueOnce({ detection: createDisabledDetection('codex', 'Mock'), sessions: [] });
  const registry = new HarnessRegistry(fakeStore, [driver]);
  await expect(registry.discover()).rejects.toThrow('temporary');
  await registry.discover();
  expect(registry.getSession('codex:a')).toBeUndefined();
  await registry.getTranscript('codex:a');
  expect(registry.getSession('codex:a')).toBeDefined();
  expect(detect).toHaveBeenCalledTimes(3);
});

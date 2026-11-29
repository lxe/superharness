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
});

describe('registry discovery', () => {
  it('runs one pass at a time; callers during a pass share one follow-up pass', async () => {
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
    const second = registry.discover();
    const third = registry.discover();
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

import { describe, expect, it, vi } from 'vitest';
import type { UnifiedMessage, UnifiedSession } from '../src/shared/types';
import { createDisabledDetection, type HarnessDriver } from '../src/main/adapters/types';
import { HarnessRegistry } from '../src/main/adapters/registry';
import type { ConfigStore } from '../src/main/store/configStore';
import { canForkSession } from '../src/shared/forking';

const msg = (id: string, t: number): UnifiedMessage => ({ id, role: 'user', timestamp: t, blocks: [{ type: 'text', text: id }] });
function session(id: string): UnifiedSession {
  const [group, nativeId] = id.split(':');
  return { id, nativeId, harness: group, harnessGroup: group, title: id, preview: '', cwd: '/tmp', projectName: 'tmp', status: 'idle', isLive: false, isRemote: false, createdAt: 1, updatedAt: 2, pinned: false, folderId: null, tags: [], hidden: false } as UnifiedSession;
}
function setup(transcripts: Record<string, UnifiedMessage[]>, at: number) {
  const store = {
    getMasterNativeIds: () => new Set<string>(),
    markRead: () => false,
    getReadMark: () => 0,
    getState: () => ({
      version: 1, folders: [], masterMessages: [],
      overrides: { 'codex:fork': { forkedFrom: { sessionId: 'codex:src', title: 'Source chat', at } } },
      settings: { maxSessionsPerHarness: 50, showArchived: false, showHidden: false, enabledHarnesses: { codex: true }, master: { harness: 'claude', cwd: '/tmp', model: '' }, sidebarGroupBy: 'native', pollIntervalMs: 5000, defaultNewSessionCwd: '/tmp', apps: {} },
    }),
  } as unknown as ConfigStore;
  const driver: HarnessDriver = {
    id: 'codex', displayName: 'Mock',
    detect: vi.fn(async () => ({ detection: { ...createDisabledDetection('codex', 'Mock'), installed: true }, sessions: [session('codex:src'), session('codex:fork')] })),
    getTranscriptFingerprint: async (s) => `fp-${s.id}`,
    loadTranscript: async (s) => { const m = transcripts[s.id] ?? []; return { sessionId: s.id, messages: m, totalCount: m.length, hasMore: false, sourceMtimeMs: 1 }; },
    getGlobalWatchDirs: () => [], getSessionWatchFiles: () => [],
    sendMessage: async () => ({ ok: true }), startSession: async () => ({ ok: true }), controlDaemon: async () => ({ ok: true }), archiveSession: async () => null,
  };
  return new HarnessRegistry(store, [driver]);
}

describe('forked threads', () => {
  it('show a "Forked from" divider after the copied history, before new messages', async () => {
    const reg = setup({ 'codex:fork': [msg('a', 10), msg('b', 20), msg('c', 40)] }, 30);
    await reg.discover();
    const t = await reg.getTranscript('codex:fork', 50);
    expect(t.messages.map((m) => m.id)).toEqual(['a', 'b', 'sh-fork-codex:fork', 'c']);
    expect(t.messages[2]).toMatchObject({ role: 'system', blocks: [{ type: 'notice', title: 'Forked from codex:src', detail: 'codex:src' }] });
    expect(reg.getSession('codex:fork')?.forkedFrom?.sessionId).toBe('codex:src');
  });

  it('a fork with no transcript yet shows the source history under the divider', async () => {
    const reg = setup({ 'codex:src': [msg('a', 10), msg('b', 20)] }, 30);
    await reg.discover();
    const t = await reg.getTranscript('codex:fork', 50);
    expect(t.messages.map((m) => m.id)).toEqual(['a', 'b', 'sh-fork-codex:fork']);
  });

  it('only harnesses with a native fork, and only local top-level chats, can fork', () => {
    expect(canForkSession(session('claude:x'))).toBe(true);
    expect(canForkSession(session('pi:x'))).toBe(true);
    expect(canForkSession(session('antigravity:x'))).toBe(true);
    expect(canForkSession({ ...session('antigravity:x'), tags: ['remote-host'] })).toBe(false);
    expect(canForkSession({ ...session('antigravity:x'), isSubagent: true })).toBe(false);
    expect(canForkSession(session('master:root'))).toBe(false);
    expect(canForkSession({ ...session('claude:x'), tags: ['remote-host'] })).toBe(false);
    expect(canForkSession({ ...session('claude:x'), isSubagent: true })).toBe(false);
  });
});

describe('forks made in the harness itself', () => {
  it('Pi names its source by file; the id is the last part of the name', async () => {
    const { piForkOrigin } = await import('../src/main/adapters/piAdapter');
    expect(piForkOrigin('/h/.pi/agent/sessions/--x--/2026-08-23T05-57-12-184Z_01a02d31-c778.jsonl', 5)).toEqual({ sessionId: 'pi:01a02d31-c778', title: '', at: 5 });
    expect(piForkOrigin(undefined, 5)).toBeUndefined();
  });
  it('Codex reads forked_from_id from the rollout header, but not for subagents', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { readCodexForkedFromId } = await import('../src/main/adapters/codexAdapter');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-'));
    const fork = path.join(dir, 'a.jsonl'); const sub = path.join(dir, 'b.jsonl');
    fs.writeFileSync(fork, JSON.stringify({ type: 'session_meta', payload: { id: 'n', forked_from_id: 'src1' } }) + '\n');
    fs.writeFileSync(sub, JSON.stringify({ type: 'session_meta', payload: { id: 'n', forked_from_id: 'p', thread_source: 'subagent' } }) + '\n');
    expect(readCodexForkedFromId(fork)).toBe('src1');
    expect(readCodexForkedFromId(sub)).toBeUndefined();
  });
});

describe('a fork taken mid-turn', () => {
  it('is idle until it does something of its own, then reports its own activity', async () => {
    const reg = setup({ 'codex:fork': [msg('a', 10), msg('b', 20)] }, 30);
    const drv = reg.getDriver('codex')!;
    const load = drv.loadTranscript.bind(drv);
    drv.loadTranscript = async (s, l) => ({ ...(await load(s, l)), liveActivity: { isWorking: true, focus: 'copied turn' } });
    await reg.discover();
    expect((await reg.getTranscript('codex:fork', 50)).liveActivity).toEqual({ isWorking: false });
    const reg2 = setup({ 'codex:fork': [msg('a', 10), msg('b', 20), msg('c', 40)] }, 30);
    const drv2 = reg2.getDriver('codex')!;
    const load2 = drv2.loadTranscript.bind(drv2);
    drv2.loadTranscript = async (s, l) => ({ ...(await load2(s, l)), liveActivity: { isWorking: true } });
    await reg2.discover();
    expect((await reg2.getTranscript('codex:fork', 50)).liveActivity?.isWorking).toBe(true);
  });
});

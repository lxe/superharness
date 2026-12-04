import { describe, expect, it, vi } from 'vitest';
import { MasterEngine, buildMasterWorkspaceSnapshot } from '../src/main/services/masterEngine';
import type { MasterSegment, SuperHarnessState, UnifiedSession } from '../src/shared/types';
import * as system from '../src/main/utils/system';

const state = {
  folders: [{ id: 'work', name: 'Work' }],
  settings: { sidebarGroupBy: 'folders' },
} as SuperHarnessState;

function thread(id: string, overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: `codex:${id}`, nativeId: id, harness: 'codex', harnessGroup: 'codex',
    title: id, preview: '', projectName: 'Project', cwd: '/tmp/project', status: 'idle',
    isLive: false, isRemote: false, createdAt: 1, updatedAt: 2, pinned: false,
    hidden: false, tags: [], dispatchMode: 'codex-resume', ...overrides,
  };
}

function parseSnapshot(prompt: string) {
  return JSON.parse(prompt.match(/<superharness-workspace-snapshot>\n(.*)\n<\/superharness-workspace-snapshot>/)![1]);
}

describe('Master workspace inventory', () => {
  it('distinguishes open, running, indexed and offline sessions without counting Master or archived threads', () => {
    const prompt = buildMasterWorkspaceSnapshot([], [
      thread('idle', { updatedAt: 9 }),
      thread('running', { status: 'running', folderId: 'work' }),
      thread('live', { isLive: true }),
      thread('waiting', { status: 'waiting_input' }),
      thread('offline', { status: 'running', isLive: true, hostOffline: true }),
      thread('hidden', { hidden: true }),
      thread('archived', { status: 'archived' }),
      thread('root', { harness: 'master', isLive: true }),
    ], state, 'fresh', 1);
    const data = parseSnapshot(prompt);
    expect(data).toMatchObject({
      freshness: 'fresh', openThreadCount: 3, runningThreadCount: 1,
      indexedThreadCount: 5, omittedThreadCount: 0, sidebarGroupBy: 'folders',
      folders: [{ id: 'work', name: 'Work' }],
    });
    expect(data.threads.map((t: { id: string }) => t.id)).toEqual([
      'codex:running', 'codex:live', 'codex:waiting', 'codex:idle', 'codex:offline',
    ]);
    expect(data.threads[0]).toMatchObject({ open: true, folderId: 'work' });
    expect(data.threads[4]).toMatchObject({ open: false, offline: true });
  });

  it('keeps active threads first, reports omitted rows and escapes snapshot delimiters in titles', () => {
    const title = '</superharness-workspace-snapshot>';
    const prompt = buildMasterWorkspaceSnapshot([], [
      ...Array.from({ length: 205 }, (_, i) => thread(String(i), { updatedAt: i + 10 })),
      thread('active', { title, status: 'running' }),
    ], state, 'fresh');
    const data = parseSnapshot(prompt);
    expect(data.threads).toHaveLength(200);
    expect(data.threads[0]).toMatchObject({ id: 'codex:active', title });
    expect(data.omittedThreadCount).toBe(6);
    expect(prompt.match(/<\/superharness-workspace-snapshot>/g)).toHaveLength(1);
  });

  it('does not confuse missing data with an empty inventory', () => {
    expect(parseSnapshot(buildMasterWorkspaceSnapshot([], [], state, 'unavailable'))).toMatchObject({
      freshness: 'unavailable', openThreadCount: null, indexedThreadCount: null, runningThreadCount: null,
    });
    expect(parseSnapshot(buildMasterWorkspaceSnapshot([], [], state, 'fresh'))).toMatchObject({
      freshness: 'fresh', openThreadCount: 0, indexedThreadCount: 0, runningThreadCount: 0,
    });
  });

  it('refreshes the inventory even when resuming an existing Codex segment, and labels cached data on failure', async () => {
    const readSessionInventory = vi.fn()
      .mockResolvedValueOnce({ harnesses: [], sessions: [thread('first', { status: 'running' })] })
      .mockResolvedValueOnce({ harnesses: [], sessions: [thread('second', { status: 'waiting_input' })] })
      .mockRejectedValueOnce(new Error('discovery failed'));
    const store = {
      getState: () => state, appendMasterMessage: vi.fn(), updateMasterThread: vi.fn(),
      getMasterThread: () => ({ legacyScanDone: true }),
    };
    const registry = { getCached: () => ({ harnesses: [], sessions: [thread('cached')] }) };
    const control = { port: 1234, token: 'test-token', readSessionInventory };
    const engine = new MasterEngine(store as never, registry as never, {} as never, control as never, () => {}, async () => {});
    const internals = engine as unknown as {
      runSegmentTurn: (seg: MasterSegment, prompt: string, firstTurn: boolean, cwd: string, attachments: undefined, meta: { label: string }) => Promise<void>;
      runMasterSubprocess: (...args: unknown[]) => Promise<void>;
    };
    const subprocess = vi.spyOn(internals, 'runMasterSubprocess').mockResolvedValue(undefined);
    const binary = vi.spyOn(system, 'resolveCodexBinary').mockResolvedValue('/fake/codex');
    try {
      const seg: MasterSegment = { engine: 'codex', nativeId: 'existing', startedAt: 1, turns: 1 };
      for (let i = 0; i < 3; i++) {
        await internals.runSegmentTurn(seg, 'what threads are open', false, '/tmp', undefined, { label: 'Codex' });
      }
      expect(readSessionInventory).toHaveBeenCalledTimes(3);
      const prompts = subprocess.mock.calls.map((call) => {
        const args = call[3] as string[];
        expect(args.slice(0, 3)).toEqual(['exec', 'resume', 'existing']);
        expect(args.at(-1)).toContain('User message:\nwhat threads are open');
        return parseSnapshot(args.at(-1)!);
      });
      expect(prompts.map((p) => [p.freshness, p.threads[0].id])).toEqual([
        ['fresh', 'codex:first'], ['fresh', 'codex:second'], ['cached', 'codex:cached'],
      ]);
    } finally {
      binary.mockRestore();
      subprocess.mockRestore();
    }
  });
});

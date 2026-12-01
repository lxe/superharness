import { beforeEach, describe, expect, it } from 'vitest';
import {
  loadBootstrapCache,
  loadTranscriptSnapshot,
  resetBootstrapCacheMemoForTests,
  saveBootstrapCache,
  saveTranscriptSnapshot,
} from '../src/renderer/utils/bootstrapCache';
import type { HarnessDetection, SessionTranscriptResult, UnifiedSession } from '../src/shared/types';

function makeStorageMock() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

function makeSession(id: string, overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id,
    nativeId: id,
    harness: 'claude-tmux',
    harnessGroup: 'claude',
    title: `Session ${id}`,
    preview: 'Preview',
    cwd: '/tmp/project',
    projectName: 'project',
    status: 'idle',
    isLive: false,
    isRemote: false,
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    folderId: null,
    tags: [],
    hidden: false,
    dispatchMode: 'tmux-send',
    ...overrides,
  };
}

describe('bootstrapCache', () => {
  beforeEach(() => {
    resetBootstrapCacheMemoForTests();
    const mock = makeStorageMock();
    (globalThis as unknown as { localStorage: Storage }).localStorage = mock as unknown as Storage;
  });

  it('persists and restores harnesses and ranked sessions for instant startup hydration', () => {
    expect(loadBootstrapCache()).toBeNull();
    const harnesses: HarnessDetection[] = [
      {
        id: 'claude',
        displayName: 'Claude Code',
        installed: true,
        activeCount: 1,
        sessionCount: 2,
      },
    ];
    const sessions = [
      makeSession('claude:old', { updatedAt: 100 }),
      makeSession('claude:pinned', { pinned: true, updatedAt: 50 }),
      makeSession('claude:live', { isLive: true, updatedAt: 75 }),
    ];

    saveBootstrapCache(harnesses, sessions);
    const loaded = loadBootstrapCache();
    expect(loaded).not.toBeNull();
    expect(loaded!.harnesses).toEqual(harnesses);
    expect(loaded!.sessions.map((s) => s.id)).toEqual([
      'claude:pinned',
      'claude:live',
      'claude:old',
    ]);
  });

  it('sanitizes large inline base64 images and clears stale working state in transcript snapshots', () => {
    const hugeBase64 = `data:image/png;base64,${'A'.repeat(10_000)}`;
    const result: SessionTranscriptResult = {
      sessionId: 'claude:abc',
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 12345,
      liveActivity: { isWorking: true, lastEventAt: 12345 },
      messages: [
        {
          id: 'm1',
          role: 'user',
          timestamp: 12345,
          blocks: [
            { type: 'image', path: '/tmp/pic.png', name: 'pic.png', dataUrl: hugeBase64 },
            { type: 'text', text: 'Hello' },
          ],
        },
      ],
    };

    saveTranscriptSnapshot('claude:abc', result);
    expect(loadTranscriptSnapshot('claude:other')).toBeNull();

    const loaded = loadTranscriptSnapshot('claude:abc');
    expect(loaded).not.toBeNull();
    expect(loaded!.liveActivity?.isWorking).toBe(false);
    expect(loaded!.messages[0].blocks[0]).toEqual({
      type: 'image',
      path: '/tmp/pic.png',
      name: 'pic.png',
    });
  });
});

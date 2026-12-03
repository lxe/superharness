// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { describeBrokenMarkdownImage, renderMarkdownHtml } from '../src/renderer/utils/format';
import {
  filterSidebarSessions,
  flattenVisibleSessions,
  groupSessionsForSidebar,
  matchesActivityWindow,
  parseActivityWindowDays,
  partitionGroupsByActivityWindow,
} from '../src/renderer/utils/sidebarGrouping';
import type { UnifiedSession } from '../src/shared/types';

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: 'codex:s1',
    nativeId: 's1',
    harness: 'codex',
    harnessGroup: 'codex',
    title: 'Test thread',
    preview: '',
    cwd: '/tmp',
    projectName: 'tmp',
    status: 'idle',
    isLive: false,
    isRemote: false,
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    pinnedToTop: false,
    folderId: null,
    tags: [],
    hidden: false,
    dispatchMode: 'codex-app-server',
    ...overrides,
  } as UnifiedSession;
}

describe('describeBrokenMarkdownImage', () => {
  it('uses caption as primary title and appends distinct filename without duplicating text', () => {
    const meta = describeBrokenMarkdownImage({
      alt: 'Production Docs navigation, before and after at half speed with frame numbers',
      localPath: '/tmp/docs-nav-before-after.gif',
      src: 'sh-media://local?path=%2Ftmp%2Fdocs-nav-before-after.gif',
    });
    expect(meta.title).toBe(
      'Production Docs navigation, before and after at half speed with frame numbers'
    );
    expect(meta.status).toBe('Image unavailable');
    expect(meta.filename).toBe('docs-nav-before-after.gif');
    expect(meta.tooltip).toBe('/tmp/docs-nav-before-after.gif');
  });

  it('does not repeat the filename when alt already equals the filename', () => {
    const meta = describeBrokenMarkdownImage({
      alt: 'screenshot.png',
      localPath: '/home/lxe/screenshot.png',
    });
    expect(meta.title).toBe('screenshot.png');
    expect(meta.status).toBe('Image unavailable');
    expect(meta.filename).toBeUndefined();
  });

  it('falls back cleanly when neither alt nor filename is present', () => {
    const meta = describeBrokenMarkdownImage({
      src: 'data:image/png;base64,AAAA',
    });
    expect(meta.title).toBe('Image unavailable');
    expect(meta.status).toBe('Could not be loaded');
    expect(meta.filename).toBeUndefined();
  });
});

describe('sidebar activity window filter', () => {
  const now = Date.UTC(2026, 11, 5, 16, 0, 0);
  const DAY = 86_400_000;

  it('parses only valid preset stops and defaults unknown values to null', () => {
    expect(parseActivityWindowDays('1')).toBe(1);
    expect(parseActivityWindowDays('7')).toBe(7);
    expect(parseActivityWindowDays('14')).toBe(14);
    expect(parseActivityWindowDays('30')).toBe(30);
    expect(parseActivityWindowDays('all')).toBeNull();
    expect(parseActivityWindowDays(null)).toBeNull();
  });

  it('hides stale idle sessions beyond the cutoff while keeping pinned, active, and recent child sessions', () => {
    const recent = makeSession({ id: 'codex:recent', updatedAt: now - 2 * DAY });
    const oldIdle = makeSession({ id: 'codex:old', updatedAt: now - 10 * DAY });
    const oldPinned = makeSession({
      id: 'codex:pinned',
      updatedAt: now - 45 * DAY,
      pinnedToTop: true,
    });
    const oldRunning = makeSession({
      id: 'codex:running',
      updatedAt: now - 20 * DAY,
      status: 'running',
    });
    const oldWaiting = makeSession({
      id: 'codex:waiting',
      updatedAt: now - 20 * DAY,
      status: 'waiting_input',
    });
    const oldWithRecentChild = makeSession({
      id: 'codex:parent',
      updatedAt: now - 15 * DAY,
    });
    const recentChild = makeSession({
      id: 'codex:child',
      isSubagent: true,
      parentSessionId: 'codex:parent',
      updatedAt: now - 3 * 3600_000,
    });

    const childrenByParent = new Map<string, UnifiedSession[]>([
      ['codex:parent', [recentChild]],
    ]);

    const sessions = [recent, oldIdle, oldPinned, oldRunning, oldWaiting, oldWithRecentChild];

    expect(
      filterSidebarSessions(sessions, 'all', '', childrenByParent, 7, now).map((s) => s.id)
    ).toEqual([
      'codex:recent',
      'codex:pinned',
      'codex:running',
      'codex:waiting',
      'codex:parent',
    ]);

    expect(
      filterSidebarSessions(sessions, 'all', '', childrenByParent, 1, now).map((s) => s.id)
    ).toEqual(['codex:pinned', 'codex:running', 'codex:waiting', 'codex:parent']);

    expect(matchesActivityWindow(oldIdle, 14, [], now)).toBe(true);
    expect(matchesActivityWindow(oldIdle, null, [], now)).toBe(true);
  });

  it('partitions each section into recent items and expandable olderItems while keeping fallback sections when all are older', () => {
    const recentA = makeSession({ id: 'codex:a1', projectName: 'Alpha', updatedAt: now - 2 * DAY });
    const oldA = makeSession({ id: 'codex:a2', projectName: 'Alpha', updatedAt: now - 15 * DAY });
    const oldB = makeSession({ id: 'codex:b1', projectName: 'Beta', updatedAt: now - 20 * DAY });

    const groups = groupSessionsForSidebar([recentA, oldA, oldB], 'project', [], 'all');
    const partitioned = partitionGroupsByActivityWindow(groups, 7, undefined, {}, now);
    // Alpha stays visible with 1 recent + 1 older; completely stale Beta stays hidden while Alpha has recent work.
    expect(partitioned).toHaveLength(1);
    expect(partitioned[0].label).toBe('Alpha');
    expect(partitioned[0].items?.map((s) => s.id)).toEqual(['codex:a1']);
    expect(partitioned[0].olderItems?.map((s) => s.id)).toEqual(['codex:a2']);

    // flattenVisibleSessions excludes olderItems until that section is expanded.
    expect(flattenVisibleSessions(partitioned, {}, [], {}).map((s) => s.id)).toEqual(['codex:a1']);
    expect(
      flattenVisibleSessions(partitioned, {}, [], { [partitioned[0].id]: true }).map((s) => s.id)
    ).toEqual(['codex:a1', 'codex:a2']);

    // When every section only has older chats (e.g. 1-day cutoff), sections remain with items=[] + olderItems so they can be expanded.
    const allOlder = partitionGroupsByActivityWindow(groups, 1, undefined, {}, now);
    expect(allOlder).toHaveLength(2);
    expect(allOlder[0].items).toEqual([]);
    expect(allOlder[0].olderItems?.map((s) => s.id)).toEqual(['codex:a1', 'codex:a2']);
    expect(allOlder[1].items).toEqual([]);
    expect(allOlder[1].olderItems?.map((s) => s.id)).toEqual(['codex:b1']);
  });
});

describe('renderMarkdownHtml strikethrough handling', () => {
  it('does not treat single tildes like ~2s and `root@ferrite:~#` as strikethrough', () => {
    const input =
      'The pre-flight VM booted straight to the `zsh` prompt in ~2s with JBD2 active (`jbd2 journal enabled (data=ordered)`). ' +
      "My prompt regex just didn't strip the ANSI color codes in `root@ferrite:~#`, so I'm re-running the check with live `ferrite-kexec`.";
    const html = renderMarkdownHtml(input);
    expect(html).not.toContain('<del>');
    expect(html).toContain('~2s');
    expect(html).toContain('<code>root@ferrite:~#</code>');
    expect(html).toContain('<code>ferrite-kexec</code>');
  });

  it('still renders standard double-tilde ~~strikethrough~~', () => {
    const html = renderMarkdownHtml('Dropped from ~400ms to ~120ms (~~old path~~).');
    expect(html).toContain('~400ms to ~120ms');
    expect(html).toContain('<del>old path</del>');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractAntigravityErrorStep,
  extractAntigravityRawSummaryMeta,
  extractSubagentMessageHeader,
} from '../src/main/adapters/antigravityAdapter';
import { extractLocalMarkdownImageBlocks } from '../src/main/adapters/types';
import {
  buildChildSessionsMap,
  CHILD_EXPANDED_STORAGE_KEY,
  filterSidebarSessions,
  loadChildExpandedOverrides,
  saveChildExpandedOverrides,
  shouldExpandChildThreads,
} from '../src/renderer/utils/sidebarGrouping';
import type { UnifiedSession } from '../src/shared/types';

function encodeVarint(n: number): number[] {
  const bytes: number[] = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return bytes;
}

function encodeLenField(fieldNumber: number, payload: Buffer): Buffer {
  const tag = Buffer.from(encodeVarint((fieldNumber << 3) | 2));
  const len = Buffer.from(encodeVarint(payload.length));
  return Buffer.concat([tag, len, payload]);
}

function makeSession(overrides: Partial<UnifiedSession> & { id: string }): UnifiedSession {
  return {
    nativeId: overrides.id.split(':').slice(1).join(':') || overrides.id,
    harness: 'antigravity',
    harnessGroup: 'antigravity',
    title: 'Thread',
    preview: '',
    cwd: '/home/lxe/project',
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
    dispatchMode: 'agy-resume',
    ...overrides,
  };
}

describe('Antigravity subagent metadata extraction', () => {
  it('decodes role, agent type, and parent conversation UUID from raw_summary protobuf hex', () => {
    const f8 = Buffer.concat([
      encodeLenField(1, Buffer.from('self', 'utf8')),
      encodeLenField(2, Buffer.from('Handoff Relay Engineer', 'utf8')),
    ]);
    const f17 = Buffer.concat([
      encodeLenField(5, Buffer.from('2df0c7ec-91f4-46b6-8fac-bf40e3251cc1', 'utf8')),
      encodeLenField(8, f8),
    ]);
    const top = encodeLenField(17, f17);

    const meta = extractAntigravityRawSummaryMeta(top.toString('hex'));
    expect(meta).toEqual({
      role: 'Handoff Relay Engineer',
      agentType: 'self',
      parentConversationId: '2df0c7ec-91f4-46b6-8fac-bf40e3251cc1',
    });
  });

  it('extracts parent UUID and task preview from step-0 SYSTEM_MESSAGE', () => {
    const content =
      'The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n' +
      '[Message] timestamp=2026-12-01T17:37:44Z sender=2df0c7ec-91f4-46b6-8fac-bf40e3251cc1 priority=MESSAGE_PRIORITY_HIGH content=Build a human handoff relay for agent-browser.\n</SYSTEM_MESSAGE>';
    expect(extractSubagentMessageHeader(content)).toEqual({
      parentConversationId: '2df0c7ec-91f4-46b6-8fac-bf40e3251cc1',
      preview: 'Build a human handoff relay for agent-browser.',
    });
  });

  it('decodes Antigravity step_type=17 error step protobuf payloads', () => {
    const errText = 'Third-party quota reached. Please switch to Gemini models.';
    const f3 = encodeLenField(1, Buffer.from(errText, 'utf8'));
    const f24 = encodeLenField(24, encodeLenField(3, f3));
    const tsSec = Buffer.concat([Buffer.from([0x08]), Buffer.from(encodeVarint(1796148463))]);
    const f5 = encodeLenField(5, encodeLenField(1, tsSec));
    const payload = Buffer.concat([f5, f24]);
    expect(extractAntigravityErrorStep(payload.toString('hex'))).toEqual({
      message: errText,
      timestampMs: 1796148463 * 1000,
    });

    const generic = 'Agent execution terminated due to error.';
    const detail = 'NOT_FOUND (code 404): Requested entity was not found.';
    const f3Detail = Buffer.concat([
      encodeLenField(1, Buffer.from(generic, 'utf8')),
      encodeLenField(2, Buffer.from(`${detail}\nHTTP 404 Not Found`, 'utf8')),
    ]);
    const payloadWithDetail = encodeLenField(24, encodeLenField(3, f3Detail));
    expect(extractAntigravityErrorStep(payloadWithDetail.toString('hex'))).toEqual({
      message: `${generic}\n${detail}`,
      timestampMs: undefined,
    });
  });
});

describe('Sidebar child thread grouping and expansion', () => {
  const parent = makeSession({
    id: 'antigravity:parent-1',
    title: 'Agent Browser Setup and Metadata',
    updatedAt: 5000,
  });
  const childRunning = makeSession({
    id: 'antigravity:child-1',
    title: 'Handoff Relay Engineer',
    isSubagent: true,
    parentSessionId: parent.id,
    status: 'running',
    isLive: true,
    createdAt: 2000,
    updatedAt: 4000,
  });
  const childIdle = makeSession({
    id: 'antigravity:child-2',
    title: 'Storybook UI Verifier',
    isSubagent: true,
    parentSessionId: parent.id,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 6000,
  });

  it('groups child threads under their parent in stable creation order without rearranging on status/sort', () => {
    const map = buildChildSessionsMap([parent, childRunning, childIdle]);
    expect(map.get(parent.id)?.map((s) => s.id)).toEqual([childIdle.id, childRunning.id]);
  });

  it('auto-expands parents with <=3 children or running/unread/active children when unset, and preserves manual collapse/expand across navigation', () => {
    const kids = [childRunning, childIdle];
    expect(shouldExpandChildThreads(parent.id, kids, {}, null)).toBe(true);
    expect(shouldExpandChildThreads(parent.id, kids, { [parent.id]: false }, null)).toBe(false);
    // Manual collapse stays preserved even when navigating to a child thread (primary or split),
    // while active search still reveals matching child threads.
    expect(shouldExpandChildThreads(parent.id, kids, { [parent.id]: false }, childIdle.id)).toBe(false);
    expect(shouldExpandChildThreads(parent.id, kids, { [parent.id]: false }, null, childIdle.id)).toBe(false);
    expect(shouldExpandChildThreads(parent.id, kids, { [parent.id]: false }, null, null, 'verifier')).toBe(true);

    const manyIdle = Array.from({ length: 4 }, (_, i) =>
      makeSession({
        id: `antigravity:c-${i}`,
        isSubagent: true,
        parentSessionId: parent.id,
        status: 'idle',
        updatedAt: 1000 + i,
      })
    );
    expect(shouldExpandChildThreads(parent.id, manyIdle, {}, null)).toBe(false);
    // Without a manual override, navigating to a child auto-expands even when >3 children exist
    expect(shouldExpandChildThreads(parent.id, manyIdle, {}, manyIdle[0].id)).toBe(true);
    expect(shouldExpandChildThreads(parent.id, manyIdle, { [parent.id]: true }, null)).toBe(true);
    expect(shouldExpandChildThreads(parent.id, manyIdle, { [parent.id]: false }, manyIdle[0].id)).toBe(false);
  });

  it('persists and loads manual child-thread expand/collapse overrides safely', () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
    };
    saveChildExpandedOverrides({ [parent.id]: false, 'codex:other': true }, storage);
    expect(bag.has(CHILD_EXPANDED_STORAGE_KEY)).toBe(true);
    expect(loadChildExpandedOverrides(storage)).toEqual({
      [parent.id]: false,
      'codex:other': true,
    });

    bag.set(CHILD_EXPANDED_STORAGE_KEY, '{not-json');
    expect(loadChildExpandedOverrides(storage)).toEqual({});
  });

  it('keeps parent visible when search query or live filter matches a child thread', () => {
    const map = buildChildSessionsMap([parent, childRunning, childIdle]);
    expect(filterSidebarSessions([parent], 'all', 'handoff relay', map).map((s) => s.id)).toEqual([
      parent.id,
    ]);
    expect(filterSidebarSessions([parent], 'live', '', map).map((s) => s.id)).toEqual([parent.id]);
  });
});

describe('extractLocalMarkdownImageBlocks', () => {
  it('turns standalone local markdown images and file:// image links into native image blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-md-img-'));
    const desktopPng = path.join(dir, 'desktop.png');
    const iosPng = path.join(dir, 'ios.png');
    fs.writeFileSync(desktopPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(iosPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    try {
      const blocks = extractLocalMarkdownImageBlocks(
        `Here are both screens:\n![Desktop sidebar](${desktopPng})\nAlso see [iOS Simulator](file://${iosPng}).`
      );
      expect(blocks).toEqual([
        { type: 'text', text: 'Here are both screens:' },
        { type: 'image', path: desktopPng, name: 'Desktop sidebar' },
        { type: 'text', text: `Also see [iOS Simulator](file://${iosPng}).` },
        { type: 'image', path: iosPng, name: 'iOS Simulator' },
      ]);

      // Fenced code blocks are untouched
      const fenced = `\`\`\`md\n![Literal](${desktopPng})\n\`\`\``;
      expect(extractLocalMarkdownImageBlocks(fenced)).toEqual([{ type: 'text', text: fenced }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

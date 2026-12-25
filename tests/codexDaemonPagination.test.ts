import { describe, expect, it } from 'vitest';
import {
  fetchCodexDaemonItemsForLimit,
  parseTruncatedCodexItem,
  type CodexDaemonListPage,
} from '../src/main/adapters/codexAdapter';

function makeUserEntry(idx: number, turnId: string, text: string): Record<string, unknown> {
  return {
    turnId,
    startedAtMs: 1_700_000_000_000 + idx * 1000,
    item: {
      type: 'userMessage',
      id: `u-${idx}`,
      content: [{ type: 'text', text }],
    },
  };
}

function makeToolEntry(idx: number, turnId: string): Record<string, unknown> {
  return {
    turnId,
    startedAtMs: 1_700_000_000_000 + idx * 1000,
    item: {
      type: 'commandExecution',
      id: `cmd-${idx}`,
      command: `echo step-${idx}`,
      status: 'completed',
    },
  };
}

function makeAssistantTextEntry(idx: number, turnId: string, text: string): Record<string, unknown> {
  return {
    turnId,
    startedAtMs: 1_700_000_000_000 + idx * 1000,
    item: {
      type: 'agentMessage',
      id: `a-${idx}`,
      text,
    },
  };
}

describe('fetchCodexDaemonItemsForLimit', () => {
  it('pages past 4 server-capped 100-item pages to recover full history across massive tool-heavy turns', async () => {
    // Build a realistic thread like a long research/genealogy chat:
    // 6 user turns, where the final turn alone has 460 tool calls + final reply (>4 pages of 100).
    const chronological: Array<Record<string, unknown>> = [];
    let seq = 0;
    for (let t = 0; t < 5; t++) {
      const turnId = `turn-${t}`;
      chronological.push(makeUserEntry(seq++, turnId, `User prompt ${t}`));
      for (let k = 0; k < 25; k++) chronological.push(makeToolEntry(seq++, turnId));
      chronological.push(makeAssistantTextEntry(seq++, turnId, `Assistant reply ${t}`));
    }
    const lastTurn = 'turn-last';
    chronological.push(makeUserEntry(seq++, lastTurn, 'Final genealogy prompt'));
    for (let k = 0; k < 460; k++) chronological.push(makeToolEntry(seq++, lastTurn));
    chronological.push(makeAssistantTextEntry(seq++, lastTurn, 'Final genealogy answer'));

    const allDesc = chronological.slice().reverse();
    const serverPageCap = 100;

    const listItemsPage = async (
      _limit: number,
      cursor: string | null
    ): Promise<CodexDaemonListPage> => {
      const offset = cursor ? Number(cursor) : 0;
      const slice = allDesc.slice(offset, offset + serverPageCap);
      const nextOffset = offset + slice.length;
      return {
        data: slice,
        nextCursor: nextOffset < allDesc.length ? String(nextOffset) : null,
      };
    };

    const res = await fetchCodexDaemonItemsForLimit(listItemsPage, 20);
    expect(res.cursorExhausted).toBe(true);
    expect(res.pagesFetched).toBeGreaterThan(4);
    expect(res.messages.filter((m) => m.role === 'user')).toHaveLength(6);
    expect(res.messages.filter((m) => m.role === 'assistant')).toHaveLength(6);
    expect(res.messages[0].role).toBe('user');
    const lastAsst = res.messages[res.messages.length - 1];
    expect(lastAsst.role).toBe('assistant');
    // Mega-turn with 460 tool calls is capped to 160 recent tool blocks + omission notice,
    // while keeping the final prose reply intact.
    expect(lastAsst.blocks.some((b) => b.type === 'notice' && b.title.includes('omitted'))).toBe(true);
    expect(lastAsst.blocks.some((b) => b.type === 'text' && b.text === 'Final genealogy answer')).toBe(true);
  });

  it('omits huge base64 fileChange payloads instead of retaining megabytes in V8 heap', async () => {
    const hugeBase64 = 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(20_000); // ~480 KB single-line base64
    const res = await fetchCodexDaemonItemsForLimit(
      async () => ({
        data: [
          {
            turnId: 't1',
            startedAtMs: 1_700_000_002_000,
            item: { type: 'agentMessage', id: 'a1', text: 'Saved PNG attachment' },
          },
          {
            turnId: 't1',
            startedAtMs: 1_700_000_001_000,
            item: {
              type: 'fileChange',
              id: 'fc1',
              changes: [{ path: '/dev/shm/tree/photo.png', kind: { type: 'add' }, diff: hugeBase64 }],
            },
          },
          makeUserEntry(0, 't1', 'Extract photo'),
        ],
        nextCursor: null,
      }),
      20
    );
    const asst = res.messages.find((m) => m.role === 'assistant');
    const fc = asst?.blocks.find((b) => b.type === 'file_change');
    expect(fc?.type).toBe('file_change');
    if (fc?.type === 'file_change') {
      expect(fc.changes[0].diff).toMatch(/binary\/base64 payload omitted/);
      expect((fc.changes[0].diff ?? '').length).toBeLessThan(100);
    }
  });

  it('stops early once strictly more than limit coalesced messages are gathered', async () => {
    const chronological: Array<Record<string, unknown>> = [];
    let seq = 0;
    for (let t = 0; t < 40; t++) {
      const turnId = `turn-${t}`;
      chronological.push(makeUserEntry(seq++, turnId, `Prompt ${t}`));
      chronological.push(makeAssistantTextEntry(seq++, turnId, `Reply ${t}`));
    }
    const allDesc = chronological.slice().reverse();

    const listItemsPage = async (
      _limit: number,
      cursor: string | null
    ): Promise<CodexDaemonListPage> => {
      const offset = cursor ? Number(cursor) : 0;
      const slice = allDesc.slice(offset, offset + 25);
      const nextOffset = offset + slice.length;
      return {
        data: slice,
        nextCursor: nextOffset < allDesc.length ? String(nextOffset) : null,
      };
    };

    const res = await fetchCodexDaemonItemsForLimit(listItemsPage, 10);
    expect(res.cursorExhausted).toBe(false);
    expect(res.pagesFetched).toBe(1);
    expect(res.messages.length).toBeGreaterThan(10);
  });

  it('guards against repeating cursors without infinite looping', async () => {
    const entry = makeUserEntry(1, 't1', 'hello');
    const res = await fetchCodexDaemonItemsForLimit(
      async () => ({ data: [entry], nextCursor: 'stuck-cursor' }),
      20
    );
    expect(res.cursorExhausted).toBe(true);
    expect(res.pagesFetched).toBe(2);
  });

  it('extracts metadata cleanly from truncated SQLite item_json prefixes without parsing megabytes', () => {
    const fc = parseTruncatedCodexItem(
      'fileChange',
      '{"type":"fileChange","id":"exec-1","status":"completed","changes":[{"path":"/dev/shm/tree/photo.png","kind":{"type":"add"},"diff":"iVBORw0KGgoAAAANS',
      1_840_000
    );
    expect(fc.role).toBe('assistant');
    expect(fc.blocks[0]).toMatchObject({
      type: 'file_change',
      status: 'completed',
      changes: [{ path: '/dev/shm/tree/photo.png', kind: 'add', diff: '[large diff omitted (1797 KB)]' }],
    });

    const cmd = parseTruncatedCodexItem(
      'commandExecution',
      '{"type":"commandExecution","id":"exec-2","command":"rg -n foo /tmp","cwd":"/home/lxe","status":"completed","exitCode":0,"aggregatedOutput":"line1\\nline2',
      65_536
    );
    expect(cmd.blocks[0]).toMatchObject({
      type: 'command',
      command: 'rg -n foo /tmp',
      cwd: '/home/lxe',
      exitCode: 0,
    });

    const mcp = parseTruncatedCodexItem(
      'mcpToolCall',
      '{"type":"mcpToolCall","id":"exec-3","server":"codex_apps","tool":"gmail.read_email","status":"completed","result":"very long body',
      98_304
    );
    expect(mcp.blocks[0]).toMatchObject({
      type: 'tool_call',
      name: 'gmail.read_email',
      server: 'codex_apps',
      output: '[large tool payload omitted (96 KB)]',
    });
  });
});

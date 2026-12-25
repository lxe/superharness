import { describe, expect, it } from 'vitest';
import {
  fetchCodexDaemonItemsForLimit,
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
    expect(res.messages[res.messages.length - 1].role).toBe('assistant');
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
});

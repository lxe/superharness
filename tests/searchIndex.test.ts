import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UnifiedSession } from '../src/shared/types';
import {
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  SearchIndexService,
  parseSearchQuery,
} from '../src/main/services/searchIndex';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-search-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSession(overrides: Partial<UnifiedSession> & { id: string }): UnifiedSession {
  const now = Date.now();
  return {
    nativeId: overrides.id.split(':')[1] ?? overrides.id,
    harness: 'codex',
    harnessGroup: 'codex',
    title: 'Untitled chat',
    preview: '',
    cwd: '/tmp/project',
    projectName: 'project',
    status: 'idle',
    isLive: false,
    isRemote: false,
    createdAt: now - 60_000,
    updatedAt: now,
    tags: [],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('parseSearchQuery', () => {
  it('builds prefix FTS5 queries and safely escapes operators and punctuation', () => {
    const simple = parseSearchQuery('Trump account');
    expect(simple.terms).toEqual(['trump', 'account']);
    expect(simple.ftsAndQuery).toBe('"trump"* AND "account"*');

    const quoted = parseSearchQuery('"Trump account" kids');
    expect(quoted.phrases).toEqual(['trump account']);
    expect(quoted.ftsAndQuery).toBe('"trump account" AND "kids"*');

    const tricky = parseSearchQuery('NOT C++ foo:bar-baz (OR) "unterminated');
    expect(tricky.ftsAndQuery).toBeTruthy();
    // Reserved FTS5 keywords are safely quoted
    expect(tricky.ftsAndQuery).toContain('"not"*');
    expect(tricky.ftsAndQuery).toContain('"or"*');
  });

  it('returns empty results for blank or punctuation-only queries', () => {
    expect(parseSearchQuery('   ').ftsAndQuery).toBeNull();
    expect(parseSearchQuery('---!!!').ftsAndQuery).toBeNull();
  });
});

describe('SearchIndexService', () => {
  it('indexes Codex, Claude, Antigravity, Pi, Grok, and Muse JSONL transcripts and returns highlighted snippets', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'search.sqlite');

    // 1. Codex session whose title does NOT mention Trump, but a later message does
    const codexFile = path.join(dir, 'codex.jsonl');
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-12T07:07:15Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Log in to Gmail using browser mode.' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-12T07:10:00Z',
          payload: {
            type: 'user_message',
            message: 'Also help me open a Trump account for my kids on the IRS portal.',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-12T07:10:05Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Sure, let us check the Form 4547 requirements.' }],
          },
        }),
      ].join('\n') + '\n'
    );

    // 2. Claude session with noise records + real user/assistant turns
    const claudeFile = path.join(dir, 'claude.jsonl');
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'api-request-blob', payload: 'should be skipped completely' }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-11T10:00:00Z',
          message: { role: 'user', content: 'Refactor the Stripe webhook refund calculator.' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-11T10:01:00Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Updated the Stripe idempotency key and refund ledger.' }],
          },
        }),
      ].join('\n') + '\n'
    );

    // 3. Antigravity transcript.jsonl with USER_REQUEST wrapper
    const agyFile = path.join(dir, 'agy.jsonl');
    fs.writeFileSync(
      agyFile,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-10T12:00:00Z',
          content:
            '<USER_REQUEST>\nFix Hyprland Wayland autostart systemd service.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T12:00:30Z',
          content: 'Enabled graphical-session.target user unit for Superharness.',
        }),
      ].join('\n') + '\n'
    );

    // 4. Pi JSONL
    const piFile = path.join(dir, 'pi.jsonl');
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-1', cwd: '/home/lxe' }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-14T22:29:16Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Export LM Studio VP meeting notes to markdown.' }],
          },
        }),
      ].join('\n') + '\n'
    );

    // 5. Grok streamed chunks JSONL
    const grokFile = path.join(dir, 'grok.jsonl');
    fs.writeFileSync(
      grokFile,
      [
        JSON.stringify({ ts: 1700000001000, update: { sessionUpdate: 'user_message_chunk', content: { text: 'Bench' } } }),
        JSON.stringify({ ts: 1700000001010, update: { sessionUpdate: 'user_message_chunk', content: { text: 'mark CUDA ' } } }),
        JSON.stringify({ ts: 1700000001020, update: { sessionUpdate: 'user_message_chunk', content: { text: 'matmul kernels.' } } }),
      ].join('\n') + '\n'
    );

    // 6. Muse JSONL
    const museFile = path.join(dir, 'muse.jsonl');
    fs.writeFileSync(
      museFile,
      [
        JSON.stringify({
          retained_frame: 'tx',
          children: [
            {
              record_json: JSON.stringify({
                payload_type: 'runtime.user_intent.accepted',
                recorded_at: 1700000002000000,
                payload: { text: 'Design a low-latency audio ringbuffer.' },
              }),
            },
          ],
        }),
      ].join('\n') + '\n'
    );

    const sessions: UnifiedSession[] = [
      makeSession({
        id: 'codex:trump-1',
        harness: 'codex',
        harnessGroup: 'codex',
        title: 'Using agent browser headed mode',
        summary: 'Waiting: Amazon KVM order',
        transcriptPath: codexFile,
      }),
      makeSession({
        id: 'claude:stripe-1',
        harness: 'claude-desktop',
        harnessGroup: 'claude',
        title: 'Billing cleanup',
        transcriptPath: claudeFile,
      }),
      makeSession({
        id: 'antigravity:hypr-1',
        harness: 'antigravity',
        harnessGroup: 'antigravity',
        title: 'Desktop autostart',
        transcriptPath: agyFile,
      }),
      makeSession({
        id: 'pi:notes-1',
        harness: 'pi',
        harnessGroup: 'pi',
        title: 'Meeting notes',
        transcriptPath: piFile,
      }),
      makeSession({
        id: 'grok:cuda-1',
        harness: 'grok',
        harnessGroup: 'grok',
        title: 'GPU perf',
        transcriptPath: grokFile,
      }),
      makeSession({
        id: 'muse:audio-1',
        harness: 'muse',
        harnessGroup: 'muse',
        title: 'DSP scratch',
        transcriptPath: museFile,
      }),
    ];

    const idx = new SearchIndexService({ dbPath, manualPump: true });
    idx.noteSessions(sessions);
    await idx.drain();

    // Full-text match for "Trump" finds the Codex thread even though title/summary don't contain it
    const trumpRes = idx.search('Trump');
    expect(trumpRes.hits.map((h) => h.sessionId)).toEqual(['codex:trump-1']);
    expect(trumpRes.hits[0].matchedIn).toBe('transcript');
    expect(trumpRes.hits[0].snippetRole).toBe('user');
    expect(trumpRes.hits[0].snippet).toContain(`${SNIPPET_MARK_START}Trump${SNIPPET_MARK_END}`);

    // Prefix search ("tru") matches immediately while typing
    const prefixRes = idx.search('tru');
    expect(prefixRes.hits.map((h) => h.sessionId)).toEqual(['codex:trump-1']);

    // Cross-turn multi-word query ("Gmail Form 4547") matches via session-level intersection
    const crossTurnRes = idx.search('Gmail 4547');
    expect(crossTurnRes.hits.map((h) => h.sessionId)).toEqual(['codex:trump-1']);

    // Verify every other harness indexed cleanly
    expect(idx.search('idempotency').hits.map((h) => h.sessionId)).toEqual(['claude:stripe-1']);
    expect(idx.search('Hyprland').hits.map((h) => h.sessionId)).toEqual(['antigravity:hypr-1']);
    expect(idx.search('LM Studio').hits.map((h) => h.sessionId)).toEqual(['pi:notes-1']);
    expect(idx.search('matmul').hits.map((h) => h.sessionId)).toEqual(['grok:cuda-1']);
    expect(idx.search('ringbuffer').hits.map((h) => h.sessionId)).toEqual(['muse:audio-1']);

    // Harness filter works
    expect(idx.search('Trump', { harness: 'claude' }).hits).toEqual([]);
    expect(idx.search('Trump', { harness: 'codex' }).hits.map((h) => h.sessionId)).toEqual([
      'codex:trump-1',
    ]);

    idx.close();
  });

  it('incrementally indexes newly appended JSONL bytes and persists across restarts', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'persist.sqlite');
    const codexFile = path.join(dir, 'append.jsonl');

    fs.writeFileSync(
      codexFile,
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T08:00:00Z',
        payload: { type: 'user_message', message: 'First turn about kubernetes pods.' },
      }) + '\n'
    );

    const session = makeSession({
      id: 'codex:append-1',
      title: 'Cluster ops',
      transcriptPath: codexFile,
    });

    const idx1 = new SearchIndexService({ dbPath, manualPump: true });
    idx1.noteSessions([session]);
    await idx1.drain();
    expect(idx1.search('kubernetes').hits.map((h) => h.sessionId)).toEqual(['codex:append-1']);
    expect(idx1.search('valkey').hits).toEqual([]);
    idx1.close();

    // Append a new turn to the same file and reopen the persistent index
    fs.appendFileSync(
      codexFile,
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-12T08:05:00Z',
        payload: { type: 'user_message', message: 'Now switch caching over to Valkey cluster.' },
      }) + '\n'
    );

    const idx2 = new SearchIndexService({ dbPath, manualPump: true });
    idx2.noteSessions([{ ...session, updatedAt: Date.now() + 5000 }]);
    await idx2.drain();

    // Both original turn (loaded from persistent DB) and newly appended turn match
    expect(idx2.search('kubernetes').hits.map((h) => h.sessionId)).toEqual(['codex:append-1']);
    expect(idx2.search('valkey').hits.map((h) => h.sessionId)).toEqual(['codex:append-1']);
    idx2.close();
  });

  it('indexes memory-only/remote transcripts fed via noteTranscript and handles special FTS punctuation safely', async () => {
    const idx = new SearchIndexService({ dbPath: ':memory:', manualPump: true });
    const remoteSession = makeSession({
      id: 'claude:remote-1',
      harness: 'claude-desktop',
      harnessGroup: 'claude',
      title: 'Mac build host',
      hostAddress: '192.168.0.3',
      isRemote: true,
    });
    idx.noteSessions([remoteSession]);
    idx.noteTranscript(
      remoteSession.id,
      [
        {
          id: 'm1',
          role: 'user',
          timestamp: Date.now(),
          blocks: [{ type: 'text', text: 'Sign SuperHarness.ipa with Ad-Hoc provisioning profile.' }],
        },
      ],
      Date.now()
    );

    expect(idx.search('provisioning').hits.map((h) => h.sessionId)).toEqual(['claude:remote-1']);
    // Special chars / unbalanced quotes never throw
    expect(() => idx.search('foo-bar:baz (OR "unclosed')).not.toThrow();
    idx.close();
  });
});

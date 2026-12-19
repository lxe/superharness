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
  makeSnippet,
  termMatchLevel,
} from '../src/main/services/searchIndex';
import { rankSearchResults } from '../src/renderer/utils/sidebarGrouping';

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

  it('ranks title matches first and whole words above partial words', async () => {
    const idx = new SearchIndexService({ dbPath: ':memory:', manualPump: true });
    const now = Date.now();
    const day = 86_400_000;
    const sessions = [
      // Older, but the title says it outright.
      makeSession({ id: 'codex:title-whole', title: 'Fix dictation 500', updatedAt: now - 20 * day }),
      // Title only contains a longer word that starts with the query.
      makeSession({ id: 'codex:title-prefix', title: 'Dictations backlog', updatedAt: now - 1 * day }),
      // Newest, but the word is only in the transcript.
      makeSession({ id: 'codex:transcript-whole', title: 'Misc chat', updatedAt: now }),
      // Transcript only has the longer word.
      makeSession({ id: 'codex:transcript-prefix', title: 'Other chat', updatedAt: now }),
    ];
    idx.noteSessions(sessions);
    const say = (id: string, text: string) =>
      idx.noteTranscript(id, [{ id: 'm', role: 'user', timestamp: now, blocks: [{ type: 'text', text }] }], now);
    say('codex:transcript-whole', 'Why is dictation returning a 500 again?');
    say('codex:transcript-prefix', 'The dictations folder grew large.');

    const ids = idx.search('dictation').hits.map((h) => h.sessionId);
    expect(ids).toEqual([
      'codex:title-whole',
      'codex:title-prefix',
      'codex:transcript-whole',
      'codex:transcript-prefix',
    ]);

    // Text inside a word ("api" in "rapid") ranks below a whole-word transcript hit.
    const idx2 = new SearchIndexService({ dbPath: ':memory:', manualPump: true });
    idx2.noteSessions([
      makeSession({ id: 'codex:rapid', title: 'Rapid prototyping', updatedAt: now }),
      makeSession({ id: 'codex:api', title: 'Some chat', updatedAt: now - 3 * day }),
    ]);
    idx2.noteTranscript(
      'codex:api',
      [{ id: 'm', role: 'user', timestamp: now, blocks: [{ type: 'text', text: 'Serve the phone API over Tailscale.' }] }],
      now
    );
    expect(idx2.search('api').hits.map((h) => h.sessionId)).toEqual(['codex:api', 'codex:rapid']);
    idx.close();
    idx2.close();
  });

  it('matches terms spread across turns without scanning per session', async () => {
    const idx = new SearchIndexService({ dbPath: ':memory:', manualPump: true });
    const now = Date.now();
    const sessions = Array.from({ length: 40 }, (_, i) =>
      makeSession({ id: `codex:s${i}`, title: `Chat ${i}`, updatedAt: now - i * 1000 })
    );
    idx.noteSessions(sessions);
    for (let i = 0; i < 40; i++) {
      idx.noteTranscript(
        `codex:s${i}`,
        [
          { id: 'a', role: 'user', timestamp: now, blocks: [{ type: 'text', text: 'the tailscale node is up' }] },
          { id: 'b', role: 'assistant', timestamp: now, blocks: [{ type: 'text', text: i % 2 ? 'the phone paired' : 'nothing else' }] },
        ],
        now
      );
    }
    const res = idx.search('tailscale phone');
    expect(res.hits).toHaveLength(20);
    for (const h of res.hits) {
      expect(Number(h.sessionId.slice('codex:s'.length)) % 2).toBe(1);
      expect(h.snippet).toContain(SNIPPET_MARK_START);
    }
    idx.close();
  });
});

describe('makeSnippet', () => {
  it('centers on the densest cluster and marks whole words that start with a term', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(20);
    const text = `${filler}Tailscale only. ${filler}The phone reaches the API over Tailscale here. ${filler}`;
    const snip = makeSnippet(text, ['tailscale', 'phone', 'api']);
    expect(snip).toContain(`${SNIPPET_MARK_START}phone${SNIPPET_MARK_END}`);
    expect(snip).toContain(`${SNIPPET_MARK_START}API${SNIPPET_MARK_END}`);
    expect(snip).toContain(`${SNIPPET_MARK_START}Tailscale${SNIPPET_MARK_END}`);
    expect(snip.startsWith('…')).toBe(true);
    expect(snip.endsWith('…')).toBe(true);
    // A prefix term highlights the whole word.
    expect(makeSnippet('Dictations pile up', ['dicta'])).toBe(
      `${SNIPPET_MARK_START}Dictations${SNIPPET_MARK_END} pile up`
    );
    // One-letter terms only mark whole words.
    expect(makeSnippet('the t key', ['t'])).toBe(`the ${SNIPPET_MARK_START}t${SNIPPET_MARK_END} key`);
    // Regex characters in terms are literal.
    expect(() => makeSnippet('a+b (c)', ['a+b', '(c'])).not.toThrow();
  });
});

describe('termMatchLevel', () => {
  it('tells whole words from word starts and text inside words', () => {
    expect(termMatchLevel('fix dictation 500', 'dictation')).toBe(3);
    expect(termMatchLevel('dictations backlog', 'dictation')).toBe(2);
    expect(termMatchLevel('rapid prototyping', 'api')).toBe(1);
    expect(termMatchLevel('rapid api', 'api')).toBe(3);
    expect(termMatchLevel('nothing', 'api')).toBe(0);
  });
});

describe('rankSearchResults', () => {
  it('orders by score, lifts parents by their best child, then newest unscored', () => {
    const now = Date.now();
    const a = makeSession({ id: 'a', updatedAt: now - 3000 });
    const b = makeSession({ id: 'b', updatedAt: now - 2000 });
    const c = makeSession({ id: 'c', updatedAt: now - 1000 });
    const d = makeSession({ id: 'd', updatedAt: now });
    const child = makeSession({ id: 'b-child', updatedAt: now });
    const hits = new Map([
      ['a', { score: 500 }],
      ['b-child', { score: 1000 }],
      ['c', { score: 200 }],
    ]);
    const ranked = rankSearchResults([a, b, c, d], hits, new Map([['b', [child]]]));
    expect(ranked.map((s) => s.id)).toEqual(['b', 'a', 'c', 'd']);
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { UnifiedMessage, UnifiedSession } from '../src/shared/types';
import {
  detectPlainTextNeedsReply,
  extractSyntheticPlainTextQuestion,
  PLAIN_TEXT_WAITING_READ_GRACE_MS,
  PLAIN_TEXT_WAITING_RECENCY_MS,
  resolvePlainTextWaitingStatus,
  stripNonProseForQuestionCheck,
} from '../src/main/utils/needsReply';
import { HarnessRegistry } from '../src/main/adapters/registry';
import { createDisabledDetection, type HarnessDriver } from '../src/main/adapters/types';
import type { ConfigStore } from '../src/main/store/configStore';

function msg(
  role: 'user' | 'assistant',
  text: string,
  extra: Partial<UnifiedMessage> = {}
): UnifiedMessage {
  return {
    id: `${role}-${Math.random()}`,
    role,
    timestamp: 1000,
    blocks: [{ type: 'text', text }],
    ...extra,
  };
}

describe('detectPlainTextNeedsReply', () => {
  it('detects direct questions and explicit confirmation prompts at the end of assistant turns', () => {
    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Check the repo history.'),
        msg(
          'assistant',
          'Do you want it removed or kept? And should the 11.8 MB binary be purged from git history, which means rewriting `main`?'
        ),
      ]).needsReply
    ).toBe(true);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'What are my options?'),
        msg('assistant', 'Want me to implement (1), (2), or both?'),
      ]).needsReply
    ).toBe(true);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Archive those test sessions.'),
        msg(
          'assistant',
          "Could you send a screenshot of the ones you mean? I'll archive them right after."
        ),
      ]).needsReply
    ).toBe(true);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Deploy it.'),
        msg('assistant', 'Ready to push the migration. Let me know which option you prefer before I proceed.'),
      ]).needsReply
    ).toBe(true);
  });

  it('ignores generic idle closers, URLs/code with ?, rhetorical mid-turn headers, and user-last turns', () => {
    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Ping'),
        msg('assistant', 'I can read your message, so this session is working. What would you like me to do?'),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Test'),
        msg('assistant', 'Everything is working. What should I work on?'),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Ship it'),
        msg('assistant', 'All tests pass and the release is live. Is there anything else you would like me to help with?'),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Check URL'),
        msg('assistant', 'Verified `?card=checked` and https://example.com/api?lite=1 return 200 OK.'),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Tests?'),
        msg(
          'assistant',
          '**Should we run the database-backed tests?** I gave the supervisor the commands for their own throwaway Postgres container. I also warned them that without it, those tests skip and the run still passes.'
        ),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Check EDD'),
        msg(
          'assistant',
          '**Your next certification is due to become available on December 6.** No action is required today.\n\n<oai-mem-citation>\nMEMORY.md:90-100\n</oai-mem-citation>'
        ),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('user', 'Explain phoneuse'),
        msg(
          'assistant',
          'That’s different from `agent-browser`, which is a mobile-sized browser running on this computer. I can also control the actual browser on your iPhone using the `phoneuse` skill.'
        ),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('assistant', 'Should I push?'),
        msg('user', 'Yes, go ahead.'),
      ]).needsReply
    ).toBe(false);

    expect(
      detectPlainTextNeedsReply([
        msg('assistant', 'Should I push?', { streaming: true }),
      ]).needsReply
    ).toBe(false);
  });

  it('strips fenced code, inline code, and query-string URLs cleanly', () => {
    const cleaned = stripNonProseForQuestionCheck(
      'See ```ts\nconst ok = a ? b : c;\n``` and `foo?bar` and https://a.b/c?x=1.'
    );
    expect(cleaned).not.toContain('?');
  });

  it('detects unanswered question blocks and ignores answered ones', () => {
    expect(
      detectPlainTextNeedsReply([
        {
          id: 'a1',
          role: 'assistant',
          timestamp: 1000,
          blocks: [
            {
              type: 'question',
              questions: [{ question: 'Pick one?', options: ['A', 'B'] }],
              answered: false,
            },
          ],
        },
      ]).needsReply
    ).toBe(true);

    expect(
      detectPlainTextNeedsReply([
        {
          id: 'a2',
          role: 'assistant',
          timestamp: 1000,
          blocks: [
            {
              type: 'question',
              questions: [{ question: 'Pick one?', options: ['A', 'B'], answer: 'A' }],
              answered: true,
            },
          ],
        },
      ]).needsReply
    ).toBe(false);
  });
});

describe('resolvePlainTextWaitingStatus', () => {
  const now = 1_800_000_000_000;
  const recent = now - 60_000;

  it('promotes idle sessions strictly from fresh verified transcript inspection, never noisy Waiting: summaries', () => {
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: recent,
        now,
        heuristic: { updatedAt: recent, waiting: true },
      })
    ).toBe('waiting_input');

    // Stale or hallucinated "Waiting: ..." summaries in summaries.json must never trigger a ? badge.
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: recent,
        now,
        summaryEntry: { text: 'Waiting: no new messages yet', updatedAt: recent },
      })
    ).toBe('idle');

    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: recent,
        now,
        summaryEntry: { text: 'Waiting: confirm whether card design tweaks match', updatedAt: recent },
        heuristic: { updatedAt: recent, waiting: false },
      })
    ).toBe('idle');
  });

  it('ignores stale waiting signals after newer activity and ignores threads older than the recency window', () => {
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: recent,
        now,
        summaryEntry: { text: 'Waiting: approval', updatedAt: recent - 10_000 },
        heuristic: { updatedAt: recent - 10_000, waiting: true },
      })
    ).toBe('idle');

    const old = now - PLAIN_TEXT_WAITING_RECENCY_MS - 60_000;
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: old,
        now,
        unread: true,
        heuristic: { updatedAt: old, waiting: true },
      })
    ).toBe('idle');

    // Read threads older than the grace window drop inferred waiting_input (user saw it and moved on),
    // while unread threads within 24h or freshly-read threads within the grace window keep it.
    const twoHoursAgo = now - PLAIN_TEXT_WAITING_READ_GRACE_MS - 90 * 60_000;
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: twoHoursAgo,
        now,
        unread: false,
        heuristic: { updatedAt: twoHoursAgo, waiting: true },
      })
    ).toBe('idle');
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: twoHoursAgo,
        now,
        unread: true,
        heuristic: { updatedAt: twoHoursAgo, waiting: true },
      })
    ).toBe('waiting_input');
    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'idle',
        updatedAt: recent,
        now,
        unread: false,
        heuristic: { updatedAt: recent, waiting: true },
      })
    ).toBe('waiting_input');

    expect(
      resolvePlainTextWaitingStatus({
        rawStatus: 'running',
        updatedAt: recent,
        now,
        summaryEntry: { text: 'Waiting: approval', updatedAt: recent },
      })
    ).toBe('running');
  });
});

describe('extractSyntheticPlainTextQuestion', () => {
  it('synthesizes Yes/No cards for unambiguous binary confirmation prompts, preserving inline code text', () => {
    const planWithBinaryConfirm = [
      '1. Support `--username` on login.',
      '2. Clean up stream on verify finish.',
      '3. Fix `login --url` redirect wait & clarify `SKILL.md`.',
      '',
      'Want me to implement those 3 fixes now and push them to `lxe/agent-browser-tools`?',
    ].join('\n');

    const block = extractSyntheticPlainTextQuestion([msg('assistant', planWithBinaryConfirm)]);
    expect(block).toEqual({
      type: 'question',
      questions: [
        {
          question: 'Want me to implement those 3 fixes now and push them to lxe/agent-browser-tools?',
          options: ['Yes', 'No'],
        },
      ],
      answered: false,
      inferred: true,
    });

    expect(
      extractSyntheticPlainTextQuestion([
        msg('assistant', 'Please confirm: proceed with **Remove from Mac** now?'),
      ])
    ).toMatchObject({
      type: 'question',
      inferred: true,
      questions: [{ question: 'Please confirm: proceed with Remove from Mac now?', options: ['Yes', 'No'] }],
    });

    expect(
      extractSyntheticPlainTextQuestion([msg('assistant', 'Should I restart the daemon and run the full test suite?')])
    ).toMatchObject({
      type: 'question',
      inferred: true,
      questions: [{ options: ['Yes', 'No'] }],
    });
  });

  it('synthesizes choice cards for explicit 2–4 item labeled option lists followed by a choice prompt', () => {
    const numberedChoice = [
      'I can handle this two ways:',
      '1. **Keep local cache** — faster startup, uses ~40 MB on disk.',
      '2. **Stream on demand** — zero disk usage, slightly slower cold open.',
      '',
      'Which approach do you prefer?',
    ].join('\n');

    expect(extractSyntheticPlainTextQuestion([msg('assistant', numberedChoice)])).toEqual({
      type: 'question',
      questions: [
        {
          question: 'Which approach do you prefer?',
          options: ['Keep local cache', 'Stream on demand'],
        },
      ],
      answered: false,
      inferred: true,
    });

    const letteredChoice = [
      'A) Ship Desktop v0.1.13 now',
      'B) Wait for the iOS OTA pass first',
      'C) Skip release and keep on main',
      '',
      'Which option should I go with?',
    ].join('\n');

    expect(extractSyntheticPlainTextQuestion([msg('assistant', letteredChoice)])?.questions[0]?.options).toEqual([
      'Ship Desktop v0.1.13 now',
      'Wait for the iOS OTA pass first',
      'Skip release and keep on main',
    ]);
  });

  it('strictly returns null for A-or-B prose, open-ended WH questions, generic closers, streaming turns, and native question blocks', () => {
    // A-or-B without labeled options must NEVER produce a nonsensical Yes/No card
    expect(
      extractSyntheticPlainTextQuestion([msg('assistant', 'Should I use Redis or Postgres for the session store?')])
    ).toBeNull();
    expect(
      extractSyntheticPlainTextQuestion([
        msg('assistant', 'Did you mean unfollow the remaining 26 accounts, or keep following them?'),
      ])
    ).toBeNull();

    // Word "optionally" must NOT false-match "option a" and scrape unrelated preceding bullets while dropping an inline "or ..." choice
    const optionallyPrompt = [
      '**Biggest Next Opportunity Still on the Table**',
      '- **DFlash2 candidate_selector Markov walk** (quantized to INT4/INT8)',
      '- **DFlash2 CUDA graph capture** (~85 host launches/step -> 1 graph replay)',
      '',
      'Want me to wire up the DFlash2 `candidate_selector` (loading optionally from `~/ai/qwen4/Qwen4-35B-A3B-Dflash2` in INT4/INT8) next, or commit and release these gains as `v0.1.1` first?',
    ].join('\n');
    expect(extractSyntheticPlainTextQuestion([msg('assistant', optionallyPrompt)])).toBeNull();

    // Open-ended WH questions stay badge/push-only without a card
    expect(extractSyntheticPlainTextQuestion([msg('assistant', 'What hostname should I use for your March box?')])).toBeNull();
    expect(extractSyntheticPlainTextQuestion([msg('assistant', 'What 5-digit ZIP code should I enter?')])).toBeNull();

    // Generic idle closers
    expect(extractSyntheticPlainTextQuestion([msg('assistant', 'Done! Anything else you want me to help with?')])).toBeNull();

    // Mid-stream assistant turn
    expect(
      extractSyntheticPlainTextQuestion([msg('assistant', 'Want me to push this now?', { streaming: true })])
    ).toBeNull();

    // Already carries a native harness question block
    expect(
      extractSyntheticPlainTextQuestion([
        {
          id: 'a-native',
          role: 'assistant',
          timestamp: 1000,
          blocks: [
            { type: 'text', text: 'Want me to push this now?' },
            { type: 'question', questions: [{ question: 'Push?', options: ['Push', 'Hold'] }], answered: false },
          ],
        },
      ])
    ).toBeNull();
  });

  it('HarnessRegistry.getTranscript attaches synthetic question cards on recent idle turns without mutating cache', async () => {
    const now = Date.now();
    let isWorking = false;
    let sessionUpdatedAt = now - 5_000;
    let transcriptMessages: UnifiedMessage[] = [
      msg('assistant', 'Want me to push those 3 fixes now?', { id: 'a1', timestamp: now - 5_000 }),
    ];

    const sample: UnifiedSession = {
      id: 'antigravity:test-q',
      nativeId: 'test-q',
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title: 'Test Q',
      preview: 'Want me to push?',
      cwd: '/tmp',
      projectName: 'tmp',
      status: 'idle',
      isLive: false,
      isRemote: false,
      createdAt: now - 60_000,
      updatedAt: sessionUpdatedAt,
      pinned: false,
      folderId: null,
      tags: [],
      hidden: false,
      dispatchMode: 'antigravity-acp',
    };

    const driver: HarnessDriver = {
      id: 'antigravity',
      displayName: 'Antigravity',
      detect: vi.fn(async () => ({
        detection: { ...createDisabledDetection('antigravity', 'Antigravity'), installed: true },
        sessions: [{ ...sample, updatedAt: sessionUpdatedAt }],
      })),
      getTranscriptFingerprint: vi.fn(async () => `fp-${isWorking}-${transcriptMessages.length}-${sessionUpdatedAt}`),
      loadTranscript: vi.fn(async () => ({
        sessionId: sample.id,
        messages: transcriptMessages,
        totalCount: transcriptMessages.length,
        hasMore: false,
        sourceMtimeMs: sessionUpdatedAt,
        liveActivity: { isWorking },
      })),
      getGlobalWatchDirs: () => [],
      getSessionWatchFiles: () => [],
      sendMessage: async () => ({ ok: true }),
      startSession: async () => ({ ok: true }),
      controlDaemon: async () => ({ ok: true }),
      archiveSession: async () => null,
    };

    const fakeStore = {
      getMasterNativeIds: () => new Set<string>(),
      markRead: () => false,
      getReadMark: () => 0,
      getState: () => ({
        version: 1,
        folders: [],
        overrides: {},
        masterMessages: [],
        settings: {
          maxSessionsPerHarness: 50,
          showArchived: false,
          showHidden: false,
          enabledHarnesses: { antigravity: true },
          master: { harness: 'claude', cwd: '/tmp', model: '' },
          sidebarGroupBy: 'native',
          pollIntervalMs: 5000,
          defaultNewSessionCwd: '/tmp',
          apps: {},
        },
      }),
    } as unknown as ConfigStore;

    const registry = new HarnessRegistry(fakeStore, [driver]);
    await registry.discover();

    // 1. Recent finished plain-text confirmation -> appends inferred Yes/No question block without mutating source array
    const tr1 = await registry.getTranscript(sample.id, 20);
    expect(tr1.messages[0].blocks.map((b) => b.type)).toEqual(['text', 'question']);
    expect(tr1.messages[0].blocks[1]).toMatchObject({ type: 'question', inferred: true, answered: false });
    expect(transcriptMessages[0].blocks).toHaveLength(1);

    // 2. While actively working -> never appends a synthetic card
    isWorking = true;
    const trBusy = await registry.getTranscript(sample.id, 20);
    expect(trBusy.messages[0].blocks.map((b) => b.type)).toEqual(['text']);

    // 3. Once the user replies -> synthetic card disappears cleanly
    isWorking = false;
    transcriptMessages = [...transcriptMessages, msg('user', 'Yes.', { id: 'u2', timestamp: now })];
    const trAfterReply = await registry.getTranscript(sample.id, 20);
    expect(trAfterReply.messages[0].blocks.map((b) => b.type)).toEqual(['text']);
    expect(trAfterReply.messages[1].role).toBe('user');

    // 4. Stale >24h session -> does not sprout a synthetic card
    sessionUpdatedAt = now - PLAIN_TEXT_WAITING_RECENCY_MS - 60_000;
    transcriptMessages = [
      msg('assistant', 'Want me to push those 3 fixes now?', { id: 'a-old', timestamp: sessionUpdatedAt }),
    ];
    await registry.discover({ force: true });
    const trOld = await registry.getTranscript(sample.id, 20);
    expect(trOld.messages[0].blocks.map((b) => b.type)).toEqual(['text']);
  });
});

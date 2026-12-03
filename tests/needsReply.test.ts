import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '../src/shared/types';
import {
  detectPlainTextNeedsReply,
  PLAIN_TEXT_WAITING_READ_GRACE_MS,
  PLAIN_TEXT_WAITING_RECENCY_MS,
  resolvePlainTextWaitingStatus,
  stripNonProseForQuestionCheck,
} from '../src/main/utils/needsReply';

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

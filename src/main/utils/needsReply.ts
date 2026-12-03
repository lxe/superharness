import type { SessionStatus, UnifiedBlock, UnifiedMessage } from '../../shared/types';
import { isInjectedText } from './lastUserText';

export interface PlainTextReplyDetection {
  needsReply: boolean;
  questionPreview?: string;
}

export interface PlainTextWaitingRecord {
  updatedAt: number;
  waiting: boolean;
}

export interface SummaryStatusHint {
  text: string;
  updatedAt: number;
}

/**
 * Maximum age for inferring `waiting_input` on an unread finished plain-text turn.
 */
export const PLAIN_TEXT_WAITING_RECENCY_MS = 24 * 60 * 60 * 1000;

/**
 * Once a user has already read a finished plain-text turn without replying, keep the
 * inferred `waiting_input` indicator only briefly so ignored questions from hours ago
 * do not leave stale `?` badges in the session list.
 */
export const PLAIN_TEXT_WAITING_READ_GRACE_MS = 30 * 60 * 1000;

const GENERIC_CLOSER_PATTERNS: RegExp[] = [
  /^(?:is there )?anything else\b/i,
  /\banything else (?:you(?:'d| would)? like|i can help|for me to|you need)\b/i,
  /\b(?:need|want) anything else\b/i,
  /^what (?:(?:would you like|do you want)(?: me)? to|should (?:i|we)) (?:do|work on|tackle|look at|build)(?:\s+next)?\??$/i,
  /^how (?:can|may) i help\b/i,
  /^let me know if (?:you )?(?:need|want|have) (?:anything|any other|more|further)\b/i,
  /^feel free to (?:ask|reach out|let me know)\b/i,
  /^(?:ready when you are|standing by|just let me know)\b/i,
];

const EXPLICIT_BLOCKING_PROMPT =
  /\b(?:please confirm|confirm before i|let me know which|which (?:one|option|approach|direction) (?:you(?:'d| would)? )?(?:prefer|want|like)|reply with\b|waiting for your (?:confirmation|approval|choice|reply|input|decision)|before i (?:proceed|continue|run|push|delete|deploy|commit|apply)|once you (?:confirm|approve|decide|let me know)|your call\b)/i;

const SHORT_FOLLOWUP_AFTER_QUESTION =
  /\b(?:let me know|reply|confirm|tell me|your call|i(?:'ll| will) (?:wait|hold off|proceed|do|archive|apply|push|run|update|remove|keep)|otherwise\b|if you(?:'d| would)? rather|just say)\b/i;

/** Strips fenced code, inline code, XML citation tags, and URLs so non-prose never looks like a question. */
export function stripNonProseForQuestionCheck(raw: string): string {
  return raw
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ');
}

function cleanLineForQuestion(line: string): string {
  return line
    .replace(/^\s*(?:>+\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/^[*_~#]+\s*/, '')
    .replace(/[*_~]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSentences(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const out: string[] = [];
  for (const rawLine of normalized.split('\n')) {
    const cleaned = cleanLineForQuestion(rawLine);
    if (!cleaned) continue;
    const parts = cleaned
      .split(/(?<=[.!?]["')\]”’]*)\s+(?=[A-Z0-9"'(“‘])/)
      .map((p) => p.trim())
      .filter(Boolean);
    out.push(...parts);
  }
  return out;
}

function endsWithQuestionMark(sentence: string): boolean {
  return /\?["')\]”’*_~]*$/.test(sentence.trim());
}

export function isGenericIdleCloser(sentence: string): boolean {
  const s = sentence.replace(/^[*_~"'“‘(]+|[*_~"'”’)]+$/g, '').trim();
  if (!s) return true;
  return GENERIC_CLOSER_PATTERNS.some((re) => re.test(s));
}

function hasUnansweredQuestionBlock(blocks: ReadonlyArray<UnifiedBlock>): boolean {
  return blocks.some(
    (b) =>
      b.type === 'question' &&
      !b.answered &&
      !b.questions.some((q) => Boolean(q.answer))
  );
}

/**
 * Inspects a finished transcript to tell whether the assistant's final plain-text turn
 * is directly asking the user for a decision, confirmation, or missing input.
 */
export function detectPlainTextNeedsReply(
  messages: ReadonlyArray<Pick<UnifiedMessage, 'role' | 'blocks' | 'streaming'>>
): PlainTextReplyDetection {
  if (!messages || messages.length === 0) return { needsReply: false };
  const last = [...messages].reverse().find((m) => m.role === 'user' || m.role === 'assistant');
  if (!last || last.role !== 'assistant' || last.streaming) {
    return { needsReply: false };
  }
  if (hasUnansweredQuestionBlock(last.blocks)) {
    const qBlock = [...last.blocks]
      .reverse()
      .find((b): b is Extract<UnifiedBlock, { type: 'question' }> => b.type === 'question');
    return {
      needsReply: true,
      questionPreview: qBlock?.questions[0]?.question,
    };
  }

  const rawText = last.blocks
    .filter(
      (b): b is Extract<UnifiedBlock, { type: 'text' }> =>
        b.type === 'text' && typeof b.text === 'string' && !isInjectedText(b.text)
    )
    .map((b) => b.text)
    .join('\n\n')
    .trim();

  if (!rawText) return { needsReply: false };

  const prose = stripNonProseForQuestionCheck(rawText).trim();
  if (!prose) return { needsReply: false };

  const sentences = splitSentences(prose);
  if (sentences.length === 0) return { needsReply: false };

  const lastSentence = sentences[sentences.length - 1]!;
  if (isGenericIdleCloser(lastSentence)) {
    return { needsReply: false };
  }

  // Case 1: The final sentence directly asks a concrete question.
  if (endsWithQuestionMark(lastSentence) && lastSentence.length >= 6) {
    return { needsReply: true, questionPreview: lastSentence.slice(0, 140) };
  }

  // Case 2: Penultimate sentence asks a direct question followed by one short clarification/nudge
  // (e.g. "Could you send a screenshot? I'll archive them right after.").
  if (sentences.length >= 2) {
    const prevSentence = sentences[sentences.length - 2]!;
    if (
      endsWithQuestionMark(prevSentence) &&
      prevSentence.length >= 6 &&
      !isGenericIdleCloser(prevSentence) &&
      lastSentence.length <= 130 &&
      SHORT_FOLLOWUP_AFTER_QUESTION.test(lastSentence)
    ) {
      return { needsReply: true, questionPreview: prevSentence.slice(0, 140) };
    }
  }

  // Case 3: Explicit blocking confirmation/choice prompt without a question mark.
  if (lastSentence.length <= 180 && EXPLICIT_BLOCKING_PROMPT.test(lastSentence)) {
    return { needsReply: true, questionPreview: lastSentence.slice(0, 140) };
  }

  return { needsReply: false };
}

export function summarySignalsWaiting(summary: string | undefined): boolean {
  return Boolean(summary && /^waiting:\s/i.test(summary.trim()));
}

export function summarySignalsDone(summary: string | undefined): boolean {
  return Boolean(summary && /^done:\s/i.test(summary.trim()));
}

/**
 * Resolves whether an `idle` session should be promoted to `waiting_input` based strictly
 * on verified transcript inspection (`detectPlainTextNeedsReply` on the session's actual
 * final assistant message).
 *
 * Intentionally does NOT promote from `summaries.json` `"Waiting: ..."` strings: LLM
 * list summaries frequently emit `"Waiting: "` on empty/idle or completed threads.
 */
export function resolvePlainTextWaitingStatus(opts: {
  rawStatus: SessionStatus;
  updatedAt: number;
  now?: number;
  recencyWindowMs?: number;
  readGraceMs?: number;
  unread?: boolean;
  summaryEntry?: SummaryStatusHint;
  heuristic?: PlainTextWaitingRecord;
}): SessionStatus {
  if (opts.rawStatus !== 'idle') return opts.rawStatus;
  const now = opts.now ?? Date.now();
  const windowMs = opts.recencyWindowMs ?? PLAIN_TEXT_WAITING_RECENCY_MS;
  const ageMs = now - opts.updatedAt;
  if (!opts.updatedAt || ageMs > windowMs) return 'idle';
  const readGraceMs = opts.readGraceMs ?? PLAIN_TEXT_WAITING_READ_GRACE_MS;
  if (opts.unread === false && ageMs > readGraceMs) return 'idle';

  const heuristicFresh =
    opts.heuristic !== undefined && opts.heuristic.updatedAt >= opts.updatedAt - 2000;
  if (heuristicFresh && opts.heuristic!.waiting) {
    return 'waiting_input';
  }

  return 'idle';
}

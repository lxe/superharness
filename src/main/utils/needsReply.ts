import type { SessionStatus, UnifiedBlock, UnifiedMessage } from '../../shared/types';
import { isInjectedText } from './lastUserText';

export interface PlainTextReplyDetection {
  needsReply: boolean;
  questionPreview?: string;
}

export type SynthesizedQuestionBlock = Extract<UnifiedBlock, { type: 'question' }>;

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

const BINARY_CONFIRM_OPENER =
  /^(?:(?:so|now|okay|ok|alright|well|then|next)[,:]?\s+)?(?:(?:please\s+)?confirm[:,]?\s+|(?:do you )?want(?: me)? to|would you like(?: me)? to|should (?:i|we)|shall (?:i|we)|can (?:i|we)|may (?:i|we)|are you (?:ready|okay|ok|good|fine) (?:for me to|with|to)|ready (?:for me )?to|go ahead and|proceed with|sound good\??$|looks? good\??$|does that (?:look|sound|work) (?:good|ok|okay|right)\b)/i;

const OPEN_WH_OPENER = /^(?:(?:so|now|okay|ok|alright|well|then|next)[,:]?\s+)?(?:what|which|who|where|when|why|how)\b/i;

const EXPLICIT_CHOICE_PROMPT =
  /\b(?:which\s+(?:one|option|approach|path|direction|variant|way|fix|version|model|setup|strategy)\b|which\b|prefer\b|pick\b|choose\b|go with\b|option\s*[a-d1-4]\b|like best\b|would you rather\b|either\b)/i;

/** Formats prose for human-readable question display: strips code fences/citations but preserves inline code text cleanly. */
function formatProseForDisplay(raw: string): string {
  return raw
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1');
}

function cleanOptionLabel(raw: string): string {
  const boldLead = raw.match(/^\*\*([^*]{2,72})\*\*/);
  const candidate = boldLead ? boldLead[1] : raw;
  const cleaned = candidate
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  // Trim trailing explanation after em-dash, en-dash, or colon when label is long
  const head = cleaned.split(/\s+[—–-]\s+|:\s+/)[0]?.trim() ?? cleaned;
  const label = (cleaned.length > 64 && head.length >= 3 ? head : cleaned).replace(/[:.,;]+$/, '').trim();
  return label;
}

/**
 * Extracts 2–4 concise labeled choices immediately preceding a choice-asking final question
 * (numbered `1.`/`2.`, lettered `A)`/`B)`, or bold bulleted `- **Option**`).
 */
function extractPrecedingChoiceOptions(rawText: string): string[] | null {
  const lines = rawText
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  // Drop trailing blank lines and the final question paragraph itself
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  while (end >= 0 && lines[end].trim() && !/^\s*(?:[-*+]|\d+[.)]|[A-Da-d][.)])\s+/.test(lines[end])) {
    end -= 1;
  }
  while (end >= 0 && !lines[end].trim()) end -= 1;
  if (end < 1) return null;

  type ListKind = 'num' | 'alpha' | 'bold-bullet';
  const matchItem = (line: string): { kind: ListKind; raw: string } | null => {
    const trimmed = line.trim();
    const num = trimmed.match(/^(?:\*\*)?(?:Option\s+)?(\d+)[.)](?:\*\*)?\s+(.+)$/i);
    if (num) return { kind: 'num', raw: num[2] };
    const alpha = trimmed.match(/^(?:\*\*)?(?:Option\s+)?([A-Da-d])[.)](?:\*\*)?\s+(.+)$/);
    if (alpha) return { kind: 'alpha', raw: alpha[2] };
    const boldBullet = trimmed.match(/^[-*+]\s+(\*\*[^*]{2,72}\*\*.*)$/);
    if (boldBullet) return { kind: 'bold-bullet', raw: boldBullet[1] };
    return null;
  };

  // Scan upward over the contiguous list block right above the final question
  const collected: Array<{ kind: ListKind; raw: string }> = [];
  let expectedKind: ListKind | null = null;
  for (let i = end; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) {
      if (collected.length > 0) continue;
      break;
    }
    // Allow indented sub-bullets / continuation lines inside a list item
    if (/^\s{2,}/.test(line) && collected.length > 0) continue;
    const item = matchItem(line);
    if (!item) {
      if (collected.length > 0) break;
      return null;
    }
    if (!expectedKind) expectedKind = item.kind;
    if (item.kind !== expectedKind) break;
    collected.unshift(item);
    if (collected.length > 4) return null;
  }

  if (collected.length < 2 || collected.length > 4) return null;
  const labels = collected.map((c) => cleanOptionLabel(c.raw));
  if (labels.some((l) => l.length < 2 || l.length > 80)) return null;
  if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) return null;
  return labels;
}

/**
 * Conservatively synthesizes a standard `UnifiedBlock` of `type: 'question'` from a finished
 * plain-text assistant turn when the options are unambiguous:
 *  1. Binary Yes / No confirmation questions (e.g. "Want me to implement those 3 fixes now and push?"),
 *     strictly excluding "A or B" and open WH-questions.
 *  2. Explicit 2–4 item labeled option lists directly followed by a choice-asking question.
 *
 * Returns `null` for open-ended questions, streaming turns, or turns that already carry a native
 * harness `question` block so false positives never degrade the conversation UX.
 */
export function extractSyntheticPlainTextQuestion(
  messages: ReadonlyArray<Pick<UnifiedMessage, 'role' | 'blocks' | 'streaming'>>
): SynthesizedQuestionBlock | null {
  if (!messages || messages.length === 0) return null;
  const last = [...messages].reverse().find((m) => m.role === 'user' || m.role === 'assistant');
  if (!last || last.role !== 'assistant' || last.streaming) return null;
  // Never synthesize when the harness already emitted a structured question block (answered or unanswered).
  if (last.blocks.some((b) => b.type === 'question')) return null;

  const detected = detectPlainTextNeedsReply(messages);
  if (!detected.needsReply) return null;

  const rawText = last.blocks
    .filter(
      (b): b is Extract<UnifiedBlock, { type: 'text' }> =>
        b.type === 'text' && typeof b.text === 'string' && !isInjectedText(b.text)
    )
    .map((b) => b.text)
    .join('\n\n')
    .trim();
  if (!rawText) return null;

  const displayProse = formatProseForDisplay(rawText).trim();
  const displaySentences = splitSentences(displayProse);
  if (displaySentences.length === 0) return null;

  const lastDisplay = displaySentences[displaySentences.length - 1]!;
  const questionSentence = endsWithQuestionMark(lastDisplay)
    ? lastDisplay
    : displaySentences.length >= 2 && endsWithQuestionMark(displaySentences[displaySentences.length - 2]!)
      ? displaySentences[displaySentences.length - 2]!
      : lastDisplay;

  const question = questionSentence.trim().slice(0, 220);
  if (question.length < 6) return null;

  // Rule 1: Explicit choice prompt paired with 2–4 preceding labeled options.
  if (EXPLICIT_CHOICE_PROMPT.test(question)) {
    const options = extractPrecedingChoiceOptions(rawText);
    if (options) {
      return {
        type: 'question',
        questions: [{ question, options }],
        answered: false,
        inferred: true,
      };
    }
  }

  // Rule 2: Unambiguous binary Yes / No confirmation question (strictly no WH-openers and no A-or-B alternatives).
  const hasAlternativeOr = /\bor\b/i.test(question) && !/\b(?:yes\s+or\s+no|or\s+not)\b/i.test(question);
  if (
    endsWithQuestionMark(question) &&
    !OPEN_WH_OPENER.test(question) &&
    !hasAlternativeOr &&
    !EXPLICIT_CHOICE_PROMPT.test(question) &&
    BINARY_CONFIRM_OPENER.test(question)
  ) {
    return {
      type: 'question',
      questions: [{ question, options: ['Yes', 'No'] }],
      answered: false,
      inferred: true,
    };
  }

  return null;
}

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

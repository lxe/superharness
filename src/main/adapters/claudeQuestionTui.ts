import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionTranscriptResult, UnifiedBlock } from '../../shared/types';

const execFileAsync = promisify(execFile);

export type QuestionBlock = Extract<UnifiedBlock, { type: 'question' }>;
export type QuestionItem = QuestionBlock['questions'][number];

export type ResolvedQuestionChoice =
  | { kind: 'option'; index: number; label: string }
  | { kind: 'multi'; indices: number[]; labels: string[]; customText?: string }
  | { kind: 'custom'; text: string };

export interface ParsedTmuxQuestion {
  mode: 'picker' | 'review';
  /** Optional header / tab bar summary parsed from the picker UI. */
  header?: string;
  /** Stable signature of the active picker screen (changes when tab, options, or checkboxes change). */
  signature: string;
  /** Question payload ready to synthesize into the transcript for Desktop & iOS UI. */
  question: QuestionItem;
  /** 0-based index of the currently focused option row (`❯`). */
  focusedIndex: number;
  /** 0-based indices of options currently checked (`[✔]` / `[x]`) in multi-select mode. */
  checkedIndices: number[];
  /** Index of the "Type something" row (typically `question.options.length`). */
  customRowIndex: number;
  /** True when multi-select displays a dedicated unnumbered "Submit" row below "Type something". */
  hasSubmitRow: boolean;
  /** Row index of the dedicated "Submit" row when `hasSubmitRow` is true. */
  submitRowIndex: number;
}

const REMOTE_PATH = 'export PATH=/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH;';

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function normalizeLabel(s: string): string {
  return s.replace(/\s*\(recommended\)\s*$/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Returns the trailing unanswered `question` block from a transcript, if Claude is
 * currently waiting on an `AskUserQuestion` prompt.
 */
export function extractPendingQuestionBlock(
  transcript: SessionTranscriptResult | null | undefined
): QuestionBlock | null {
  if (!transcript || transcript.messages.length === 0) return null;
  const lastMsg = transcript.messages[transcript.messages.length - 1];
  if (!lastMsg || lastMsg.role !== 'assistant') return null;
  for (let i = lastMsg.blocks.length - 1; i >= 0; i--) {
    const b = lastMsg.blocks[i];
    if (b.type === 'question') {
      const answered = Boolean(b.answered) || b.questions.some((q) => Boolean(q.answer));
      return answered ? null : b;
    }
  }
  return null;
}

/**
 * Matches a single answer string against a question's predefined option labels.
 * Supports multi-select comma-separated picks (`multiSelect: true`) as well as single-select.
 */
export function matchOptionChoice(q: QuestionItem, rawAnswer: string): ResolvedQuestionChoice {
  const answer = rawAnswer.trim();
  if (q.multiSelect && q.options.length > 0) {
    // Match known option labels longest-first so labels containing commas still match cleanly.
    const remaining: string[] = [];
    const matchedIndices = new Set<number>();
    const indexedOpts = q.options.map((label, index) => ({
      index,
      label,
      norm: normalizeLabel(label),
    }));
    const byLengthDesc = [...indexedOpts].sort((a, b) => b.label.length - a.label.length);
    let working = answer;
    for (const opt of byLengthDesc) {
      if (!opt.label.trim()) continue;
      const exactRe = new RegExp(`(^|,\\s*)${escapeRegExp(opt.label.trim())}(?=\\s*,|$)`, 'i');
      if (exactRe.test(working)) {
        matchedIndices.add(opt.index);
        working = working.replace(exactRe, '$1');
        continue;
      }
      if (opt.norm && opt.norm !== opt.label.trim().toLowerCase()) {
        const normRe = new RegExp(`(^|,\\s*)${escapeRegExp(opt.norm)}(?=\\s*,|$)`, 'i');
        if (normRe.test(working)) {
          matchedIndices.add(opt.index);
          working = working.replace(normRe, '$1');
        }
      }
    }
    for (const part of working.split(',')) {
      const cleaned = part.trim();
      if (cleaned) remaining.push(cleaned);
    }
    if (matchedIndices.size > 0) {
      const indices = Array.from(matchedIndices).sort((a, b) => a - b);
      return {
        kind: 'multi',
        indices,
        labels: indices.map((i) => q.options[i]),
        ...(remaining.length > 0 ? { customText: remaining.join(', ') } : {}),
      };
    }
    return { kind: 'custom', text: answer };
  }

  // Pass 1: exact case-sensitive match (essential when options only differ by casing, e.g. "Superharness" vs "SuperHarness")
  for (let i = 0; i < q.options.length; i++) {
    if (q.options[i].trim() === answer) {
      return { kind: 'option', index: i, label: q.options[i] };
    }
  }
  // Pass 2: case-insensitive / stripped "(Recommended)" suffix match
  const normAnswer = normalizeLabel(answer);
  for (let i = 0; i < q.options.length; i++) {
    if (normalizeLabel(q.options[i]) === normAnswer) {
      return { kind: 'option', index: i, label: q.options[i] };
    }
  }
  return { kind: 'custom', text: answer };
}

/**
 * Parses a reply formatted as `<Question>: <Answer>` (one per question, as sent by
 * Superharness Desktop and iOS) or a single answer for 1-question prompts, and
 * resolves each question to its option index(es) or custom text.
 *
 * When `opts.strictSingleMatch` is true (used for live tmux-synthesized pickers), a bare
 * single-question message that does NOT carry the `<Question>:` prefix AND does NOT match
 * any option label returns `null` so free-form messages like "Hello?" dismiss the picker
 * with Escape instead of getting typed into "Type something".
 */
export function resolveClaudeQuestionAnswers(
  questions: QuestionItem[],
  prompt: string,
  opts?: { strictSingleMatch?: boolean }
): ResolvedQuestionChoice[] | null {
  const trimmed = prompt.trim();
  if (!trimmed || questions.length === 0) return null;

  // 1. Exact `<question>: <answer>` prefix matching (handles colons & newlines inside question text)
  const positions: Array<{ qi: number; start: number; valueStart: number }> = [];
  let searchFrom = 0;
  for (let qi = 0; qi < questions.length; qi++) {
    const prefix = `${questions[qi].question}:`;
    const idx = trimmed.indexOf(prefix, searchFrom);
    if (idx !== -1) {
      positions.push({ qi, start: idx, valueStart: idx + prefix.length });
      searchFrom = idx + prefix.length;
    }
  }

  if (positions.length === questions.length) {
    return positions.map((pos, idx) => {
      const end = idx + 1 < positions.length ? positions[idx + 1].start : trimmed.length;
      const answerText = trimmed.slice(pos.valueStart, end).trim();
      return matchOptionChoice(questions[pos.qi], answerText);
    });
  }

  // 2. Single-question fallback: bare option label or custom text
  if (questions.length === 1) {
    const prefix = `${questions[0].question}:`;
    const hasPrefix = trimmed.startsWith(prefix);
    const body = hasPrefix ? trimmed.slice(prefix.length).trim() : trimmed;
    const choice = matchOptionChoice(questions[0], body);
    if (opts?.strictSingleMatch && !hasPrefix && choice.kind === 'custom') {
      return null;
    }
    return [choice];
  }

  // 3. Multi-line fallback: exact number of non-empty lines matching question count
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === questions.length) {
    return lines.map((line, qi) => {
      const colonIdx = line.indexOf(': ');
      const candidate = colonIdx !== -1 ? line.slice(colonIdx + 2).trim() : line;
      return matchOptionChoice(questions[qi], candidate);
    });
  }

  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeCustomAnswer(text: string): string {
  return text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function chunkText(text: string, maxLen = 100): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += maxLen) {
    chunks.push(text.slice(i, i + maxLen));
  }
  return chunks;
}

/** Checks whether captured tmux pane text is currently showing Claude Code's AskUserQuestion TUI. */
export function detectClaudeQuestionPaneState(
  paneText: string,
  questions?: QuestionItem[]
): 'review' | 'picker' | 'none' {
  if (/Review your answers/i.test(paneText) && /Submit answers/i.test(paneText)) {
    return 'review';
  }
  if (
    /(?:Enter|↵)\s+(?:to\s+)?select/i.test(paneText) ||
    /Type something/i.test(paneText) ||
    /Chat about this/i.test(paneText) ||
    /Tab\/Arrow keys to navigate/i.test(paneText) ||
    /←\s+[☐☒✔]/.test(paneText) ||
    /Submit\s+→/.test(paneText)
  ) {
    return 'picker';
  }
  // Fallback for narrow/short panes (e.g. 80x24) where the bottom footer scrolled off-screen:
  // match the active question's first numbered option label directly.
  const firstOpt = questions?.[0]?.options?.[0]?.trim();
  if (firstOpt) {
    const snippet = firstOpt.slice(0, 24).trim();
    if (snippet.length >= 4 && new RegExp(`1\\.\\s+${escapeRegExp(snippet)}`, 'i').test(paneText)) {
      return 'picker';
    }
  }
  return 'none';
}

const NORMAL_PROMPT_FOOTER_RE =
  /(?:bypass permissions on|shift\+tab to cycle|\?\s+for shortcuts|esc to interrupt|accept edits on|plan mode on)/i;
const PICKER_FOOTER_RE =
  /(?:(?:Enter|↵)\s+(?:to\s+)?select|Tab\/Arrow keys to navigate|Esc to cancel|Submit answers)/i;
const HRULE_RE = /^\s*[─━═-]{12,}\s*$/;
const TAB_BAR_RE = /^\s*←\s+(.+?)\s+→\s*$/;
const OPTION_LINE_RE = /^\s*(❯)?\s*(\d+)\.\s*(?:\[([ ✔✓xX])\]\s*)?(.+?)\s*$/;
const SUBMIT_ROW_RE = /^\s*(❯)?\s*Submit\s*$/i;
const BUILTIN_CUSTOM_RE = /^(?:Type something\.?|Other\.?)$/i;
const BUILTIN_CHAT_RE = /^Chat about this$/i;

/**
 * Parses a live Claude Code `AskUserQuestion` interactive TUI picker (single-select,
 * multi-select checkboxes, multi-tab wizard, or final "Review your answers" screen) directly
 * from a captured tmux pane. Returns `null` when the pane is at the normal prompt or has no
 * active picker at the bottom of the viewport.
 */
export function parseClaudeQuestionFromTmuxPane(paneText: string): ParsedTmuxQuestion | null {
  if (!paneText.trim()) return null;
  const rawLines = paneText.replace(/\r/g, '').split('\n');
  // Trim trailing blank lines so indices align to the live bottom of the viewport.
  let endIdx = rawLines.length - 1;
  while (endIdx >= 0 && rawLines[endIdx].trim() === '') endIdx--;
  if (endIdx < 0) return null;

  const bottomWindow = rawLines.slice(Math.max(0, endIdx - 5), endIdx + 1).join('\n');
  // Never false-positive on historical scrollback when Claude is back at its normal input prompt.
  if (NORMAL_PROMPT_FOOTER_RE.test(bottomWindow) && !PICKER_FOOTER_RE.test(bottomWindow)) {
    return null;
  }

  // Only inspect the bottom 42 lines (an active picker always sits at the bottom of the pane).
  const startWindow = Math.max(0, endIdx - 41);
  const windowLines = rawLines.slice(startWindow, endIdx + 1);
  const windowText = windowLines.join('\n');

  const state = detectClaudeQuestionPaneState(windowText);
  if (state === 'none') return null;

  if (state === 'review') {
    let focusedIndex = 0;
    for (const line of windowLines) {
      const m = line.match(OPTION_LINE_RE);
      if (!m) continue;
      const num = Number(m[2]);
      if (m[1] === '❯' && Number.isFinite(num) && num >= 1) {
        focusedIndex = num - 1;
      }
    }
    const question: QuestionItem = {
      question: 'Review your answers and submit?',
      options: ['Submit answers', 'Cancel'],
      multiSelect: false,
    };
    return {
      mode: 'review',
      header: 'Review',
      signature: `review|${focusedIndex}`,
      question,
      focusedIndex,
      checkedIndices: [],
      customRowIndex: 2,
      hasSubmitRow: false,
      submitRowIndex: 0,
    };
  }

  // Locate the picker footer (or last option line) and walk upward to parse options + question text.
  let footerIdx = -1;
  for (let i = windowLines.length - 1; i >= Math.max(0, windowLines.length - 8); i--) {
    if (PICKER_FOOTER_RE.test(windowLines[i])) {
      footerIdx = i;
      break;
    }
  }
  const scanEnd = footerIdx !== -1 ? footerIdx - 1 : windowLines.length - 1;

  // Find the first option (`1. ...`) belonging to the bottom-most picker block.
  let firstOptionIdx = -1;
  for (let i = scanEnd; i >= 0; i--) {
    const m = windowLines[i].match(OPTION_LINE_RE);
    if (m && Number(m[2]) === 1) {
      firstOptionIdx = i;
      break;
    }
  }
  if (firstOptionIdx === -1) return null;

  const options: string[] = [];
  const checkedIndices: number[] = [];
  let multiSelect = false;
  let focusedIndex = 0;
  let customRowIndex = -1;
  let hasSubmitRow = false;
  let submitRowIndex = -1;
  let inChatSection = false;
  let rowIndexCounter = 0;

  for (let i = firstOptionIdx; i <= scanEnd; i++) {
    const line = windowLines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (HRULE_RE.test(line)) {
      // Inner divider right above "6. Chat about this"
      inChatSection = true;
      continue;
    }
    if (inChatSection) continue;

    const submitMatch = line.match(SUBMIT_ROW_RE);
    if (submitMatch) {
      hasSubmitRow = true;
      submitRowIndex = rowIndexCounter;
      if (submitMatch[1] === '❯') focusedIndex = rowIndexCounter;
      rowIndexCounter++;
      continue;
    }

    const optMatch = line.match(OPTION_LINE_RE);
    if (optMatch) {
      const isFocused = optMatch[1] === '❯';
      const checkbox = optMatch[3];
      const label = optMatch[4].trim();
      if (BUILTIN_CHAT_RE.test(label)) {
        inChatSection = true;
        continue;
      }
      if (BUILTIN_CUSTOM_RE.test(label)) {
        customRowIndex = rowIndexCounter;
        if (isFocused) focusedIndex = rowIndexCounter;
        if (checkbox !== undefined) multiSelect = true;
        rowIndexCounter++;
        continue;
      }
      if (checkbox !== undefined) {
        multiSelect = true;
        if (checkbox !== ' ') {
          checkedIndices.push(options.length);
        }
      }
      if (isFocused) focusedIndex = rowIndexCounter;
      options.push(label);
      rowIndexCounter++;
      continue;
    }
  }

  if (options.length === 0) return null;
  if (customRowIndex === -1) customRowIndex = options.length;
  if (!hasSubmitRow) submitRowIndex = customRowIndex + 1;

  // Walk upward from `firstOptionIdx` to the top divider `────` to extract question text + tab bar.
  let topBoundary = 0;
  for (let i = firstOptionIdx - 1; i >= 0; i--) {
    if (HRULE_RE.test(windowLines[i])) {
      topBoundary = i + 1;
      break;
    }
  }

  let header: string | undefined;
  const questionParts: string[] = [];
  for (let i = topBoundary; i < firstOptionIdx; i++) {
    const raw = windowLines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const tabMatch = raw.match(TAB_BAR_RE);
    if (tabMatch) {
      // Tab bar like "☒ Audience  ☒ Positioning  ☒ Commitments  ✔ Submit"
      const tabs = tabMatch[1]
        .split(/\s{2,}/)
        .map((t) => t.replace(/^[☐☒✔✓]\s*/, '').trim())
        .filter((t) => t && !/^Submit$/i.test(t));
      if (tabs.length > 0) header = tabs.join(' · ');
      continue;
    }
    // Strip Claude Code's vertical bar quote prefix `│ ` on question lines
    const cleaned = trimmed.replace(/^│\s?/, '').trim();
    if (cleaned) questionParts.push(cleaned);
  }

  const questionText = questionParts.join(' ').replace(/\s+/g, ' ').trim() || header || 'Claude is waiting for your selection';
  const question: QuestionItem = {
    question: questionText,
    options,
    multiSelect,
  };

  const signature = `picker|${multiSelect ? 'm' : 's'}|${questionText}|${options.join('|')}|chk:${checkedIndices.join(',')}`;
  return {
    mode: 'picker',
    ...(header ? { header } : {}),
    signature,
    question,
    focusedIndex,
    checkedIndices,
    customRowIndex,
    hasSubmitRow,
    submitRowIndex,
  };
}

const localPaneCache = new Map<string, { text: string; capturedAt: number }>();
const LOCAL_PANE_CACHE_TTL_MS = 750;

export function invalidateLocalClaudeTmuxPaneCache(target?: string): void {
  if (target) localPaneCache.delete(target);
  else localPaneCache.clear();
}

export async function captureLocalClaudeTmuxPane(
  target: string,
  opts?: { fresh?: boolean }
): Promise<string> {
  const now = Date.now();
  if (!opts?.fresh) {
    const cached = localPaneCache.get(target);
    if (cached && now - cached.capturedAt < LOCAL_PANE_CACHE_TTL_MS) {
      return cached.text;
    }
  }
  try {
    const { stdout } = await execFileAsync('tmux', ['capture-pane', '-p', '-t', target], {
      timeout: 1800,
    });
    localPaneCache.set(target, { text: stdout, capturedAt: Date.now() });
    return stdout;
  } catch {
    return '';
  }
}

const REMOTE_PICKER_GREP =
  'Enter to select|↵ select|Type something|Chat about this|Tab/Arrow keys to navigate|Submit  →|←  [☐☒✔]';

/**
 * Generates a POSIX shell script that drives Claude Code's interactive AskUserQuestion
 * TUI inside a remote tmux pane over SSH, checking live pane state before sending keys
 * and automatically confirming the final "Review your answers → Submit answers" screen.
 * Exits with code 42 if the pane is no longer showing an AskUserQuestion picker so the
 * caller can fall back to normal chat typing.
 */
export function buildRemoteClaudeQuestionTmuxScript(
  target: string,
  questions: QuestionItem[],
  choices: ResolvedQuestionChoice[]
): string {
  const t = shQuote(target);
  const firstOpt = questions[0]?.options?.[0]?.trim().slice(0, 24).trim() ?? '';
  const optPattern = firstOpt.length >= 4 ? `|1\\. ${firstOpt.replace(/([.^$*+?()[\]{}|\\])/g, '\\$1')}` : '';
  const grepPattern = shQuote(`${REMOTE_PICKER_GREP}${optPattern}`);
  const lines: string[] = [
    REMOTE_PATH,
    `if [ "$(tmux display-message -p -t ${t} '#{pane_in_mode}' 2>/dev/null || true)" = "1" ]; then`,
    `  tmux send-keys -t ${t} -X cancel 2>/dev/null || true`,
    '  sleep 0.06',
    'fi',
    `PANE=$(tmux capture-pane -p -t ${t} 2>/dev/null || true)`,
    'if printf "%s" "$PANE" | grep -q "Review your answers" && printf "%s" "$PANE" | grep -q "Submit answers"; then',
    `  tmux send-keys -t ${t} C-m`,
    '  exit 0',
    'fi',
    `if ! printf "%s" "$PANE" | grep -Eq ${grepPattern}; then`,
    '  exit 42',
    'fi',
  ];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const choice = choices[i];
    if (!choice) break;
    if (choice.kind === 'option') {
      for (let step = 0; step < choice.index; step++) {
        lines.push(`tmux send-keys -t ${t} Down`, 'sleep 0.08');
      }
      lines.push(`tmux send-keys -t ${t} C-m`, 'sleep 0.28');
    } else if (choice.kind === 'multi') {
      let cursor = 0;
      for (const idx of choice.indices) {
        const delta = idx - cursor;
        for (let step = 0; step < Math.abs(delta); step++) {
          lines.push(`tmux send-keys -t ${t} ${delta > 0 ? 'Down' : 'Up'}`, 'sleep 0.07');
        }
        lines.push(`tmux send-keys -t ${t} C-m`, 'sleep 0.12');
        cursor = idx;
      }
      if (choice.customText) {
        const delta = q.options.length - cursor;
        for (let step = 0; step < Math.abs(delta); step++) {
          lines.push(`tmux send-keys -t ${t} ${delta > 0 ? 'Down' : 'Up'}`, 'sleep 0.07');
        }
        const cleaned = sanitizeCustomAnswer(choice.customText);
        for (const chunk of chunkText(cleaned)) {
          lines.push(`tmux send-keys -t ${t} -l -- ${shQuote(chunk)}`, 'sleep 0.04');
        }
        lines.push('sleep 0.1', `tmux send-keys -t ${t} C-m`, 'sleep 0.14');
        cursor = q.options.length;
      }
      const submitIdx = q.options.length + 1;
      const toSubmit = submitIdx - cursor;
      for (let step = 0; step < Math.abs(toSubmit); step++) {
        lines.push(`tmux send-keys -t ${t} ${toSubmit > 0 ? 'Down' : 'Up'}`, 'sleep 0.07');
      }
      lines.push(`tmux send-keys -t ${t} C-m`, 'sleep 0.28');
    } else {
      for (let step = 0; step < q.options.length; step++) {
        lines.push(`tmux send-keys -t ${t} Down`, 'sleep 0.08');
      }
      lines.push('sleep 0.1');
      const cleaned = sanitizeCustomAnswer(choice.text);
      for (const chunk of chunkText(cleaned)) {
        lines.push(`tmux send-keys -t ${t} -l -- ${shQuote(chunk)}`, 'sleep 0.04');
      }
      lines.push(
        'sleep 0.12',
        `tmux send-keys -t ${t} C-m`,
        'sleep 0.28'
      );
    }
  }

  // Multi-question prompts show "Review your answers → 1. Submit answers"; confirm if present.
  lines.push(
    'for _try in 1 2 3; do',
    `  PANE=$(tmux capture-pane -p -t ${t} 2>/dev/null || true)`,
    '  if printf "%s" "$PANE" | grep -q "Submit answers"; then',
    `    tmux send-keys -t ${t} C-m`,
    '    break',
    '  fi',
    '  sleep 0.2',
    'done'
  );

  return lines.join('\n') + '\n';
}

/**
 * Generates a POSIX shell script that dismisses an active AskUserQuestion TUI with Escape
 * so a free-form follow-up turn (e.g. on a multi-question prompt or with attachments) can be
 * typed cleanly into the normal Claude prompt instead of getting swallowed by the picker.
 */
export function buildRemoteClaudeQuestionDismissScript(
  target: string,
  questions?: QuestionItem[]
): string {
  const t = shQuote(target);
  const firstOpt = questions?.[0]?.options?.[0]?.trim().slice(0, 24).trim() ?? '';
  const optPattern = firstOpt.length >= 4 ? `|1\\. ${firstOpt.replace(/([.^$*+?()[\]{}|\\])/g, '\\$1')}` : '';
  const grepPattern = shQuote(`${REMOTE_PICKER_GREP}|Review your answers|Submit answers${optPattern}`);
  return [
    REMOTE_PATH,
    `if [ "$(tmux display-message -p -t ${t} '#{pane_in_mode}' 2>/dev/null || true)" = "1" ]; then`,
    `  tmux send-keys -t ${t} -X cancel 2>/dev/null || true`,
    '  sleep 0.06',
    'fi',
    'for _try in 1 2 3; do',
    `  PANE=$(tmux capture-pane -p -t ${t} 2>/dev/null || true)`,
    `  if ! printf "%s" "$PANE" | grep -Eq ${grepPattern}; then`,
    '    break',
    '  fi',
    `  tmux send-keys -t ${t} Escape`,
    '  sleep 0.25',
    'done',
    '',
  ].join('\n');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cancelCopyModeIfActive(target: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['display-message', '-p', '-t', target, '#{pane_in_mode}'],
      { timeout: 2000 }
    );
    if (stdout.trim() === '1') {
      await execFileAsync('tmux', ['send-keys', '-t', target, '-X', 'cancel'], { timeout: 2000 });
      await sleep(60);
    }
  } catch {
    // non-fatal
  }
}

/**
 * Dismisses an active AskUserQuestion picker in a local tmux pane using Escape so a
 * subsequent free-form composer turn is typed into the normal prompt instead of eaten
 * by the option list. Returns `true` if a picker was active and dismissed.
 */
export async function dismissLocalClaudeQuestionTmux(
  target: string,
  questions?: QuestionItem[]
): Promise<boolean> {
  await cancelCopyModeIfActive(target);
  const capture = () => captureLocalClaudeTmuxPane(target, { fresh: true });

  if (detectClaudeQuestionPaneState(await capture(), questions) === 'none') {
    return false;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    await execFileAsync('tmux', ['send-keys', '-t', target, 'Escape'], { timeout: 3000 });
    await sleep(250);
    if (detectClaudeQuestionPaneState(await capture(), questions) === 'none') {
      break;
    }
  }
  invalidateLocalClaudeTmuxPaneCache(target);
  await sleep(150);
  return true;
}

async function moveCursorTmux(target: string, fromIndex: number, toIndex: number): Promise<number> {
  const delta = toIndex - fromIndex;
  const key = delta > 0 ? 'Down' : 'Up';
  for (let step = 0; step < Math.abs(delta); step++) {
    await execFileAsync('tmux', ['send-keys', '-t', target, key], { timeout: 3000 });
    await sleep(75);
  }
  return toIndex;
}

/**
 * Drives Claude Code's interactive AskUserQuestion TUI inside a local tmux pane (single-select,
 * multi-select checkboxes, multi-tab wizard, and "Review your answers → Submit answers").
 * Returns `true` if the picker was detected and answered, or `false` if the pane
 * is not showing AskUserQuestion (caller should fall back to normal chat typing).
 */
export async function driveLocalClaudeQuestionTmux(
  target: string,
  questions: QuestionItem[],
  choices: ResolvedQuestionChoice[]
): Promise<boolean> {
  await cancelCopyModeIfActive(target);
  const capture = () => captureLocalClaudeTmuxPane(target, { fresh: true });

  const initialPane = await capture();
  const state = detectClaudeQuestionPaneState(initialPane, questions);
  if (state === 'none') return false;
  if (state === 'review') {
    const firstChoice = choices[0];
    if (firstChoice?.kind === 'option' && /cancel/i.test(firstChoice.label)) {
      await execFileAsync('tmux', ['send-keys', '-t', target, 'Escape'], { timeout: 4000 });
    } else {
      await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
    }
    invalidateLocalClaudeTmuxPaneCache(target);
    return true;
  }

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const choice = choices[i];
    if (!choice) break;

    const livePane = i === 0 ? initialPane : await capture();
    const parsed = parseClaudeQuestionFromTmuxPane(livePane);
    let cursor = parsed?.focusedIndex ?? 0;

    if (choice.kind === 'multi') {
      const desired = new Set(choice.indices);
      const checked = new Set(parsed?.checkedIndices ?? []);
      const optCount = parsed?.question.options.length || q.options.length;
      for (let idx = 0; idx < optCount; idx++) {
        if (desired.has(idx) !== checked.has(idx)) {
          cursor = await moveCursorTmux(target, cursor, idx);
          await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
          await sleep(120);
        }
      }
      const customIdx = parsed?.customRowIndex ?? optCount;
      if (choice.customText) {
        cursor = await moveCursorTmux(target, cursor, customIdx);
        await sleep(80);
        const cleaned = sanitizeCustomAnswer(choice.customText);
        for (const chunk of chunkText(cleaned)) {
          await execFileAsync('tmux', ['send-keys', '-t', target, '-l', '--', chunk], { timeout: 4000 });
          await sleep(40);
        }
        await sleep(100);
        await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
        await sleep(160);
      }
      if (parsed?.hasSubmitRow ?? true) {
        const submitIdx = parsed?.submitRowIndex ?? (customIdx + 1);
        cursor = await moveCursorTmux(target, cursor, submitIdx);
        await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
      } else {
        await execFileAsync('tmux', ['send-keys', '-t', target, 'Tab'], { timeout: 4000 });
      }
      await sleep(300);
    } else if (choice.kind === 'option') {
      cursor = await moveCursorTmux(target, cursor, choice.index);
      await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
      await sleep(280);
    } else {
      if (parsed?.hasSubmitRow) {
        // Multi-select screen with a custom answer: clear any pre-checked boxes first.
        for (const idx of parsed.checkedIndices) {
          cursor = await moveCursorTmux(target, cursor, idx);
          await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
          await sleep(120);
        }
      }
      const customIdx = parsed?.customRowIndex ?? q.options.length;
      cursor = await moveCursorTmux(target, cursor, customIdx);
      await sleep(100);
      const cleaned = sanitizeCustomAnswer(choice.text);
      for (const chunk of chunkText(cleaned)) {
        await execFileAsync('tmux', ['send-keys', '-t', target, '-l', '--', chunk], { timeout: 4000 });
        await sleep(40);
      }
      await sleep(120);
      await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
      if (parsed?.hasSubmitRow) {
        await sleep(160);
        cursor = await moveCursorTmux(target, cursor, parsed.submitRowIndex);
        await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
      }
      await sleep(280);
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const after = await capture();
    if (detectClaudeQuestionPaneState(after) === 'review') {
      const reviewParsed = parseClaudeQuestionFromTmuxPane(after);
      if (reviewParsed && reviewParsed.focusedIndex > 0) {
        await moveCursorTmux(target, reviewParsed.focusedIndex, 0);
      }
      await execFileAsync('tmux', ['send-keys', '-t', target, 'C-m'], { timeout: 4000 });
      break;
    }
    await sleep(220);
  }

  invalidateLocalClaudeTmuxPaneCache(target);
  return true;
}

import { describe, expect, it } from 'vitest';
import {
  TRUST_NO,
  TRUST_YES,
  buildTrustPromptSession,
  buildTrustPromptTranscript,
  findClaudePidInTree,
  parsePsRows,
  parseClaudeTrustPrompt,
  trustChoiceFromAnswer,
  trustKeySequence,
} from '../src/main/adapters/claudeTrustPrompt';
import { parseClaudeQuestionFromTmuxPane } from '../src/main/adapters/claudeQuestionTui';

const RULE = '─'.repeat(100);

// Captured from Claude Code v2.1 started in an untrusted folder (100-column pane).
const WIDE = [
  '',
  RULE,
  ' Accessing workspace:',
  '',
  ' /var/tmp/sh-trust-probe-30776',
  '',
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a",
  " well-known open source project, or work from your team). If not, take a moment to review what's in",
  ' this folder first.',
  '',
  " Claude Code'll be able to read, edit, and execute files here.",
  '',
  ' Security guide',
  '',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  '',
  ' Enter to confirm · Esc to cancel',
  '',
  '',
  '',
].join('\n');

// 80-column pane with a long path that wraps, focus already moved to Yes.
const NARROW_WRAPPED = [
  RULE.slice(0, 80),
  ' Accessing workspace:',
  '',
  ' /home/user/projects/some-very-long-directory-name/another-nested-directory/rep',
  ' o-name',
  '',
  ' Quick safety check: Is this a project you created or one you trust? (Like your',
  ' own code, a well-known open source project, or work from your team). If not,',
  " take a moment to review what's in this folder first.",
  '',
  ' ❯ Yes, I trust this folder',
  '   No, exit',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');

describe('parseClaudeTrustPrompt', () => {
  it('reads the folder, options and focus from a real trust prompt', () => {
    const p = parseClaudeTrustPrompt(WIDE);
    expect(p).not.toBeNull();
    expect(p!.folder).toBe('/var/tmp/sh-trust-probe-30776');
    expect(p!.options).toEqual([TRUST_NO, TRUST_YES]);
    expect(p!.focusedIndex).toBe(0);
  });

  it('joins a wrapped folder path and tracks a moved focus', () => {
    const p = parseClaudeTrustPrompt(NARROW_WRAPPED);
    expect(p!.folder).toBe(
      '/home/user/projects/some-very-long-directory-name/another-nested-directory/repo-name'
    );
    expect(p!.options).toEqual([TRUST_YES, TRUST_NO]);
    expect(p!.focusedIndex).toBe(0);
  });

  it('ignores a normal Claude prompt and an AskUserQuestion picker', () => {
    const normal = [RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');
    expect(parseClaudeTrustPrompt(normal)).toBeNull();
    const picker = [
      'Which database?',
      '❯ 1. Postgres',
      '  2. SQLite',
      '  3. Type something.',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    expect(parseClaudeTrustPrompt(picker)).toBeNull();
    expect(parseClaudeTrustPrompt('')).toBeNull();
  });

  it('is not mistaken for an AskUserQuestion picker', () => {
    expect(parseClaudeQuestionFromTmuxPane(WIDE)).toBeNull();
  });

  it('ignores a trust prompt that scrolled away above the live bottom', () => {
    const scrolled = `${WIDE}\n${Array(45).fill('some later output').join('\n')}\n❯ `;
    expect(parseClaudeTrustPrompt(scrolled)).toBeNull();
  });
});

describe('answering the trust prompt', () => {
  it('maps tapped labels and typed words to an option', () => {
    expect(trustChoiceFromAnswer(TRUST_YES)).toBe(TRUST_YES);
    expect(trustChoiceFromAnswer(TRUST_NO)).toBe(TRUST_NO);
    expect(trustChoiceFromAnswer('yes')).toBe(TRUST_YES);
    expect(trustChoiceFromAnswer('Trust it.')).toBe(TRUST_YES);
    expect(trustChoiceFromAnswer('no')).toBe(TRUST_NO);
    expect(trustChoiceFromAnswer('exit')).toBe(TRUST_NO);
    expect(trustChoiceFromAnswer('what is this folder?')).toBeNull();
    expect(trustChoiceFromAnswer('')).toBeNull();
  });

  it('moves from the focused option to the chosen one, then confirms', () => {
    const wide = parseClaudeTrustPrompt(WIDE)!;
    expect(trustKeySequence(wide, TRUST_YES)).toEqual(['Down', 'Enter']);
    expect(trustKeySequence(wide, TRUST_NO)).toEqual(['Enter']);
    const narrow = parseClaudeTrustPrompt(NARROW_WRAPPED)!;
    expect(trustKeySequence(narrow, TRUST_NO)).toEqual(['Down', 'Enter']);
    expect(trustKeySequence(narrow, 'Maybe')).toEqual([]);
  });
});

describe('trust prompt session and transcript', () => {
  const prompt = parseClaudeTrustPrompt(WIDE)!;
  const pane = {
    target: 'ferrite-claude:0.0',
    tmuxSessionName: 'ferrite-claude',
    claudePid: 4242,
    paneCwd: '/var/tmp',
    prompt,
  };

  it('shows as a live Claude tmux chat waiting on input', () => {
    const s = buildTrustPromptSession(pane, 'sh-trust-probe-30776');
    expect(s.id).toMatch(/^claude:trust-[0-9a-f]{12}$/);
    expect(buildTrustPromptSession(pane, 'x').id).toBe(s.id);
    expect(s.status).toBe('waiting_input');
    expect(s.isLive).toBe(true);
    expect(s.harness).toBe('claude-tmux');
    expect(s.tmuxTarget).toBe('ferrite-claude:0.0');
    expect(s.cwd).toBe('/var/tmp/sh-trust-probe-30776');
    expect(s.tags).toContain('trust-prompt');
    expect(s.dispatchMode).toBe('tmux-send');
  });

  it('carries one unanswered question with Yes first', () => {
    const t = buildTrustPromptTranscript('claude:trust-abc', prompt);
    expect(t.messages).toHaveLength(1);
    const block = t.messages[0].blocks[0];
    expect(block.type).toBe('question');
    if (block.type !== 'question') return;
    expect(block.answered).toBe(false);
    expect(block.questions[0].options).toEqual([TRUST_YES, TRUST_NO]);
    expect(block.questions[0].question).toContain('/var/tmp/sh-trust-probe-30776');
    expect(t.liveActivity?.isWorking).toBe(false);
  });
});

describe('finding the Claude process in a pane', () => {
  const ps = [
    '  100     1 /usr/bin/zsh -c claude --model opus -- prompt text',
    '  101   100 claude --model opus -- prompt text',
    '  200     1 claude --model haiku',
    '  300     1 /usr/bin/zsh',
    '  301   300 /Applications/Claude.app/Contents/MacOS/Claude',
    '  302   300 /home/user/.local/bin/claude',
  ].join('\n');
  const rows = parsePsRows(ps);

  it('finds Claude under a shell, as the pane itself, or by full path', () => {
    expect(findClaudePidInTree(100, rows)).toBe(101);
    expect(findClaudePidInTree(200, rows)).toBe(200);
    expect(findClaudePidInTree(300, rows)).toBe(302);
  });

  it('ignores panes without Claude and the Claude desktop app', () => {
    expect(findClaudePidInTree(999, rows)).toBeNull();
    expect(findClaudePidInTree(301, rows)).toBeNull();
  });
});

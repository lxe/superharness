import { describe, expect, it } from 'vitest';
import {
  buildRemoteClaudeQuestionDismissScript,
  buildRemoteClaudeQuestionTmuxScript,
  detectClaudeQuestionPaneState,
  extractPendingQuestionBlock,
  matchOptionChoice,
  parseClaudeQuestionFromTmuxPane,
  resolveClaudeQuestionAnswers,
  type QuestionItem,
} from '../src/main/adapters/claudeQuestionTui';

const TWO_QUESTIONS: QuestionItem[] = [
  {
    question:
      'Which spelling of the product name do you want everywhere? Your message came through dictation, so I want to be sure before renaming the App Store listing.',
    options: ['Superharness', 'SuperHarness', 'Super Harness'],
  },
  {
    question: 'How far should the rename go right now? Note: desktop belongs elsewhere.',
    options: [
      'Site + listing + new build (Recommended)',
      'Site + listing only',
      'Everything, no resubmit yet',
    ],
  },
];

describe('claudeQuestionTui', () => {
  it('resolves multi-question answers with colons inside questions to exact option indices', () => {
    const reply =
      `${TWO_QUESTIONS[0].question}: SuperHarness\n` +
      `${TWO_QUESTIONS[1].question}: Everything, no resubmit yet`;
    const resolved = resolveClaudeQuestionAnswers(TWO_QUESTIONS, reply);
    expect(resolved).toEqual([
      { kind: 'option', index: 1, label: 'SuperHarness' },
      { kind: 'option', index: 2, label: 'Everything, no resubmit yet' },
    ]);
  });

  it('matches options ignoring (Recommended) suffix and falls back to custom text', () => {
    const reply =
      `${TWO_QUESTIONS[0].question}: Super-Harness\n` +
      `${TWO_QUESTIONS[1].question}: Site + listing + new build`;
    const resolved = resolveClaudeQuestionAnswers(TWO_QUESTIONS, reply);
    expect(resolved).toEqual([
      { kind: 'custom', text: 'Super-Harness' },
      { kind: 'option', index: 0, label: 'Site + listing + new build (Recommended)' },
    ]);
  });

  it('detects picker vs review vs normal pane states including Claude 2.1 single-question layouts', () => {
    expect(detectClaudeQuestionPaneState('Review your answers\n❯ 1. Submit answers\n  2. Cancel')).toBe('review');
    expect(detectClaudeQuestionPaneState('←  ☐ Name  ☐ Scope  ✔ Submit  →\n❯ 1. Superharness\n  4. Type something.')).toBe('picker');
    expect(detectClaudeQuestionPaneState('❯ 1. Refine look\n  2. Bolder look\n  3. Chat about this')).toBe('picker');
    expect(
      detectClaudeQuestionPaneState(
        '❯ 1. Superharness\n  2. SuperHarness',
        TWO_QUESTIONS
      )
    ).toBe('picker');
    expect(detectClaudeQuestionPaneState('❯ \n  bypass permissions on')).toBe('none');
  });

  it('cancels tmux copy-mode, chunks long custom answers without newlines, and generates Escape dismiss scripts', () => {
    const longCustom = `${'word '.repeat(35)}\nsecond line`;
    const choices = resolveClaudeQuestionAnswers([TWO_QUESTIONS[0]], longCustom)!;
    expect(choices).toEqual([{ kind: 'custom', text: longCustom }]);
    const script = buildRemoteClaudeQuestionTmuxScript('sh-ios-rows:0.0', [TWO_QUESTIONS[0]], choices);
    expect(script).toContain('#{pane_in_mode}');
    const literalSends = script.match(/tmux send-keys -t 'sh-ios-rows:0\.0' -l --/g) || [];
    expect(literalSends.length).toBeGreaterThanOrEqual(2);
    expect(script).not.toContain('word \nsecond');

    const dismiss = buildRemoteClaudeQuestionDismissScript('sh-ios-rows:0.0', TWO_QUESTIONS);
    expect(dismiss).toContain('#{pane_in_mode}');
    expect(dismiss).toContain("tmux send-keys -t 'sh-ios-rows:0.0' Escape");
  });

  it('generates Down presses for option indices and confirms Submit answers on remote tmux', () => {
    const choices = resolveClaudeQuestionAnswers(
      TWO_QUESTIONS,
      `${TWO_QUESTIONS[0].question}: Super Harness\n${TWO_QUESTIONS[1].question}: Site + listing only`
    )!;
    const script = buildRemoteClaudeQuestionTmuxScript('sh-ios-rows:0.0', TWO_QUESTIONS, choices);
    // Question 1: index 2 -> 2 Down presses + C-m; Question 2: index 1 -> 1 Down press + C-m
    const downCount = (script.match(/tmux send-keys -t 'sh-ios-rows:0\.0' Down/g) || []).length;
    expect(downCount).toBe(3);
    expect(script).toContain('grep -q "Submit answers"');
    expect(script).toContain('exit 42');
  });

  it('extracts only trailing unanswered question blocks', () => {
    const pending = extractPendingQuestionBlock({
      sessionId: 'claude:1',
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 1,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          timestamp: 1,
          blocks: [{ type: 'question', questions: TWO_QUESTIONS, answered: false }],
        },
      ],
    });
    expect(pending?.questions).toHaveLength(2);

    const answered = extractPendingQuestionBlock({
      sessionId: 'claude:1',
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 1,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          timestamp: 1,
          blocks: [{ type: 'question', questions: TWO_QUESTIONS, answered: true }],
        },
      ],
    });
    expect(answered).toBeNull();
  });

  it('parses a live Claude Code multi-tab multi-select AskUserQuestion TUI pane accurately', () => {
    const livePane = [
      '  it from our conversation and ask you to confirm in one round. · summary',
      '────────────────────────────────────────────────────────────────────────────────',
      '←  ☒ Audience  ☒ Positioning  ☒ Commitments  ✔ Submit  →',
      '',
      '│ Is there anything the Acme brand must keep or avoid? For example: the playful',
      '│ suffix origin of the name, the "have your agent call my agent" line, or the',
      '│ radio and switchboard theme from our naming search.',
      '',
      '❯ 1. [✔] Keep the tagline',
      '         "Have your agent call my agent" stays as the core line.',
      '  2. [ ] Lean into the wordplay',
      '         The name\'s playful origin can show in the brand.',
      '  3. [ ] Radio / switchboard ok',
      '         Telephone, radio and switchboard imagery is fair game as a theme.',
      '  4. [ ] No binding constraints',
      '         Everything except the name is open.',
      '  5. [ ] Type something',
      '     Submit',
      '────────────────────────────────────────────────────────────────────────────────',
      '  6. Chat about this',
      '',
      'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      '',
    ].join('\n');

    const parsed = parseClaudeQuestionFromTmuxPane(livePane);
    expect(parsed).not.toBeNull();
    expect(parsed!.mode).toBe('picker');
    expect(parsed!.header).toBe('Audience · Positioning · Commitments');
    expect(parsed!.question).toEqual({
      question:
        'Is there anything the Acme brand must keep or avoid? For example: the playful suffix origin of the name, the "have your agent call my agent" line, or the radio and switchboard theme from our naming search.',
      options: [
        'Keep the tagline',
        'Lean into the wordplay',
        'Radio / switchboard ok',
        'No binding constraints',
      ],
      multiSelect: true,
    });
    expect(parsed!.focusedIndex).toBe(0);
    expect(parsed!.checkedIndices).toEqual([0]);
    expect(parsed!.customRowIndex).toBe(4);
    expect(parsed!.hasSubmitRow).toBe(true);
    expect(parsed!.submitRowIndex).toBe(5);
  });

  it('parses single-select pickers, review screens, and ignores normal prompts with historical picker scrollback', () => {
    const singlePane = [
      '────────────────────────────────────────────────────────────────────────────────',
      '│ Which color palette do you prefer?',
      '',
      '  1. Warm editorial',
      '❯ 2. Crisp technical',
      '  3. Type something.',
      '────────────────────────────────────────────────────────────────────────────────',
      '  4. Chat about this',
      '',
      'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
    ].join('\n');
    const single = parseClaudeQuestionFromTmuxPane(singlePane);
    expect(single?.mode).toBe('picker');
    expect(single?.question).toEqual({
      question: 'Which color palette do you prefer?',
      options: ['Warm editorial', 'Crisp technical'],
      multiSelect: false,
    });
    expect(single?.focusedIndex).toBe(1);
    expect(single?.hasSubmitRow).toBe(false);

    const reviewPane = [
      'Review your answers',
      '  1. Submit answers',
      '❯ 2. Cancel',
    ].join('\n');
    const review = parseClaudeQuestionFromTmuxPane(reviewPane);
    expect(review?.mode).toBe('review');
    expect(review?.focusedIndex).toBe(1);
    expect(review?.question.options).toEqual(['Submit answers', 'Cancel']);

    const backAtNormalPrompt = [
      '  1. Keep the tagline',
      '  2. Type something',
      '────────────────────────────────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────────────────────────────────',
      '  bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(parseClaudeQuestionFromTmuxPane(backAtNormalPrompt)).toBeNull();
  });

  it('matches multi-select comma answers and uses strictSingleMatch to reject free-form pings like "Hello?"', () => {
    const multiQ: QuestionItem = {
      question: 'Which constraints apply?',
      options: [
        'Keep the tagline',
        'Lean into the wordplay',
        'Radio / switchboard ok',
        'No binding constraints',
      ],
      multiSelect: true,
    };

    expect(
      matchOptionChoice(multiQ, 'Keep the tagline, Radio / switchboard ok')
    ).toEqual({
      kind: 'multi',
      indices: [0, 2],
      labels: ['Keep the tagline', 'Radio / switchboard ok'],
    });

    // Free-form ping while live tmux picker is open returns null under strictSingleMatch
    // so sendMessage dismisses the picker with Escape instead of typing "Hello?" into option 5.
    expect(
      resolveClaudeQuestionAnswers([multiQ], 'Hello?', { strictSingleMatch: true })
    ).toBeNull();
    expect(
      resolveClaudeQuestionAnswers([multiQ], 'You alive?', { strictSingleMatch: true })
    ).toBeNull();

    // Explicit card submission (`<question>: <picks>`) and exact option picks still resolve cleanly.
    expect(
      resolveClaudeQuestionAnswers(
        [multiQ],
        'Which constraints apply?: Keep the tagline, Radio / switchboard ok',
        { strictSingleMatch: true }
      )
    ).toEqual([
      {
        kind: 'multi',
        indices: [0, 2],
        labels: ['Keep the tagline', 'Radio / switchboard ok'],
      },
    ]);
    expect(
      resolveClaudeQuestionAnswers(
        [multiQ],
        'Which constraints apply?: Keep it super minimal',
        { strictSingleMatch: true }
      )
    ).toEqual([{ kind: 'custom', text: 'Keep it super minimal' }]);

    // Remote multi-select tmux script toggles selected checkboxes and confirms the Submit row.
    const choices = resolveClaudeQuestionAnswers(
      [multiQ],
      'Which constraints apply?: Keep the tagline, Radio / switchboard ok'
    )!;
    const remoteScript = buildRemoteClaudeQuestionTmuxScript('sh-demo:0.0', [multiQ], choices);
    // idx 0 (0 Down + C-m), idx 2 (+2 Down + C-m), Submit at idx 5 (+3 Down + C-m) -> 5 Down total
    const downs = (remoteScript.match(/tmux send-keys -t 'sh-demo:0\.0' Down/g) || []).length;
    expect(downs).toBe(5);
  });
});

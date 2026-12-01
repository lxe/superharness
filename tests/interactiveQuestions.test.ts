import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectAntigravityTail,
  parseAntigravityJsonlLines,
} from '../src/main/adapters/antigravityAdapter';
import {
  inspectClaudeTranscriptActivity,
  parseClaudeJsonlLines,
} from '../src/main/adapters/claudeAdapter';
import {
  museTranscriptTailState,
  parseMuseJsonlLines,
  resolveMuseSessionStatus,
} from '../src/main/adapters/museAdapter';

const tempDirs: string[] = [];

function makeTempFile(name: string, lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-questions-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Interactive questions & waiting_input across harnesses', () => {
  it('Antigravity: places ask_question after prose, sets awaitingQuestion + isWorking=false, and parses multi-question answers', () => {
    const askStep = JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-01T20:00:00Z',
      content: 'Before I implement Live Activities, please pick these three options:',
      tool_calls: [
        {
          name: 'ask_question',
          args: {
            questions: [
              {
                question: 'Which sessions should trigger a Live Activity?',
                options: ['Active foreground chat', 'Any running chat (Recommended)'],
              },
              {
                question: 'Include push updates when backgrounded?',
                options: ['Yes, via APNs (Recommended)', 'Local updates only'],
              },
            ],
          },
        },
      ],
    });

    const trFile = makeTempFile('transcript.jsonl', [askStep]);
    const nowMs = Date.now();
    const tail = inspectAntigravityTail(trFile, nowMs, nowMs);
    expect(tail.awaitingQuestion).toBe(true);
    expect(tail.isTerminal).toBe(true);
    expect(tail.hasActiveTail).toBe(false);

    const parsed = parseAntigravityJsonlLines([askStep], 'antigravity:test-q', nowMs, 50);
    expect(parsed.liveActivity?.isWorking).toBe(false);
    expect(parsed.messages).toHaveLength(1);
    const blocks = parsed.messages[0].blocks;
    expect(blocks.map((b) => b.type)).toEqual(['text', 'question']);
    const qBlock = blocks[1];
    expect(qBlock.type).toBe('question');
    if (qBlock.type === 'question') {
      expect(qBlock.answered).toBeFalsy();
      expect(qBlock.questions).toHaveLength(2);
    }

    // Answering via `<Question>: <Answer>` lines marks all questions answered and clears awaitingQuestion.
    const replyStep = JSON.stringify({
      step_index: 11,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T20:01:00Z',
      content:
        'Which sessions should trigger a Live Activity?: Any running chat (Recommended)\n' +
        'Include push updates when backgrounded?: Yes, via APNs (Recommended)',
    });
    const trFile2 = makeTempFile('transcript2.jsonl', [askStep, replyStep]);
    const tail2 = inspectAntigravityTail(trFile2, nowMs, nowMs);
    expect(tail2.awaitingQuestion).toBe(false);

    const parsed2 = parseAntigravityJsonlLines([askStep, replyStep], 'antigravity:test-q', nowMs, 50);
    const answeredQ = parsed2.messages[0].blocks.find((b) => b.type === 'question');
    expect(answeredQ?.type).toBe('question');
    if (answeredQ?.type === 'question') {
      expect(answeredQ.answered).toBe(true);
      expect(answeredQ.questions[0].answer).toBe('Any running chat (Recommended)');
      expect(answeredQ.questions[1].answer).toBe('Yes, via APNs (Recommended)');
    }
  });

  it('Claude: sets awaitingInput=true and liveActivity.isWorking=false on unanswered AskUserQuestion', () => {
    const askLine = JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg-ask-1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Need a quick decision before proceeding.' },
          {
            type: 'tool_use',
            id: 'toolu_ask_1',
            name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question: 'Which build target should we ship?',
                  options: [{ label: 'Ad-Hoc OTA' }, { label: 'TestFlight' }],
                },
              ],
            },
          },
        ],
      },
    });
    const file = makeTempFile('claude.jsonl', [askLine]);
    const activity = inspectClaudeTranscriptActivity(file);
    expect(activity.awaitingInput).toBe(true);
    expect(activity.working).toBe(false);

    const parsed = parseClaudeJsonlLines([askLine], 'claude-cli:test-q', Date.now(), 50, {
      tailActivity: activity,
    });
    expect(parsed.liveActivity?.isWorking).toBe(false);
    const qBlock = parsed.messages.at(-1)?.blocks.find((b) => b.type === 'question');
    expect(qBlock?.type).toBe('question');
    if (qBlock?.type === 'question') {
      expect(qBlock.answered).toBeFalsy();
    }

    // Once tool_result arrives, awaitingInput clears.
    const resultLine = JSON.stringify({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_ask_1',
            content: 'Ad-Hoc OTA',
          },
        ],
      },
    });
    const file2 = makeTempFile('claude2.jsonl', [askLine, resultLine]);
    const activity2 = inspectClaudeTranscriptActivity(file2);
    expect(activity2.awaitingInput).toBe(false);
  });

  it('Muse: sets waiting_input status and liveActivity.isWorking=false on unanswered request_user_input', () => {
    const userIntent = JSON.stringify({
      seq: 1,
      ts_ms: Date.now() - 2000,
      payload_type: 'runtime.user_intent.accepted',
      payload: { text: 'Configure deploy target' },
    });
    const askEvent = JSON.stringify({
      seq: 2,
      ts_ms: Date.now() - 1000,
      payload_type: 'runtime.session',
      payload: {
        kind: 'run',
        run_id: 'run-1',
        event: {
          kind: 'assistant_tool_calls_committed',
          tool_calls: [
            {
              call_id: 'tc-ask-1',
              name: 'request_user_input',
              args: JSON.stringify({
                questions: [
                  {
                    question: 'Target environment?',
                    options: [{ label: 'Staging' }, { label: 'Production' }],
                  },
                ],
              }),
            },
          ],
        },
      },
    });
    const file = makeTempFile('muse.jsonl', [userIntent, askEvent]);
    const tail = museTranscriptTailState(file);
    expect(tail.awaitingQuestion).toBe(true);
    expect(tail.working).toBe(false);
    expect(
      resolveMuseSessionStatus({
        isLive: true,
        busy: true,
        transcriptWorking: tail.working,
        transcriptAwaitingQuestion: tail.awaitingQuestion,
      })
    ).toBe('waiting_input');

    const parsed = parseMuseJsonlLines([userIntent, askEvent], 'muse:test-q', Date.now(), 50);
    expect(parsed.liveActivity?.isWorking).toBe(false);
    const qBlock = parsed.messages.at(-1)?.blocks.find((b) => b.type === 'question');
    expect(qBlock?.type).toBe('question');
    if (qBlock?.type === 'question') {
      expect(qBlock.answered).toBeFalsy();
    }
  });
});

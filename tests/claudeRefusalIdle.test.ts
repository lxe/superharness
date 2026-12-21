import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectClaudeTranscriptActivity,
  readJsonlTitleMeta,
} from '../src/main/adapters/claudeAdapter';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-refusal-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Claude refusal idle state and tail model extraction', () => {
  it('marks a Claude thread idle after a safety classifier refusal and synthetic API error', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'refused.jsonl');
    const now = new Date().toISOString();
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: now,
          message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Earlier reply.' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: now,
          message: { role: 'user', content: 'Follow-up prompt' },
        }),
        JSON.stringify({ type: 'api-request', timestamp: now }),
        JSON.stringify({
          type: 'user',
          timestamp: now,
          message: {
            role: 'user',
            content: 'Your response above was stopped by a safety classifier — this is not a tool or API error.',
          },
        }),
        JSON.stringify({ type: 'api-request', timestamp: now }),
        JSON.stringify({ type: 'system', subtype: 'model_refusal_no_fallback', timestamp: now }),
        JSON.stringify({
          type: 'assistant',
          timestamp: now,
          isApiErrorMessage: true,
          error: 'invalid_request',
          message: {
            role: 'assistant',
            model: '<synthetic>',
            stop_reason: 'refusal',
            content: [{ type: 'text', text: "API Error: Opus 5.6's safeguards flagged this session." }],
          },
        }),
      ].join('\n') + '\n'
    );

    const activity = inspectClaudeTranscriptActivity(file, true);
    expect(activity.working).toBe(false);

    // Tail metadata picks up the real assistant model (`claude-opus-5-6`) and ignores `<synthetic>`
    const tailMeta = readJsonlTitleMeta(file);
    expect(tailMeta.lastModel).toBe('claude-opus-5-6');
  });

  it('marks a Claude thread idle when an assistant message ends with stop_reason=refusal', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'refusal-stop-reason.jsonl');
    const now = new Date().toISOString();
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          type: 'user',
          timestamp: now,
          message: { role: 'user', content: 'Test prompt' },
        }),
        JSON.stringify({ type: 'api-request', timestamp: now }),
        JSON.stringify({
          type: 'assistant',
          timestamp: now,
          message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            stop_reason: 'refusal',
            content: [{ type: 'thinking', thinking: '' }],
          },
        }),
      ].join('\n') + '\n'
    );

    const activity = inspectClaudeTranscriptActivity(file, true);
    expect(activity.working).toBe(false);
  });
});

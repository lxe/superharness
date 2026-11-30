import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectClaudeTranscriptActivity } from '../src/main/adapters/claudeAdapter';

function transcript(lines: object[]): string {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sh-bg-')), 't.jsonl');
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return f;
}
const now = new Date().toISOString();
const launch = [
  { type: 'assistant', timestamp: now, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }] } },
  { type: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Command running in background with ID: bk42. Output is being written to: /tmp/x.output' }] } },
  { type: 'assistant', timestamp: now, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Started it.' }] } },
  { type: 'system', subtype: 'turn_duration', timestamp: now },
];

describe('the session list counts running background commands, like the chat view', () => {
  it('a background command that has not reported back keeps the chat counted', () => {
    expect(inspectClaudeTranscriptActivity(transcript(launch), true).backgroundTasks).toBe(1);
  });
  it('its task notification ends it', () => {
    const done = { type: 'user', timestamp: now, message: { role: 'user', content: '<task-notification><task-id>bk42</task-id><status>completed</status></task-notification>' } };
    expect(inspectClaudeTranscriptActivity(transcript([...launch, done]), true).backgroundTasks).toBe(0);
  });
});

describe('background commands quoted from elsewhere', () => {
  it('text that only quotes a launch (in a normal tool result) does not count', () => {
    const quoted = [
      { type: 'assistant', timestamp: now, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu9', name: 'Bash', input: { command: 'grep x other.jsonl' } }] } },
      { type: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu9', content: 'Command running in background with ID: zz9' }] } },
    ];
    expect(inspectClaudeTranscriptActivity(transcript(quoted), true).backgroundTasks).toBe(0);
  });
  it('a notification queued as a prompt ends the task', () => {
    const queued = { type: 'queue-operation', operation: 'enqueue', timestamp: now, content: '<task-notification>\n<task-id>bk42</task-id>\n<status>completed</status></task-notification>' };
    expect(inspectClaudeTranscriptActivity(transcript([...launch, queued]), true).backgroundTasks).toBe(0);
  });
});

describe('a background task an agent stopped', () => {
  it('ends at the TaskStop result, which comes without a task notification', () => {
    const stop = [
      { type: 'assistant', timestamp: now, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ts1', name: 'TaskStop', input: { task_id: 'bk42' } }] } },
      { type: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ts1', content: '{"message":"Successfully stopped task: bk42 (sleep 600)"}' }] } },
    ];
    expect(inspectClaudeTranscriptActivity(transcript([...launch, ...stop]), true).backgroundTasks).toBe(0);
  });
});

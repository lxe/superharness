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

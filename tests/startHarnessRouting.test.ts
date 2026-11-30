import { describe, expect, it } from 'vitest';
import { harnessGroupForStartRequest } from '../src/main/services/dispatcher';

describe('starting a new session', () => {
  it('routes every harness to its own driver', () => {
    expect(harnessGroupForStartRequest('opencode')).toBe('opencode');
    expect(harnessGroupForStartRequest('grok')).toBe('grok');
    expect(harnessGroupForStartRequest('pi')).toBe('pi');
    expect(harnessGroupForStartRequest('muse')).toBe('muse');
    expect(harnessGroupForStartRequest('codex')).toBe('codex');
    expect(harnessGroupForStartRequest('antigravity')).toBe('antigravity');
    expect(harnessGroupForStartRequest('claude-tmux')).toBe('claude');
    expect(harnessGroupForStartRequest('claude-cli')).toBe('claude');
  });
});

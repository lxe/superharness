import { describe, expect, it } from 'vitest';
import {
  parseCodexJsonlReply,
  parseSummaryReply,
  resolveSummaryProvider,
} from '../src/main/services/sessionSummarizer';

describe('Codex thread summarizer support', () => {
  it('infers codex provider for GPT/Luna models and respects explicit provider overrides', () => {
    expect(resolveSummaryProvider('gpt-6-luna')).toBe('codex');
    expect(resolveSummaryProvider('gpt-6.2-sol')).toBe('codex');
    expect(resolveSummaryProvider('claude-haiku-5-5')).toBe('claude');
    expect(resolveSummaryProvider('claude-haiku-5-5', 'local')).toBe('local');
    expect(resolveSummaryProvider('gpt-6-luna', 'codex')).toBe('codex');
  });

  it('parses codex exec --json output and token usage', () => {
    const stdout = [
      '{"type":"thread.started","thread_id":"01a2a12f-7f87-71b3-98b6-57cf6d7a105e"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{\\"items\\":[{\\"n\\":1,\\"s\\":\\"Done: Restored /mnt/studio NFS mount\\"}]}","phase":"final_answer"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10359,"cached_input_tokens":7040,"cache_write_input_tokens":0,"output_tokens":36,"reasoning_output_tokens":0}}',
    ].join('\n');

    const reply = parseCodexJsonlReply(stdout);
    expect(reply.error).toBeUndefined();
    expect(reply.usage).toEqual({
      inputTokens: 3319,
      cacheReadTokens: 7040,
      cacheCreationTokens: 0,
      outputTokens: 36,
    });
    const map = parseSummaryReply(reply.text);
    expect(map.get(1)).toBe('Done: Restored /mnt/studio NFS mount');
  });

  it('surfaces error events from codex exec --json', () => {
    const stdout = '{"type":"error","message":"Authentication failed"}\n';
    const reply = parseCodexJsonlReply(stdout);
    expect(reply.error).toBe('Authentication failed');
  });
});

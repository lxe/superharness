import { describe, expect, it } from 'vitest';
import {
  applyOpencodePermissionPreset,
  normalizeOpencodePermissionMode,
  opencodeFocus,
  opencodePermissionPresetOf,
  opencodeSessionStats,
  opencodeToolBlock,
  parseOpencodeMessages,
  parseOpencodeModels,
  parseOpencodeModelString,
} from '../src/main/adapters/opencodeAdapter';
import { parseOpencodeSseData } from '../src/main/services/opencodeClient';
import { createDefaultDrivers } from '../src/main/adapters/index';

// Shapes copied from OpenCode 2.3 (`session_message.data` and GET /api/session/{id}/message).
const userMsg = (id: string, text: string, created: number) => ({ id, type: 'user', time: { created }, text });
const shellStep = {
  id: 'msg_a1',
  type: 'assistant',
  time: { created: 1000, completed: 7000 },
  agent: 'build',
  model: { id: 'seaglass-alpha-free', providerID: 'opencode', variant: 'default' },
  content: [
    { type: 'reasoning', text: 'Run the command.' },
    {
      type: 'tool',
      id: 'call_1',
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: 'sleep 5; echo hi' },
        content: [{ type: 'text', text: 'hi\n' }],
        metadata: { status: 'completed', truncated: false, exit: 0 },
      },
      time: { created: 1500, ran: 1600, completed: 6600 },
    },
  ],
  finish: 'tool-calls',
  cost: 0.0012,
  tokens: { input: 20054, output: 18, reasoning: 42, cache: { read: 2048, write: 0 } },
};
const textStep = {
  id: 'msg_a2',
  type: 'assistant',
  time: { created: 7100, completed: 8000 },
  model: { id: 'seaglass-alpha-free', providerID: 'opencode' },
  content: [{ type: 'text', text: 'hi' }],
  finish: 'stop',
  tokens: { input: 20100, output: 2, cache: { read: 0, write: 0 } },
};

describe('OpenCode transcript', () => {
  it('merges the steps of one turn and maps shell calls to command blocks', () => {
    const msgs = parseOpencodeMessages([userMsg('msg_u1', 'run it', 900), shellStep, textStep, { id: 'msg_i', type: 'idle', time: { created: 8100 }, outcome: 'succeeded' }]);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].blocks.map((b) => b.type)).toEqual(['thinking', 'command', 'text']);
    expect(msgs[1].blocks[1]).toMatchObject({ type: 'command', command: 'sleep 5; echo hi', output: 'hi\n', exitCode: 0, status: 'completed', durationMs: 5000 });
    expect(msgs[1].harnessMeta?.model).toBe('opencode/seaglass-alpha-free');
  });

  it('shows a steer as a user message inside the run, in order', () => {
    const msgs = parseOpencodeMessages([userMsg('msg_u1', 'run it', 900), shellStep, userMsg('msg_u2', 'also say banana', 6900), textStep]);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('shows model failures and stopped runs as notices in the thread', () => {
    const failed = { ...textStep, id: 'msg_a3', content: [], finish: 'error', error: { message: 'Provider returned 429: rate limited' } };
    const msgs = parseOpencodeMessages([userMsg('msg_u1', 'hi', 900), failed, { id: 'msg_i', type: 'idle', time: { created: 9000 }, outcome: 'failed' }]);
    expect(msgs.map((m) => [m.role, m.blocks[0]?.type])).toEqual([
      ['user', 'text'],
      ['system', 'notice'],
    ]);
    expect(msgs[1].blocks[0]).toMatchObject({ title: 'opencode/seaglass-alpha-free: Provider returned 429: rate limited' });
    // Without a recorded error, the failed run still says so.
    const bare = parseOpencodeMessages([userMsg('msg_u1', 'hi', 900), { id: 'msg_i', type: 'idle', time: { created: 9000 }, outcome: 'failed' }]);
    expect(bare[1].blocks[0]).toMatchObject({ type: 'notice', title: 'Run failed' });
    const withReason = parseOpencodeMessages([
      userMsg('msg_u1', 'hi', 900),
      { id: 'msg_i', type: 'idle', time: { created: 9000 }, outcome: 'failed', error: { type: 'provider.no-route', message: 'Model unavailable: opencode/x' } },
    ]);
    expect(withReason[1].blocks[0]).toMatchObject({ type: 'notice', title: 'Run failed: Model unavailable: opencode/x' });
  });

  it('maps edits to file changes with OpenCode’s own patch', () => {
    const b = opencodeToolBlock({
      name: 'edit',
      state: { status: 'completed', input: { path: '/x/a.ts', oldString: 'a', newString: 'b' }, metadata: { files: [{ patch: '@@ -1 +1 @@\n-a\n+b' }] } },
    });
    expect(b).toMatchObject({ type: 'file_change', changes: [{ path: '/x/a.ts', kind: 'edit', diff: '@@ -1 +1 @@\n-a\n+b' }], status: 'completed' });
    const running = opencodeToolBlock({ name: 'grep', state: { status: 'running', input: { pattern: 'foo' } } });
    expect(running).toMatchObject({ type: 'tool_call', name: 'grep', status: 'running' });
  });

  it('names the running tool in the working row', () => {
    const msgs = parseOpencodeMessages([
      userMsg('msg_u1', 'go', 900),
      { ...shellStep, content: [{ type: 'tool', name: 'shell', state: { status: 'running', input: { command: 'make' } } }] },
    ]);
    expect(opencodeFocus(msgs)).toBe('Running command');
  });

  it('reads tokens and real cost', () => {
    const stats = opencodeSessionStats(
      { cost: 0.01234, tokens: { input: 40154, output: 20, reasoning: 42, cache: { read: 2048, write: 0 } } },
      [shellStep, textStep]
    );
    expect(stats).toMatchObject({ inputTokens: 40154, outputTokens: 62, cacheReadTokens: 2048, estimatedCostUsd: 0.0123, turnCount: 2, contextUsedTokens: 20102 });
  });
});

describe('OpenCode config', () => {
  it('changes only the catch-all permission rule', () => {
    const rules = [
      { action: 'shell', resource: 'rm *', effect: 'deny' },
      { action: '*', resource: '*', effect: 'ask' },
    ];
    expect(applyOpencodePermissionPreset(rules, 'auto')).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'shell', resource: 'rm *', effect: 'deny' },
    ]);
    expect(applyOpencodePermissionPreset(rules, 'default')).toEqual([{ action: 'shell', resource: 'rm *', effect: 'deny' }]);
    expect(opencodePermissionPresetOf(rules)).toBe('ask');
    expect(opencodePermissionPresetOf([])).toBe('default');
    expect(normalizeOpencodePermissionMode('bypassPermissions')).toBe('auto');
    expect(normalizeOpencodePermissionMode('nope')).toBeUndefined();
  });

  it('lists models as provider/model with variants, never copying credentials', () => {
    const models = parseOpencodeModels(
      [
        { id: 'deepseek/deepseek-v4.1-flash', providerID: 'openrouter', name: 'DeepSeek V4.1 Flash', settings: { apiKey: 'sk-secret' } },
        { id: 'seaglass-alpha-free', providerID: 'opencode', name: 'Seaglass Alpha Free', variants: [{ id: 'low' }, { id: 'high' }], settings: { apiKey: 'public' } },
      ],
      'opencode/seaglass-alpha-free'
    );
    expect(models[0]).toEqual({
      id: 'opencode/seaglass-alpha-free',
      label: 'Seaglass Alpha Free',
      description: 'opencode/seaglass-alpha-free',
      group: 'opencode',
      isDefault: true,
      reasoningLevels: ['low', 'high'],
    });
    expect(JSON.stringify(models)).not.toContain('sk-secret');
    expect(parseOpencodeModelString('openrouter/deepseek/deepseek-v4.1-flash')).toEqual({ providerID: 'openrouter', id: 'deepseek/deepseek-v4.1-flash' });
  });

  it('parses server events and registers the driver', () => {
    expect(parseOpencodeSseData('{"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"hi"}}')).toMatchObject({
      type: 'session.text.delta',
      data: { sessionID: 'ses_1', delta: 'hi' },
    });
    const drivers = createDefaultDrivers();
    expect(drivers.map((d) => d.id)).toContain('opencode');
    for (const d of drivers) d.shutdown?.();
  });
});

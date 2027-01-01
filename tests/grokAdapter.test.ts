import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGrokUndeliverableError,
  createGrokDriver,
  filterGrokRewinds,
  grokDiffText,
  grokTurnState,
  listGrokSessionDirs,
  normalizeGrokPermissionMode,
  readGrokDefaultPermissionMode,
  parseGrokSummary,
  parseGrokUpdateLines,
  parseGrokUpdates,
  readGrokActiveSessions,
  readGrokFollowUpBehavior,
  readGrokModelsCache,
  readGrokSessionStats,
  resolveGrokModelsCachePath,
  unwrapGrokInterjection,
} from '../src/main/adapters/grokAdapter';
import { createDefaultDrivers } from '../src/main/adapters/index';
import { grokPermissionMeta, buildGrokPromptBlocks, describeGrokTurnError, grokLiveToolBlock, pickGrokPermissionOption, summarizeGrokError } from '../src/main/services/grokAcpClient';
import { parseGrokModels, parseGrokModelsDefault, parseGrokModelsOutput } from '../src/main/services/catalogService';
import { parseGrokLatest } from '../src/main/services/harnessUpdates';
import { parseGrokUsageTurns } from '../src/main/services/usageService';
import { readLastUserText } from '../src/main/utils/lastUserText';
import { toolCallFocus } from '../src/main/adapters/toolFocus';

/**
 * Fixtures are real files written by grok 1.0.96 (`grok -p` and `grok agent stdio`) against a
 * local mock of the xAI API, so the shapes are Grok's own: a terminal command, a rate-limited
 * turn, a steered turn followed by a queued prompt, a file write after a model/effort change,
 * and a cancelled turn.
 */
const FIX = path.join(__dirname, 'fixtures', 'grok');
const lines = (name: string, file = 'updates.jsonl') => fs.readFileSync(path.join(FIX, name, file), 'utf8').split('\n');
const parse = (name: string) => parseGrokUpdates(lines(name), `grok:${name}`, 0);
const line = (method: string, update: Record<string, unknown>) =>
  JSON.stringify({ timestamp: 1, method, params: { sessionId: 's', update } });
const user = (text: string, promptIndex?: number) =>
  line('session/update', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: promptIndex === undefined ? undefined : { promptIndex } });
const agent = (text: string) => line('session/update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const rewind = (target: number) => line('_x.ai/session/update', { sessionUpdate: 'rewind_marker', target_prompt_index: target });

const tmpDirs: string[] = [];
const tmp = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('Grok transcript (updates.jsonl)', () => {
  it('renders a terminal command with its output and exit code, then the reply', () => {
    const r = parse('tool-call');
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(r.messages[0].blocks).toEqual([{ type: 'text', text: 'please TOOLME' }]);
    const blocks = r.messages[1].blocks;
    expect(blocks.map((b) => b.type)).toEqual(['thinking', 'command', 'thinking', 'text']);
    expect(blocks[1]).toMatchObject({ type: 'command', command: 'echo hello-from-mock', output: 'hello-from-mock\n', exitCode: 0, status: 'completed' });
    expect(blocks[3]).toEqual({ type: 'text', text: 'The tool ran. Done.' });
    expect(r.lastFocus).toBe('Say hello');
  });

  it('shows a failed model call as a notice, worded like Pi’s', () => {
    const r = parse('rate-limited');
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'system']);
    const notice = r.messages[1].blocks[0];
    expect(notice).toMatchObject({ type: 'notice', title: 'Grok: Rate limited (HTTP 429): Mock: rate limit exceeded for this team' });
    expect(notice.type === 'notice' && notice.detail).toContain('API error (status 429');
  });

  it('unwraps a mid-turn message and keeps the queued prompt as its own turn', () => {
    const r = parse('steered');
    const users = r.messages.filter((m) => m.role === 'user').map((m) => (m.blocks[0] as { text: string }).text);
    // The session was later resumed twice (session/resume, then session/load) with "hello ACP".
    expect(users).toEqual(['SLOWME please', 'steer: also mention cats', 'queued second prompt', 'hello ACP', 'hello ACP']);
    expect(r.messages[1].blocks.find((b) => b.type === 'text')).toMatchObject({ text: expect.stringMatching(/^chunk0 chunk1/) });
  });

  it('renders a file write with Grok’s diff', () => {
    const r = parse('edit-after-config');
    const change = r.messages[1].blocks.find((b) => b.type === 'file_change');
    expect(change).toEqual({
      type: 'file_change',
      changes: [{ path: '/tmp/grok-fixture/ws2/mock-note.txt', kind: 'write', diff: '@@ -1 +1 @@\n+hi' }],
      status: 'completed',
    });
  });

  it('marks a cancelled turn Stopped', () => {
    const r = parse('cancelled');
    const last = r.messages[r.messages.length - 1];
    expect(last.blocks[last.blocks.length - 1]).toEqual({ type: 'notice', title: 'Stopped' });
  });

  it('drops turns abandoned by /rewind (promptIndex and legacy counting)', () => {
    const withIndex = [user('p0', 0), agent('r0'), user('dead', 1), agent('dead-r'), rewind(1), user('p1', 1), agent('r1')];
    const kept = filterGrokRewinds(parseGrokUpdateLines(withIndex, 0)).map((e) => (e.update.content as { text: string }).text);
    expect(kept).toEqual(['p0', 'r0', 'p1', 'r1']);
    const legacy = [user('first'), agent('resp1'), user('dead-branch'), agent('dead-resp'), rewind(1), user('replacement'), agent('rr')];
    const keptLegacy = filterGrokRewinds(parseGrokUpdateLines(legacy, 0)).map((e) => (e.update.content as { text: string }).text);
    expect(keptLegacy).toEqual(['first', 'resp1', 'replacement', 'rr']);
  });

  it('turns a user image into an image block and skips injected context', () => {
    const img = line('session/update', { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }, _meta: { promptIndex: 0 } });
    const r = parseGrokUpdates([user('look', 0), img, user('<system-reminder>x</system-reminder>'), agent('ok')], 'grok:s', 0);
    expect(r.messages[0].blocks).toEqual([
      { type: 'image', path: expect.stringMatching(/^grok-image-/), name: 'image', dataUrl: 'data:image/jpeg;base64,AAAA' },
      { type: 'text', text: 'look' },
    ]);
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('builds a diff from old/new text when Grok sends no hunks', () => {
    expect(grokDiffText([{ type: 'diff', path: '/a.txt', oldText: 'x\ny\n', newText: 'x\nz\n' }])).toEqual({
      path: '/a.txt',
      diff: '-x\n-y\n+x\n+z',
    });
    expect(unwrapGrokInterjection('The user sent a message:\n<user_query>\nhi there\n</user_query>\nIf…')).toBe('hi there');
  });
});

describe('Grok turn state (events.jsonl)', () => {
  it('is idle after turn_ended and running/waiting while a turn is open', () => {
    expect(grokTurnState(lines('tool-call', 'events.jsonl'), 0)).toMatchObject({ open: false, awaitingPermission: false });
    const open = [
      JSON.stringify({ ts: '2026-11-30T19:35:49.206Z', type: 'turn_started' }),
      JSON.stringify({ ts: '2026-11-30T19:35:49.258Z', type: 'tool_started', tool_name: 'run_terminal_command' }),
      JSON.stringify({ ts: '2026-11-30T19:35:49.300Z', type: 'permission_requested', tool_name: 'run_terminal_command' }),
    ];
    expect(grokTurnState(open, 0)).toMatchObject({ open: true, awaitingPermission: true, activeTool: 'run_terminal_command' });
    expect(grokTurnState([...open, JSON.stringify({ ts: '2026-11-30T19:35:50Z', type: 'permission_resolved', decision: 'allow' })], 0)).toMatchObject({
      open: true,
      awaitingPermission: false,
    });
  });
});

describe('Grok discovery', () => {
  it('reads title, cwd, model and effort from summary.json', () => {
    const meta = parseGrokSummary(JSON.parse(fs.readFileSync(path.join(FIX, 'tool-call', 'summary.json'), 'utf8')), '/x/01a22df4', 0);
    expect(meta).toMatchObject({
      nativeId: '01a22df4-d2af-72c2-86b6-3edd4a7b099c',
      cwd: '/tmp/grok-fixture/ws1',
      title: 'please TOOLME',
      model: 'grok-build',
      effort: 'low',
      hidden: false,
      kind: 'headless',
    });
    expect(parseGrokSummary({ info: { id: 'a', cwd: '/' }, session_kind: 'subagent', session_summary: '' }, '/x/a', 0).hidden).toBe(true);
    expect(
      parseGrokSummary({ info: { id: 'f', cwd: '/' }, parent_session_id: 'src', forked_at: '2026-11-30T20:00:03Z' }, '/x/f', 0)
    ).toMatchObject({ parentSessionId: 'src', forkedAt: Date.parse('2026-11-30T20:00:03Z') });
  });

  it('lists session folders with a transcript, newest first, and reads live TUI holders', () => {
    const root = tmp('grok-sessions-');
    const mk = (cwdDir: string, id: string, mtime: number, body = 'x\n') => {
      const d = path.join(root, cwdDir, id);
      fs.mkdirSync(d, { recursive: true });
      if (body) {
        fs.writeFileSync(path.join(d, 'updates.jsonl'), body);
        fs.utimesSync(path.join(d, 'updates.jsonl'), mtime, mtime);
      }
    };
    mk('%2Fa', 'old', 1000);
    mk('%2Fb', 'new', 2000);
    mk('%2Fb', 'empty', 3000, '');
    expect(listGrokSessionDirs(root).map((s) => path.basename(s.dir))).toEqual(['new', 'old']);

    const active = path.join(root, 'active_sessions.json');
    fs.writeFileSync(active, JSON.stringify([
      { session_id: 'live', pid: process.pid, cwd: '/b', opened_at: '2026-11-30T00:00:00Z' },
      { session_id: 'dead', pid: 2 ** 22 + 12345, cwd: '/a', opened_at: '2026-11-30T00:00:00Z' },
    ]));
    expect(readGrokActiveSessions(active).map((a) => a.sessionId)).toEqual(['live']);
  });

  it('reads stats from usage.json and signals.json', () => {
    expect(readGrokSessionStats(path.join(FIX, 'tool-call'))).toMatchObject({
      inputTokens: 2000,
      outputTokens: 40,
      cacheReadTokens: 400,
      totalTokens: 2040,
      estimatedCostUsd: 0.0025,
      turnCount: 1,
      contextUsedTokens: 1026,
      contextWindowTokens: 256000,
    });
  });

  it('returns the newest typed prompt (unwrapping a mid-turn message) for list rows', () => {
    expect(readLastUserText(path.join(FIX, 'steered', 'updates.jsonl'), 'grok')).toBe('hello ACP');
    const d = tmp('grok-last-');
    const f = path.join(d, 'updates.jsonl');
    fs.writeFileSync(f, fs.readFileSync(path.join(FIX, 'steered', 'updates.jsonl'), 'utf8').split('\n').slice(0, 4).join('\n') + '\n');
    expect(readLastUserText(f, 'grok')).toBe('steer: also mention cats');
  });
});

describe('Grok config files', () => {
  it('reads follow_up_behavior and the model cache', () => {
    const d = tmp('grok-home-');
    fs.writeFileSync(path.join(d, 'config.toml'), '[cli]\nchannel = "stable"\n[ui]\nfollow_up_behavior = "steer"\n');
    expect(readGrokFollowUpBehavior(path.join(d, 'config.toml'))).toBe('steer');
    expect(readGrokFollowUpBehavior(path.join(d, 'missing.toml'))).toBe('queue');
    fs.writeFileSync(
      path.join(d, 'models_cache.json'),
      JSON.stringify({
        models: {
          'grok-build': {
            info: {
              id: 'grok-build',
              name: 'grok-build',
              context_window: 256000,
              supports_reasoning_effort: true,
              reasoning_efforts: [{ value: 'low' }, { value: 'medium', default: true }, { value: 'high' }],
            },
          },
          secret: { info: { id: 'secret', hidden: true } },
        },
      })
    );
    const cache = readGrokModelsCache(path.join(d, 'models_cache.json'));
    expect(cache[0]).toMatchObject({ id: 'grok-build', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
    const options = parseGrokModels(cache, parseGrokModelsDefault('Default model: grok-build\n\nAvailable models:\n  * grok-build (default)\n  - grok-4.6\n'));
    expect(options).toEqual([
      {
        id: 'grok-build',
        label: 'grok-build',
        description: 'grok-build · 256K context',
        contextWindowTokens: 256000,
        isDefault: true,
        reasoningLevels: ['low', 'medium', 'high'],
        defaultReasoningLevel: 'medium',
      },
    ]);
  });

  it('parses Grok 2.0 unified agent-host models_cache.json and merges live grok models output', () => {
    const d = tmp('grok-unified-');
    const legacyPath = path.join(d, 'models_cache.json');
    const agentHostDir = path.join(d, 'agent-host');
    fs.mkdirSync(agentHostDir, { recursive: true });
    const unifiedPath = path.join(agentHostDir, 'models_cache.json');

    fs.writeFileSync(legacyPath, JSON.stringify({ models: { 'grok-4.5': { info: { id: 'grok-4.5', name: 'Grok 4.5' } } } }));
    const oldTime = new Date('2026-12-09T17:50:47Z');
    fs.utimesSync(legacyPath, oldTime, oldTime);

    fs.writeFileSync(
      unifiedPath,
      JSON.stringify({
        grok_version: '2.0.31',
        models: {
          '0000': {
            name: 'default',
            clientDisplayName: 'Auto',
            supportsThinking: false,
            variants: [{ displayName: 'Auto', isDefaultNonMaxConfig: true }],
          },
          '0001': {
            name: 'grok-4.7',
            clientDisplayName: 'Grok 4.7',
            contextTokenLimit: 256000,
            parameterDefinitions: [
              {
                id: 'reasoning_effort',
                parameterType: {
                  enumParameter: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
                },
              },
            ],
            variants: [
              { isDefaultNonMaxConfig: true, parameterValues: [{ id: 'reasoning_effort', value: 'high' }] },
            ],
          },
          '0002': {
            name: 'gpt-6.2-sol',
            clientDisplayName: 'GPT-6.2 Sol',
            contextTokenLimit: 272000,
            parameterDefinitions: [
              {
                id: 'reasoning',
                parameterType: {
                  enumParameter: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
                },
              },
            ],
            variants: [
              { isDefaultNonMaxConfig: true, parameterValues: [{ id: 'reasoning', value: 'high' }] },
            ],
          },
        },
      })
    );

    expect(resolveGrokModelsCachePath(d)).toBe(unifiedPath);
    const cache = readGrokModelsCache(unifiedPath);
    expect(cache.map((m) => m.id)).toEqual(['default', 'grok-4.7', 'gpt-6.2-sol']);
    expect(cache[1]).toMatchObject({
      id: 'grok-4.7',
      name: 'Grok 4.7',
      contextWindow: 256000,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(cache[2]).toMatchObject({
      id: 'gpt-6.2-sol',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
    });

    const parsedLive = parseGrokModelsOutput(
      'You are logged in with cursor.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  - default\n  * grok-4.7 (default)\n  - grok-5-beta\n  - gpt-6.2-sol\n'
    );
    expect(parsedLive).toEqual({
      defaultId: 'grok-4.7',
      ids: ['default', 'grok-4.7', 'grok-5-beta', 'gpt-6.2-sol'],
    });

    const merged = parseGrokModels(cache, parsedLive.defaultId, parsedLive.ids);
    expect(merged.map((m) => m.id)).toEqual(['grok-4.7', 'default', 'grok-5-beta', 'gpt-6.2-sol']);
    expect(merged[0]).toMatchObject({
      id: 'grok-4.7',
      label: 'Grok 4.7',
      isDefault: true,
      contextWindowTokens: 256000,
      reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningLevel: 'high',
    });
    expect(merged[2]).toEqual({
      id: 'grok-5-beta',
      label: 'grok-5-beta',
      description: 'grok-5-beta',
      isDefault: false,
    });

    // Unauthenticated stub does not clobber cached models.
    const unauth = parseGrokModelsOutput(
      'You are not authenticated.\n\nDefault model: default\n\nAvailable models:\n  * default (default)\n'
    );
    expect(unauth).toEqual({ defaultId: undefined, ids: [] });
    expect(parseGrokModels(cache, unauth.defaultId, unauth.ids).map((m) => m.id)).toEqual([
      'default',
      'grok-4.7',
      'gpt-6.2-sol',
    ]);
  });

  it('parses grok update --check and per-turn spend', () => {
    expect(parseGrokLatest('Grok Build - v1.0.96 (latest: 1.0.97) [stable]')).toBe('1.0.97');
    expect(parseGrokUsageTurns(path.join(FIX, 'steered', 'usage.json'))).toEqual([
      { ts: Date.parse('2026-11-30T19:37:56.910854173+00:00'), spendUsd: 0.0024691356, tokens: 2040 },
      { ts: Date.parse('2026-11-30T19:37:56.933273936+00:00'), spendUsd: 0.0012345678, tokens: 1020 },
      { ts: Date.parse('2026-11-30T19:39:33.645501619+00:00'), spendUsd: 0.0012345678, tokens: 1020 },
      { ts: Date.parse('2026-11-30T19:39:35.311887249+00:00'), spendUsd: 0.0012345678, tokens: 1020 },
    ]);
  });
});

describe('Grok ACP helpers', () => {
  it('auto-approves permission prompts in YOLO mode (preferring allow_always)', () => {
    expect(
      pickGrokPermissionOption({
        options: [
          { optionId: 'r', kind: 'reject_once' },
          { optionId: 'aa', kind: 'allow_always' },
          { optionId: 'a1', kind: 'allow_once' },
        ],
      })
    ).toBe('aa');
    expect(
      pickGrokPermissionOption({
        options: [
          { optionId: 'r', kind: 'reject_once' },
          { optionId: 'a1', kind: 'allow_once' },
        ],
      })
    ).toBe('a1');
  });

  it('words turn errors and builds prompt blocks', () => {
    const err = { message: 'Rate limited', data: 'API error (status 429 Too Many Requests): rate_limited: slow down', model: 'grok-build' };
    expect(describeGrokTurnError(err)).toBe('grok-build: Rate limited (HTTP 429): slow down');
    expect(summarizeGrokError({ data: 'request error: dns error' })).toBe('request error: dns error');
    const d = tmp('grok-img-');
    fs.writeFileSync(path.join(d, 'a.png'), 'png');
    expect(buildGrokPromptBlocks('hi', [{ id: '1', name: 'a.png', path: path.join(d, 'a.png'), mimeType: 'image/png' }])).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' },
    ]);
  });

  it('shows a starting tool call in the live overlay and names Grok tools in the working row', () => {
    expect(
      grokLiveToolBlock({
        toolCallId: 'c',
        title: 'run_terminal_command',
        rawInput: { command: 'ls' },
        _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } },
      })
    ).toEqual({ type: 'command', command: 'ls', status: 'running' });
    expect(toolCallFocus('run_terminal_command', { command: 'ls -la' })).toBe('$ ls -la');
    expect(toolCallFocus('search_replace', { file_path: '/a/b.ts' })).toBe('Editing b.ts');
  });
});

describe('Grok driver', () => {
  it('is registered and maps permission modes to Grok’s', async () => {
    expect(createDefaultDrivers().some((d) => d.id === 'grok')).toBe(true);
    const driver = createGrokDriver();
    const session = { id: 'grok:x', nativeId: 'x', cwd: '/tmp', title: 't' } as never;
    const res = await driver.applySessionConfig!(session, { permissionMode: 'yolo', reasoningEffort: 'high' }, {} as never);
    expect(res.find((r) => r.field === 'permissionMode')).toMatchObject({ status: 'next_message', value: 'always-approve' });
    expect(res.find((r) => r.field === 'reasoningEffort')).toMatchObject({ status: 'next_message', value: 'high' });
    expect(buildGrokUndeliverableError('Fix it')).toContain('"Fix it"');
    expect(normalizeGrokPermissionMode('bypassPermissions')).toBe('always-approve');
    expect(normalizeGrokPermissionMode('auto-review')).toBe('auto');
    const d = tmp('grok-perm-');
    fs.writeFileSync(path.join(d, 'c.toml'), '[ui]\npermission_mode = "auto"\n');
    expect(readGrokDefaultPermissionMode(path.join(d, 'c.toml'))).toBe('auto');
    expect(readGrokDefaultPermissionMode(path.join(d, 'none.toml'))).toBe('always-approve');
    expect(grokPermissionMeta('always-approve')).toEqual({ yoloMode: true, autoMode: false });
    expect(grokPermissionMeta('auto')).toEqual({ yoloMode: false, autoMode: true });
    driver.shutdown?.();
  });
});

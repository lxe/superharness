import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  decodeAntigravityStepPayload,
  loadAntigravityTranscript,
  parseAntigravityJsonlLines,
  readAntigravityNativeQueue,
} from '../src/main/adapters/antigravityAdapter';
import {
  createClaudeDriver,
  inspectClaudeBackgroundSubagents,
  inspectClaudeLiveChildTasks,
  loadClaudeTranscript,
  parseClaudeJsonlLines,
  parseClaudeStreamLine,
  parseClaudeTaskOutputPath,
  readClaudeSessionPidStatus,
  resolveClaudeDispatchGuard,
} from '../src/main/adapters/claudeAdapter';
import {
  coalesceCodexItemRows,
  getCodexTranscriptFingerprint,
  isCodexActiveWriterError,
  loadCodexTranscriptFromPaths,
  parseCodexQueuedPayload,
  queryCodexThreadRows,
  resolveCodexThreadEffort,
} from '../src/main/adapters/codexAdapter';
import { extractAttachedImagesFromText } from '../src/main/adapters/types';
import {
  captureStreamTurnBaseline,
  isTranscriptEquivalent,
  resolveVisibleStreamingOverlay,
} from '../src/renderer/utils/transcriptCache';
import { closeSqlitePool } from '../src/main/utils/sqlite';
import {
  inferWeeklyResetFromSamples,
  parseAntigravityCliUsageJson,
} from '../src/main/services/usageService';
import {
  computeWindowPace,
  pickHeroWindow,
} from '../src/renderer/components/HarnessUsageHoverCard';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-adapters-test-'));

afterAll(() => {
  closeSqlitePool();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Claude transcript parsing & tail parity', () => {
  it('parses tool calls, AskUserQuestion answers, local commands, queue ops, and unique IDs', () => {
    const lines = [
      // Telemetry noise skipped by pre-filter
      JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(500) }),
      JSON.stringify({ type: 'file-history-snapshot', files: [] }),
      // Local command caveat (hidden) + /effort command + stdout (coalesced into system notice)
      JSON.stringify({
        type: 'user',
        uuid: 'u-cav',
        timestamp: 1000,
        message: { role: 'user', content: '<local-command-caveat>caveat</local-command-caveat>' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-cmd',
        timestamp: 1001,
        message: {
          role: 'user',
          content: '<command-name>/effort</command-name><command-args>medium</command-args>',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-out',
        timestamp: 1002,
        message: {
          role: 'user',
          content: '<local-command-stdout>Effort set to medium</local-command-stdout>',
        },
      }),
      // Human prompt
      JSON.stringify({
        type: 'user',
        uuid: 'dup-id',
        timestamp: 1010,
        message: { role: 'user', content: 'Run ls and ask me a question' },
      }),
      // Assistant runs Bash + AskUserQuestion
      JSON.stringify({
        type: 'assistant',
        uuid: 'dup-id',
        timestamp: 1020,
        message: {
          role: 'assistant',
          model: 'claude-opus-4',
          content: [
            { type: 'thinking', thinking: 'Checking directory' },
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls -la' } },
            {
              type: 'tool_use',
              id: 'tu-q1',
              name: 'AskUserQuestion',
              input: {
                questions: [{ question: 'Pick a color?', options: [{ label: 'Blue' }, { label: 'Green' }] }],
              },
            },
          ],
        },
      }),
      // Tool results (Bash output + answered question)
      JSON.stringify({
        type: 'user',
        uuid: 'u-tr',
        timestamp: 1030,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'file1.ts\nfile2.ts' },
            {
              type: 'tool_result',
              tool_use_id: 'tu-q1',
              content: 'User has answered your questions: "Pick a color?"="Blue"',
            },
          ],
        },
      }),
      // Final assistant text coalesced into same assistant turn
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-final',
        timestamp: 1040,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Great, going with Blue!' }] },
      }),
      // Queue operations: enqueue 2, dequeue 1 -> 1 remaining
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'First queued', timestamp: 1050 }),
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'Second queued', timestamp: 1051 }),
      JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: 1052 }),
    ];

    const res = parseClaudeJsonlLines(lines, 'claude-desktop:test', 2000, 60);
    // 1 system notice + 1 user + 1 coalesced assistant + 1 mid-turn steer still pending
    expect(res.messages).toHaveLength(4);
    expect(res.messages[3]).toMatchObject({ role: 'user', blocks: [{ type: 'text', text: 'Second queued' }] });
    // Unique IDs even with duplicate uuid
    const ids = res.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);

    expect(res.messages[0].role).toBe('system');
    expect(res.messages[0].blocks[0]).toMatchObject({
      type: 'notice',
      title: '/effort medium',
      detail: 'Effort set to medium',
    });

    const assistant = res.messages[2];
    expect(assistant.role).toBe('assistant');
    const cmd = assistant.blocks.find((b) => b.type === 'command');
    expect(cmd).toMatchObject({ command: 'ls -la', output: 'file1.ts\nfile2.ts', status: 'completed' });

    const q = assistant.blocks.find((b) => b.type === 'question');
    expect(q).toBeDefined();
    if (q?.type === 'question') {
      expect(q.answered).toBe(true);
      expect(q.questions[0].answer).toBe('Blue');
    }

    expect(res.liveActivity?.queuedMessages).toBeUndefined();
  });

  it('matches tail messages identically on multi-MB truncated Claude JSONL', async () => {
    const file = path.join(tmpDir, 'claude-large.jsonl');
    const allLines: string[] = [];
    for (let i = 0; i < 180; i++) {
      // Interleave realistic noise lines so file exceeds initial 768KB window
      allLines.push(JSON.stringify({ type: 'api-request-blob', seq: i, data: 'N'.repeat(12_000) }));
      allLines.push(
        JSON.stringify({
          type: 'user',
          uuid: `u-${i}`,
          timestamp: 10_000 + i * 2,
          message: { role: 'user', content: `User prompt #${i}` },
        })
      );
      allLines.push(
        JSON.stringify({
          type: 'assistant',
          uuid: `a-${i}`,
          timestamp: 10_001 + i * 2,
          message: { role: 'assistant', content: [{ type: 'text', text: `Assistant reply #${i}` }] },
        })
      );
    }
    fs.writeFileSync(file, allLines.join('\n') + '\n', 'utf8');

    const full = parseClaudeJsonlLines(allLines, 'claude-cli:large', Date.now(), 20);
    const tail = await loadClaudeTranscript('claude-cli:large', 'large', file, tmpDir, 20);

    expect(tail.messages).toHaveLength(20);
    expect(tail.hasMore).toBe(true);
    expect(tail.totalCount).toBeGreaterThan(20);
    expect(tail.messages.map((m) => m.id)).toEqual(full.messages.map((m) => m.id));
    expect(tail.messages.map((m) => m.blocks)).toEqual(full.messages.map((m) => m.blocks));
  });

  it('forwards valid session permissionMode to claude --resume in stream worker and CLI args', async () => {
    const { buildClaudeStreamWorkerArgs } = await import('../src/main/services/claudeStreamClient');
    const { buildClaudeResumeArgs } = await import('../src/main/adapters/claudeAdapter');

    const workerArgs = buildClaudeStreamWorkerArgs({
      nativeSessionId: 'abc-123',
      permissionMode: 'bypassPermissions',
    });
    expect(workerArgs).toContain('--permission-mode');
    expect(workerArgs).toContain('bypassPermissions');
    expect(workerArgs).toContain('--resume');
    expect(workerArgs).toContain('abc-123');
    expect(workerArgs).toContain('--input-format');
    expect(workerArgs).toContain('stream-json');

    const resumeArgs = buildClaudeResumeArgs(
      { nativeId: 'abc-123', permissionMode: 'bypassPermissions' },
      'Hello Claude'
    );
    expect(resumeArgs).toContain('--permission-mode');
    expect(resumeArgs).toContain('bypassPermissions');
    expect(resumeArgs).toContain('--resume');
    expect(resumeArgs).toContain('abc-123');
  });
});

describe('Antigravity transcript parsing & tail parity', () => {
  it('deduplicates repeated step_index IDs, pairs command outputs, and marks ask_question answered', () => {
    const lines = [
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        created_at: 1000,
        content: '<USER_REQUEST>\nBuild a fast cache\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        created_at: 1010,
        thinking: 'Let me check files',
        tool_calls: [
          { name: 'update_focus', args: { focus: 'Checking cache' } },
          {
            name: 'update_steps',
            args: { steps: [{ title: 'Build cache', status: 'in_progress' }] },
          },
          { name: 'run_command', args: { CommandLine: 'npm test' } },
          {
            name: 'ask_question',
            args: {
              questions: [
                { question: 'Cache size?', options: ['32', '64'] },
                { question: 'Enable prefetch?', options: ['Yes', 'No'] },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 12,
        type: 'GENERIC',
        created_at: 1020,
        content: 'Created At: 2026-11-25\nA1: 64\nA2: Yes',
      }),
      JSON.stringify({
        step_index: 13,
        type: 'GENERIC',
        created_at: 1025,
        content: 'All 12 tests passed',
      }),
      // Duplicate step_index on next user/assistant turn (regression for unexpandable trace groups)
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        created_at: 1030,
        content: 'Looks great!',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        created_at: 1040,
        content: 'Done!',
      }),
    ];

    const res = parseAntigravityJsonlLines(lines, 'antigravity:test', Date.now(), 60);
    expect(res.messages).toHaveLength(4);
    const ids = res.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(4);

    const firstAssistant = res.messages[1];
    const qBlock = firstAssistant.blocks.find((b) => b.type === 'question');
    expect(qBlock?.type).toBe('question');
    if (qBlock?.type === 'question') {
      expect(qBlock.answered).toBe(true);
      expect(qBlock.questions[0].answer).toBe('64');
      expect(qBlock.questions[1].answer).toBe('Yes');
    }
    // New USER_INPUT clears stale focus & steps from the earlier turn
    expect(res.liveActivity?.steps).toBeUndefined();
    expect(res.liveActivity?.focus).toBeUndefined();
    expect(res.liveActivity?.isWorking).toBe(false);

    // Within an active turn (before the next USER_INPUT), focus & steps are preserved
    const activeTurn = parseAntigravityJsonlLines(lines.slice(0, 4), 'antigravity:active', Date.now(), 60);
    expect(activeTurn.liveActivity?.steps?.[0]).toEqual({ title: 'Build cache', status: 'in_progress' });
    expect(activeTurn.liveActivity?.focus).toBe('Checking cache');
    expect(activeTurn.liveActivity?.isWorking).toBe(true);
  });

  it('loads multi-MB Antigravity transcript via progressive tail reader', async () => {
    const file = path.join(tmpDir, 'agy-large.jsonl');
    const lines: string[] = [];
    for (let i = 0; i < 120; i++) {
      lines.push(
        JSON.stringify({
          step_index: i * 2,
          type: 'USER_INPUT',
          created_at: 1000 + i * 2,
          content: `<USER_REQUEST>Question ${i}</USER_REQUEST>`,
        })
      );
      lines.push(
        JSON.stringify({
          step_index: i * 2 + 1,
          type: 'PLANNER_RESPONSE',
          created_at: 1001 + i * 2,
          thinking: 'T'.repeat(6000),
          content: `Answer ${i}`,
        })
      );
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

    const tail = await loadAntigravityTranscript('large', file, 16);
    expect(tail.messages).toHaveLength(16);
    expect(tail.hasMore).toBe(true);
    const lastBlock = tail.messages[15].blocks.find((b) => b.type === 'text');
    expect(lastBlock).toEqual({ type: 'text', text: 'Answer 119' });
  });

  it('tracks Antigravity running background tasks accurately across CHECKPOINT, start, finish, and kill', () => {
    const lines = [
      // Pre-checkpoint task that should be cleared by CHECKPOINT snapshot
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: 1000,
        content: 'Tool is running as a background task with task id: conv-1/task-5',
      }),
      // Checkpoint resets active task map to task-10 + task-11
      JSON.stringify({
        step_index: 50,
        type: 'CHECKPOINT',
        created_at: 2000,
        content: `# Running Background Tasks\n{\n  "taskId": "conv-1/task-10",\n  "toolName": "run_command",\n  "toolSummary": "Start Storybook",\n  "description": "npm run storybook",\n  "logUri": "file:///tmp/task-10.log",\n  "isDaemon": true\n}\n{\n  "taskId": "conv-1/task-11",\n  "toolName": "run_command",\n  "toolSummary": "Old electron",\n  "description": "node launch.mjs",\n  "logUri": "file:///tmp/task-11.log",\n  "isDaemon": true\n}`,
      }),
      // New task started after checkpoint
      JSON.stringify({
        step_index: 60,
        type: 'PLANNER_RESPONSE',
        created_at: 3000,
        tool_calls: [
          {
            name: 'run_command',
            args: {
              toolSummary: 'Launch Electron',
              CommandLine: 'node scripts/launch-electron.mjs .',
              IsDaemon: true,
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 61,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: 3001,
        content:
          'Tool is running as a background task with task id: conv-1/task-61\nTask logs are available at: file:///tmp/task-61.log',
      }),
      // Old task-11 finishes
      JSON.stringify({
        step_index: 62,
        type: 'SYSTEM_MESSAGE',
        created_at: 3005,
        content: '<SYSTEM_MESSAGE>Task id "conv-1/task-11" finished with result: exit 0</SYSTEM_MESSAGE>',
      }),
    ];

    const res = parseAntigravityJsonlLines(lines, 'antigravity:conv-1', Date.now(), 40);
    expect(res.liveActivity?.runningTasks).toHaveLength(2);
    expect(res.liveActivity?.runningTasks?.map((t) => t.id)).toEqual([
      'conv-1/task-10',
      'conv-1/task-61',
    ]);
    expect(res.liveActivity?.runningTasks?.[0]).toMatchObject({
      summary: 'Start Storybook',
      logPath: '/tmp/task-10.log',
      isDaemon: true,
    });
    expect(res.liveActivity?.runningTasks?.[1]).toMatchObject({
      summary: 'Launch Electron',
      logPath: '/tmp/task-61.log',
      isDaemon: true,
    });
  });

  it('parses live Antigravity quota and credits from agy -p /usage and /credits JSON', () => {
    const usageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.94,
                  reset_time: '2026-12-02T20:26:40Z',
                },
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.77,
                  reset_time: '2026-11-26T01:26:40Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: '3p-5h',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });
    const creditsJson = JSON.stringify({
      status: 'SUCCESS',
      command: { name: 'credits', data: { remaining_credits: 250 } },
    });

    const parsed = parseAntigravityCliUsageJson(usageJson, creditsJson);
    expect(parsed.creditsBalance).toBe(250);
    expect(parsed.windows).toHaveLength(4);
    expect(parsed.windows[0]).toMatchObject({
      id: 'five_hour',
      label: 'Gemini · 5h limit',
      usedPercent: 23,
    });
    expect(parsed.windows[0].resetsAt).toBe(Date.parse('2026-11-26T01:26:40Z'));
    expect(parsed.windows[1]).toMatchObject({
      id: 'weekly',
      label: 'Gemini · Weekly',
      usedPercent: 6,
    });
    // Epoch-zero reset timestamps should be omitted cleanly
    expect(parsed.windows[2].resetsAt).toBeUndefined();
    expect(parsed.windows[2].usedPercent).toBe(0);
  });
});

describe('Codex SQLite paginated loading & fingerprinting', () => {
  it('filters orphan metadata-only threads before applying the discovery limit', async () => {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const dbPath = path.join(tmpDir, 'codex-visibility.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, originator TEXT,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT,
        model TEXT, reasoning_effort TEXT, git_branch TEXT, archived INTEGER DEFAULT 0,
        is_pinned INTEGER DEFAULT 0, tokens_used INTEGER DEFAULT 0,
        project_id TEXT, thread_section_id TEXT, has_user_event INTEGER DEFAULT 0
      );
      INSERT INTO threads (id, updated_at_ms, originator, has_user_event, title, is_pinned, source, archived)
      VALUES ('orphan', 8000, 'super-harness', 0, '', 0, 'vscode', 0),
             ('image-only', 7000, 'super-harness', 1, '', 0, 'vscode', 0),
             ('named', 6000, 'super-harness', 0, 'Named conversation', 0, 'vscode', 0),
             ('pinned', 5000, 'super-harness', 0, '', 1, 'vscode', 0),
             ('child', 4000, 'super-harness', 0, '', 0, 'subagent', 0),
             ('archive', 3000, 'super-harness', 0, '', 0, 'vscode', 1);
    `);
    db.close();
    expect((await queryCodexThreadRows(dbPath, 2, false)).map((row) => row.id)).toEqual(['image-only', 'named']);
    expect((await queryCodexThreadRows(dbPath, 10, false)).map((row) => row.id)).toEqual(['image-only', 'named', 'pinned', 'child']);
    expect((await queryCodexThreadRows(dbPath, 10, false, ['orphan'])).map((row) => row.id)).toContain('orphan');
    expect((await queryCodexThreadRows(dbPath, 10, true)).map((row) => row.id)).toContain('archive');
  });

  it('queries indexed tail rows in DESC order, reverses to ASC, reads native queue, and updates fingerprint', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void };
    };

    const historyDb = path.join(tmpDir, 'thread_history_1.sqlite');
    const queueDb = path.join(tmpDir, 'queue_1.sqlite');

    const hdb = new DatabaseSync(historyDb);
    hdb.exec(`
      CREATE TABLE thread_items (
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        rollout_ordinal INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        item_json TEXT NOT NULL,
        item_type TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id, rollout_ordinal);
      BEGIN;
    `);

    const insertItem = hdb.prepare(
      'INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    let ordinal = 1;
    for (let t = 0; t < 150; t++) {
      const turnId = `turn-${t}`;
      insertItem.run(
        'thr-1',
        turnId,
        `u-${t}`,
        ordinal++,
        10000 + t * 10,
        JSON.stringify({ content: [{ text: `Codex user ${t}` }] }),
        'userMessage'
      );
      insertItem.run(
        'thr-1',
        turnId,
        `r-${t}`,
        ordinal++,
        10001 + t * 10,
        JSON.stringify({ summary: [`Thinking ${t}`] }),
        'reasoning'
      );
      insertItem.run(
        'thr-1',
        turnId,
        `a-${t}`,
        ordinal++,
        10002 + t * 10,
        JSON.stringify({ text: `Codex reply ${t}` }),
        'agentMessage'
      );
    }
    hdb.exec('COMMIT;');
    hdb.close();

    const qdb = new DatabaseSync(queueDb);
    qdb.exec(`
      CREATE TABLE queued_items (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        queue_order INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `);
    qdb
      .prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?)')
      .run('q1', 'thr-1', 1, JSON.stringify({ text: 'Follow up after tests' }), 99999);
    qdb.close();

    const dbs = { historyDb, queueDb };
    const fp1 = await getCodexTranscriptFingerprint('thr-1', undefined, dbs);
    const res = await loadCodexTranscriptFromPaths('thr-1', undefined, 20, dbs);

    expect(res.messages).toHaveLength(20);
    expect(res.hasMore).toBe(true);
    expect(res.totalCount).toBeGreaterThan(20);
    // Verify chronological ASC ordering ending at turn 149
    expect(res.messages[18].role).toBe('user');
    expect(res.messages[18].blocks[0]).toEqual({ type: 'text', text: 'Codex user 149' });
    expect(res.messages[19].role).toBe('assistant');
    expect(res.messages[19].blocks).toHaveLength(2); // reasoning + agentMessage coalesced
    expect(res.messages[19].blocks[1]).toEqual({ type: 'text', text: 'Codex reply 149' });

    // Verify native queue item loaded
    expect(res.liveActivity?.queuedMessages).toHaveLength(1);
    expect(res.liveActivity?.queuedMessages?.[0].text).toBe('Follow up after tests');

    // Verify fingerprint invalidates when a new item is appended
    closeSqlitePool();
    const hdb2 = new DatabaseSync(historyDb);
    hdb2
      .prepare(
        'INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'thr-1',
        'turn-150',
        'u-150',
        ordinal++,
        999999,
        JSON.stringify({ content: [{ text: 'Brand new prompt' }] }),
        'userMessage'
      );
    hdb2.close();

    const fp2 = await getCodexTranscriptFingerprint('thr-1', undefined, dbs);
    expect(fp2).not.toBe(fp1);
  });

  it('reads reasoning_effort from Codex state SQLite, handles legacy schemas, and preserves freshly started effort', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec: (s: string) => void; close: () => void };
    };

    const modernDb = path.join(tmpDir, 'codex_state_modern.sqlite');
    const mdb = new DatabaseSync(modernDb);
    mdb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, originator TEXT,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT,
        model TEXT, reasoning_effort TEXT, git_branch TEXT, archived INTEGER DEFAULT 0,
        is_pinned INTEGER DEFAULT 0, tokens_used INTEGER DEFAULT 0,
        project_id TEXT, thread_section_id TEXT
      );
      INSERT INTO threads (id, created_at_ms, updated_at_ms, cwd, title, model, reasoning_effort)
      VALUES ('t-med', 1000, 2000, '/tmp', 'Medium thread', 'gpt-6.2-sol', 'medium'),
             ('t-high', 1000, 3000, '/tmp', 'High thread', 'gpt-6.2-sol', 'HIGH');
    `);
    mdb.close();

    const rows = await queryCodexThreadRows(modernDb, 10, false);
    expect(rows.map((r) => [r.id, r.reasoning_effort])).toEqual([
      ['t-high', 'HIGH'],
      ['t-med', 'medium'],
    ]);

    const legacyDb = path.join(tmpDir, 'codex_state_legacy.sqlite');
    const ldb = new DatabaseSync(legacyDb);
    ldb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, originator TEXT,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT,
        model TEXT, git_branch TEXT, archived INTEGER DEFAULT 0,
        is_pinned INTEGER DEFAULT 0, tokens_used INTEGER DEFAULT 0,
        project_id TEXT, thread_section_id TEXT
      );
      INSERT INTO threads (id, created_at_ms, updated_at_ms, cwd, title, model)
      VALUES ('t-legacy', 1000, 2000, '/tmp', 'Legacy thread', 'gpt-5.4');
    `);
    ldb.close();

    const legacyRows = await queryCodexThreadRows(legacyDb, 10, false);
    expect(legacyRows).toHaveLength(1);
    expect(legacyRows[0].id).toBe('t-legacy');
    expect(legacyRows[0].reasoning_effort).toBeNull();

    const started = new Map([['t-new', { effort: 'medium', startedAt: 10_000 }]]);
    // Holds freshly started effort while SQLite has not written it yet
    expect(resolveCodexThreadEffort('t-new', null, started, 11_000)).toBe('medium');
    expect(started.has('t-new')).toBe(true);
    // Clears the temporary cache once SQLite catches up
    expect(resolveCodexThreadEffort('t-new', 'MEDIUM', started, 11_500)).toBe('medium');
    expect(started.has('t-new')).toBe(false);
    // Yields to SQLite after grace expiry so later Codex Desktop edits win
    started.set('t-desk', { effort: 'medium', startedAt: 10_000 });
    expect(resolveCodexThreadEffort('t-desk', 'high', started, 20_000)).toBe('high');
    expect(started.has('t-desk')).toBe(false);
  });

  it('infers Claude weekly reset timestamps and computes hero window + pace projection', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const resetT = 1795384800000;
    const now = resetT + 3 * DAY; // ~43% through the 7-day window

    const nextReset = inferWeeklyResetFromSamples(
      [
        { t: resetT - 60_000, u: { sd: 98 } },
        { t: resetT, u: { sd: 0 } },
        { t: now, u: { sd: 32 } },
      ],
      now
    );
    expect(nextReset).toBe(resetT + 7 * DAY);

    const { hero, secondary } = pickHeroWindow([
      { id: 'five_hour', label: '5-hour session', usedPercent: 0, windowMinutes: 300 },
      {
        id: 'weekly',
        label: 'Weekly limit',
        usedPercent: 32,
        resetsAt: nextReset,
        windowMinutes: 10080,
      },
      { id: 'extra', label: 'Extra usage', usedPercent: 45 },
    ]);
    // Extra usage is overflow, so Weekly limit (32%) wins as hero over 5-hour (0%)
    expect(hero?.id).toBe('weekly');
    expect(secondary.map((w) => w.id)).toEqual(['five_hour', 'extra']);

    const pace = computeWindowPace(hero!, now);
    expect(pace).not.toBeNull();
    expect(Math.round(pace!.elapsedPercent)).toBe(43);
    expect(pace!.projectedPercent).toBe(75);
    expect(pace!.windowWord).toBe('week');
  });

  it('detects Codex active-writer and active-turn errors for automatic codex queue fallback', () => {
    expect(
      isCodexActiveWriterError(
        'Error: thread/resume failed: thread 01a214d5-7edc-7480-8b89-f270e244701a already has an active writer (code -32600)'
      )
    ).toBe(true);
    expect(
      isCodexActiveWriterError('Error: remote thread already has an active turn')
    ).toBe(true);
    expect(isCodexActiveWriterError('Error: network timeout')).toBe(false);
  });

  it('decodes Antigravity native queued user messages from .system_generated/messages and ignores read or task items', async () => {
    const encodeVarint = (n: number): Buffer => {
      const bytes: number[] = [];
      let v = n;
      do {
        let b = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) b |= 0x80;
        bytes.push(b);
      } while (v > 0);
      return Buffer.from(bytes);
    };
    const protoBytes = (field: number, payload: Buffer): Buffer =>
      Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
    const protoStr = (field: number, s: string): Buffer => protoBytes(field, Buffer.from(s, 'utf8'));
    const buildStepPayload = (text: string, imgPath?: string): string => {
      const userInputParts: Buffer[] = [protoStr(2, text)];
      if (imgPath) {
        const media = Buffer.concat([
          protoStr(1, 'image/png'),
          protoStr(4, 'screenshot.png'),
          protoStr(5, imgPath),
        ]);
        userInputParts.push(protoBytes(9, media));
      }
      const userInput = Buffer.concat(userInputParts);
      const step = Buffer.concat([
        encodeVarint((1 << 3) | 0),
        encodeVarint(14),
        protoBytes(19, userInput),
      ]);
      return step.toString('base64');
    };

    const decoded = decodeAntigravityStepPayload(
      buildStepPayload('Check queue sync', '/tmp/mock-shot.png')
    );
    expect(decoded.text).toBe('Check queue sync');
    expect(decoded.attachments).toHaveLength(1);
    expect(decoded.attachments[0]).toMatchObject({
      name: 'screenshot.png',
      path: '/tmp/mock-shot.png',
      mimeType: 'image/png',
    });

    const convRoot = path.join(tmpDir, 'agy-queue-conv', '.system_generated');
    const logsDir = path.join(convRoot, 'logs');
    const msgsDir = path.join(convRoot, 'messages');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(msgsDir, { recursive: true });

    const transcriptFile = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: 1000,
        content: '<USER_REQUEST>Initial prompt</USER_REQUEST>',
      }) + '\n'
    );

    fs.writeFileSync(
      path.join(msgsDir, 'read.json'),
      JSON.stringify({ 'msg-read': true, 'task-done': true })
    );
    fs.writeFileSync(
      path.join(msgsDir, 'msg-read.json'),
      JSON.stringify({
        id: 'msg-read',
        sender: 'user',
        timestamp: '2026-11-26T00:01:00Z',
        stepPayload: buildStepPayload('Already consumed'),
      })
    );
    fs.writeFileSync(
      path.join(msgsDir, 'msg-task-unread.json'),
      JSON.stringify({
        id: 'msg-task-unread',
        sender: 'agy-queue-conv/task-99',
        timestamp: '2026-11-26T00:02:00Z',
        content: 'Background task finished',
      })
    );
    fs.writeFileSync(
      path.join(msgsDir, 'msg-q2.json'),
      JSON.stringify({
        id: 'msg-q2',
        sender: 'user',
        timestamp: '2026-11-26T00:04:00Z',
        stepPayload: buildStepPayload('Second queued item', '/tmp/second.png'),
      })
    );
    fs.writeFileSync(
      path.join(msgsDir, 'msg-q1.json'),
      JSON.stringify({
        id: 'msg-q1',
        sender: 'user',
        timestamp: '2026-11-26T00:03:00Z',
        stepPayload: buildStepPayload('First queued item'),
      })
    );

    const direct = readAntigravityNativeQueue(msgsDir);
    expect(direct.items.map((i) => i.text)).toEqual(['First queued item', 'Second queued item']);
    expect(direct.items[1].attachments?.[0]?.path).toBe('/tmp/second.png');

    const loaded = await loadAntigravityTranscript('agy-queue-conv', transcriptFile, 40);
    expect(loaded.liveActivity?.queuedMessages?.map((q) => q.text)).toEqual([
      'First queued item',
      'Second queued item',
    ]);
  });

  it('prefers sibling transcript_full.jsonl over truncated compact transcript.jsonl', async () => {
    const logsDir = path.join(tmpDir, 'agy-full-conv', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const compactFile = path.join(logsDir, 'transcript.jsonl');
    const fullFile = path.join(logsDir, 'transcript_full.jsonl');

    const fullMarkdown = [
      '- **`distanceFromBottom` in [SessionDetailView.swift](file:///tmp/SessionDetailView.swift):**',
      '  - `.onScrollGeometryChange` updates `@State var distanceFromBottom`.',
      '- **`ShimmerText` ([SHPrimitives.swift](file:///tmp/SHPrimitives.swift)):**',
      '  - ' + 'detailed prose '.repeat(350),
    ].join('\n');

    fs.writeFileSync(
      compactFile,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: 2000,
        content: '- **`distanceFromBottom`**:\n  - `.o\n<truncated 2336 bytes>\nimmerText` (SHPrimitives.swift)**:',
        truncated_fields: ['content'],
      }) + '\n'
    );
    fs.writeFileSync(
      fullFile,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: 2000,
        content: fullMarkdown,
      }) + '\n'
    );

    const loaded = await loadAntigravityTranscript('agy-full-conv', compactFile, 40);
    const textBlock = loaded.messages[0]?.blocks.find((b) => b.type === 'text');
    expect(textBlock?.type).toBe('text');
    if (textBlock?.type === 'text') {
      expect(textBlock.text).not.toContain('<truncated ');
      expect(textBlock.text).toBe(fullMarkdown.trim());
    }
  });

  it('parses Codex native UserInput queue payloads including images', () => {
    const parsed = parseCodexQueuedPayload(
      JSON.stringify({
        UserInput: {
          content: [
            { type: 'text', text: 'Follow up after tests pass.\n', text_elements: [] },
            { type: 'local_image', path: '/tmp/ui-diff.png', mime_type: 'image/png' },
          ],
          client_id: 'abc',
        },
      })
    );
    expect(parsed.text).toBe('Follow up after tests pass.');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments?.[0]?.path).toBe('/tmp/ui-diff.png');
  });

  it('tracks Claude queue-operation enqueue/remove/dequeue while filtering internal notifications', () => {
    const lines = [
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-11-26T00:01:00Z',
        content: '<task-notification><task-id>t1</task-id></task-notification>',
      }),
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-11-26T00:02:00Z',
        content: '  Trimmed user follow-up  \n',
      }),
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-11-26T00:03:00Z',
        content: 'Still queued follow-up',
      }),
      // Dequeue removes the FIFO internal task-notification, leaving both user items
      JSON.stringify({
        type: 'queue-operation',
        operation: 'dequeue',
        timestamp: '2026-11-26T00:04:00Z',
      }),
      // Remove with whitespace matches the trimmed first user item
      JSON.stringify({
        type: 'queue-operation',
        operation: 'remove',
        timestamp: '2026-11-26T00:05:00Z',
        content: 'Trimmed user follow-up\n',
      }),
    ];
    const parsed = parseClaudeJsonlLines(lines, 'claude:test-q', Date.now(), 40);
    // Claude delivers mid-turn messages into the running turn, so pending ones render
    // in the chat as steers, never in the queue tray.
    expect(parsed.liveActivity?.queuedMessages).toBeUndefined();
    expect(
      parsed.messages.filter((m) => m.role === 'user').map((m) => (m.blocks[0] as { text: string }).text)
    ).toEqual(['Still queued follow-up']);
  });

  it('does not leave a delivered message as a stale steer when its attachment precedes its dequeue', () => {
    const q = (operation: string, content?: string, t = '2026-11-26T00:01:00Z') =>
      JSON.stringify({ type: 'queue-operation', operation, timestamp: t, ...(content ? { content } : {}) });
    const att = (prompt: string, uuid: string) =>
      JSON.stringify({
        type: 'attachment',
        uuid,
        timestamp: '2026-11-26T00:02:00Z',
        attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
      });
    const user = (text: string, uuid: string) =>
      JSON.stringify({ type: 'user', uuid, timestamp: '2026-11-26T00:05:00Z', message: { role: 'user', content: text } });
    const lines = [
      // A: delivered into the running turn before Claude logs its dequeue.
      q('enqueue', 'first steer'),
      att('first steer', 'a1'),
      q('dequeue'),
      // B: sent while busy, then delivered as its own turn.
      q('enqueue', 'second message', '2026-11-26T00:03:00Z'),
      q('dequeue', undefined, '2026-11-26T00:04:00Z'),
      user('second message', 'u2'),
    ];
    const parsed = parseClaudeJsonlLines(lines, 'claude:test-stale', Date.now(), 40);
    const userTexts = parsed.messages
      .filter((m) => m.role === 'user')
      .map((m) => (m.blocks.find((b) => b.type === 'text') as { text: string }).text);
    expect(userTexts).toEqual(['first steer', 'second message']);
    expect(parsed.messages.some((m) => m.id.startsWith('claude-steer-'))).toBe(false);
  });

  it('renders a delivered queued_command at its delivery point exactly once', () => {
    const lines = [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-26T00:01:00Z', content: 'steer me' }),
      JSON.stringify({
        type: 'attachment',
        uuid: 'a1',
        timestamp: '2026-11-26T00:01:00Z',
        attachment: { type: 'queued_command', prompt: 'steer me', commandMode: 'prompt' },
      }),
      JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: '2026-11-26T00:01:05Z', content: 'steer me' }),
    ];
    const parsed = parseClaudeJsonlLines(lines, 'claude:test-q2', Date.now(), 40);
    expect(parsed.messages.map((m) => m.role)).toEqual(['user']);
    expect(parsed.liveActivity?.queuedMessages).toBeUndefined();
  });

  it('detects queued message content changes in isTranscriptEquivalent even at equal queue length', () => {
    const base = {
      sessionId: 'antigravity:s1',
      messages: [],
      totalCount: 0,
      hasMore: false,
      sourceMtimeMs: 1000,
      liveActivity: {
        isWorking: true,
        queuedMessages: [
          { id: 'q1', text: 'First prompt', createdAt: 1000, source: 'native' as const },
        ],
      },
    };
    const changed = {
      ...base,
      liveActivity: {
        isWorking: true,
        queuedMessages: [
          { id: 'q2', text: 'Second prompt', createdAt: 2000, source: 'native' as const },
        ],
      },
    };
    expect(isTranscriptEquivalent(base, base)).toBe(true);
    expect(isTranscriptEquivalent(base, changed)).toBe(false);
  });

  it('extracts [Attached image: ...] lines into structured image blocks', () => {
    const res = extractAttachedImagesFromText(
      '[Attached image: /tmp/shot-1.png]\n[Attached image: /tmp/shot-2.jpg]\n\nPlease inspect these.'
    );
    expect(res.text).toBe('Please inspect these.');
    expect(res.images).toEqual([
      { type: 'image', path: '/tmp/shot-1.png', name: 'shot-1.png' },
      { type: 'image', path: '/tmp/shot-2.jpg', name: 'shot-2.jpg' },
    ]);
  });

  it('extracts [Attached video: ...] lines (mobile sends) into video blocks', () => {
    const res = extractAttachedImagesFromText(
      'Opened this session and it was empty.\n\n[Attached video: /home/u/.config/super-harness/attachments/123-video-1.mp4]'
    );
    expect(res.text).toBe('Opened this session and it was empty.');
    expect(res.images).toEqual([]);
    expect(res.videos).toEqual([
      {
        type: 'video',
        path: '/home/u/.config/super-harness/attachments/123-video-1.mp4',
        name: '123-video-1.mp4',
        mimeType: 'video/mp4',
      },
    ]);
  });

  it('renders Codex user [Attached image], localImage, assistant imageView (deduped), and imageGeneration blocks', () => {
    const rows = [
      {
        turn_id: 't1',
        item_id: 'u1',
        item_type: 'userMessage',
        item_json: JSON.stringify({
          type: 'userMessage',
          content: [
            {
              type: 'text',
              text: '[Attached image: /tmp/user-shot.png]\n\nI still have a whole bunch of them.',
            },
          ],
        }),
        created_at_ms: 1000,
        rollout_ordinal: 1,
      },
      // Duplicate imageView of the exact user attachment should be suppressed
      {
        turn_id: 't1',
        item_id: 'iv1',
        item_type: 'imageView',
        item_json: JSON.stringify({ type: 'imageView', path: '/tmp/user-shot.png' }),
        created_at_ms: 1001,
        rollout_ordinal: 2,
      },
      // Assistant viewing a new screenshot SHOULD appear
      {
        turn_id: 't1',
        item_id: 'iv2',
        item_type: 'imageView',
        item_json: JSON.stringify({ type: 'imageView', path: '/tmp/assistant-capture.png' }),
        created_at_ms: 1002,
        rollout_ordinal: 3,
      },
      // Generated image SHOULD appear
      {
        turn_id: 't1',
        item_id: 'ig1',
        item_type: 'imageGeneration',
        item_json: JSON.stringify({
          type: 'imageGeneration',
          savedPath: '/tmp/generated-art.png',
        }),
        created_at_ms: 1003,
        rollout_ordinal: 4,
      },
      // Native Codex Desktop localImage + preamble
      {
        turn_id: 't2',
        item_id: 'u2',
        item_type: 'userMessage',
        item_json: JSON.stringify({
          type: 'userMessage',
          content: [
            {
              type: 'text',
              text: '# Files mentioned by the user:\n\n## clip.png: /tmp/clip.png\nImage attachment: true\n\nCheck this layout',
            },
            { type: 'localImage', path: '/tmp/clip.png' },
          ],
        }),
        created_at_ms: 2000,
        rollout_ordinal: 5,
      },
    ];

    const msgs = coalesceCodexItemRows(rows);
    expect(msgs).toHaveLength(3);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].blocks).toEqual([
      { type: 'image', path: '/tmp/user-shot.png', name: 'user-shot.png' },
      { type: 'text', text: 'I still have a whole bunch of them.' },
    ]);
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].blocks).toEqual([
      { type: 'image', path: '/tmp/assistant-capture.png', name: 'assistant-capture.png' },
      { type: 'image', path: '/tmp/generated-art.png', name: 'generated-art.png' },
    ]);
    expect(msgs[2].role).toBe('user');
    expect(msgs[2].blocks).toEqual([
      { type: 'image', path: '/tmp/clip.png', name: 'clip.png' },
      { type: 'text', text: 'Check this layout' },
    ]);
  });

  it('parses Claude structured toolUseResult.answers and clamps queued_command timestamps monotonically', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-11-29T17:04:11.546Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_q1',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  { question: 'Keep the look?', options: [{ label: 'Refine' }, { label: 'Bolder' }] },
                ],
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-11-29T17:05:48.041Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_q1',
              content: 'Your questions have been answered: "Keep the look?"="Use a "bolder" look".',
            },
          ],
        },
        toolUseResult: {
          answers: { 'Keep the look?': 'Use a "bolder" look' },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-11-29T17:06:17.446Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_b1', name: 'Bash', input: { command: 'ls' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-11-29T17:06:17.478Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_b1', content: 'ok' }],
        },
      }),
      // Claude stamps queued_command with its earlier enqueue time (17:06:13.403Z) even though
      // it was delivered after the 17:06:17.446Z tool call finished.
      JSON.stringify({
        type: 'attachment',
        uuid: 'att_q1',
        timestamp: '2026-11-29T17:06:13.403Z',
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          prompt: 'Mid-turn steered message',
        },
      }),
    ];

    const parsed = parseClaudeJsonlLines(lines, 'claude:test-q', Date.now(), 20);
    expect(parsed.messages).toHaveLength(2);
    const qBlock = parsed.messages[0].blocks.find((b) => b.type === 'question');
    expect(qBlock?.type).toBe('question');
    if (qBlock?.type === 'question') {
      expect(qBlock.answered).toBe(true);
      expect(qBlock.questions[0].answer).toBe('Use a "bolder" look');
    }
    expect(parsed.messages[1].role).toBe('user');
    expect(parsed.messages[1].timestamp).toBeGreaterThanOrEqual(parsed.messages[0].timestamp);
  });

  it('renders Claude base64 user images, [Attached image] text paths, and tool_result screenshots', () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-b64',
        timestamp: '2026-11-26T00:01:00Z',
        message: {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'AQID' },
            },
            { type: 'text', text: 'Look at this screenshot' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-tool',
        timestamp: '2026-11-26T00:02:00Z',
        message: {
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/out.png' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-tool-res',
        timestamp: '2026-11-26T00:02:01Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-1',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'BAUG' },
                },
              ],
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-attached',
        timestamp: '2026-11-26T00:03:00Z',
        message: {
          content: '[Attached image: /tmp/from-super-harness.png]\n\nSecond check',
        },
      }),
    ];

    const parsed = parseClaudeJsonlLines(lines, 'claude:img-test', Date.now(), 40);
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[0].blocks).toEqual([
      {
        type: 'image',
        path: '',
        dataUrl: 'data:image/jpeg;base64,AQID',
        name: 'Attached image',
      },
      { type: 'text', text: 'Look at this screenshot' },
    ]);
    expect(parsed.messages[1].blocks.some((b) => b.type === 'image' && b.dataUrl === 'data:image/png;base64,BAUG')).toBe(true);
    expect(parsed.messages[2].blocks).toEqual([
      { type: 'image', path: '/tmp/from-super-harness.png', name: 'from-super-harness.png' },
      { type: 'text', text: 'Second check' },
    ]);
  });

  it('suppresses duplicate streaming overlay once LiveSync persists the active assistant turn', () => {
    const before = [
      { id: 'u1', role: 'user' as const, timestamp: 1000, blocks: [{ type: 'text' as const, text: 'Hi' }] },
    ];
    const baseline = captureStreamTurnBaseline(before);

    // Before disk flushes: show streaming trace + text
    const preFlush = resolveVisibleStreamingOverlay(
      before,
      baseline,
      [{ type: 'command', command: 'ls' }],
      "I'll check the screenshot."
    );
    expect(preFlush.showBlocks).toHaveLength(1);
    expect(preFlush.showText).toBe("I'll check the screenshot.");

    // After LiveSync pushes the persisted assistant turn with the same text & commands
    const afterPersist = [
      ...before,
      {
        id: 'a1',
        role: 'assistant' as const,
        timestamp: 1001,
        blocks: [
          { type: 'text' as const, text: "I'll check the screenshot." },
          { type: 'command' as const, command: 'ls' },
        ],
      },
    ];
    const postFlush = resolveVisibleStreamingOverlay(
      afterPersist,
      baseline,
      [{ type: 'command', command: 'ls' }],
      "I'll check the screenshot.\n\n"
    );
    expect(postFlush.showBlocks).toEqual([]);
    expect(postFlush.showText).toBe('');
  });

  it('classifies Claude stream-json Bash and Edit tool_use blocks identically to persisted transcripts', () => {
    const blocks: Array<{ type: string; command?: string; name?: string }> = [];
    const emit = (ev: { kind: string; block?: { type: string; command?: string; name?: string } }) => {
      if (ev.kind === 'block' && ev.block) blocks.push(ev.block);
    };

    parseClaudeStreamLine(
      'claude:1',
      'r1',
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } },
            { type: 'tool_use', name: 'Edit', input: { file_path: '/tmp/a.ts' } },
            { type: 'tool_use', name: 'Read', input: { file_path: '/tmp/b.ts' } },
          ],
        },
      }),
      false,
      emit as never
    );

    expect(blocks.map((b) => b.type)).toEqual(['command', 'file_change', 'tool_call']);
    expect(blocks[0].command).toBe('ls -la');
    expect(blocks[2].name).toBe('Read');
  });

  it('parses Antigravity video attachments even when mime_type is application/octet-stream', () => {
    const lines = [
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        created_at: 5000,
        content: '<USER_REQUEST>See how it stutters?</USER_REQUEST>',
        media: [
          {
            mime_type: 'application/octet-stream',
            uri: '/tmp/Recording-2026-11-25.mp4',
          },
        ],
      }),
    ];
    const parsed = parseAntigravityJsonlLines(lines, 'antigravity:vid-1', Date.now(), 40);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].blocks).toEqual([
      {
        type: 'video',
        path: '/tmp/Recording-2026-11-25.mp4',
        name: 'Recording-2026-11-25.mp4',
        mimeType: undefined,
      },
      { type: 'text', text: 'See how it stutters?' },
    ]);
  });

  it('routes tmux Claude sessions via tmux, allows idle resume, and only blocks actively busy concurrent writers', () => {
    // Live tmux owner -> routes through tmux without cloning
    expect(
      resolveClaudeDispatchGuard([
        { pid: 1001, sessionId: 's1', entrypoint: 'cli', tmux: 'dev:@1.%1', status: 'idle' },
      ])
    ).toEqual({ action: 'tmux', tmuxTarget: 'dev:@1.%1' });

    // Idle Claude Desktop background process -> resumes & delivers cleanly
    expect(
      resolveClaudeDispatchGuard([
        { pid: 2001, sessionId: 's1', entrypoint: 'claude-desktop', status: 'idle' },
      ])
    ).toEqual({ action: 'resume' });

    // Actively busy Claude Desktop owner -> blocks concurrent conflicting write
    const desktopDecision = resolveClaudeDispatchGuard([
      { pid: 2002, sessionId: 's1', entrypoint: 'claude-desktop', status: 'busy' },
    ]);
    expect(desktopDecision.action).toBe('block');
    if (desktopDecision.action === 'block') {
      expect(desktopDecision.reason).toContain('Claude Desktop');
      expect(desktopDecision.reason).toContain('2002');
    }

    // Actively busy sdk-cli owner -> blocks concurrent parallel writers
    const cliDecision = resolveClaudeDispatchGuard([
      { pid: 3003, sessionId: 's1', entrypoint: 'sdk-cli', status: 'busy' },
    ]);
    expect(cliDecision.action).toBe('block');

    // No live owners -> safe to resume
    expect(resolveClaudeDispatchGuard([])).toEqual({ action: 'resume' });
  });

  it('skips Claude sidechain entries so subagents do not interleave into the main transcript', () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-main',
        isSidechain: false,
        timestamp: '2026-11-26T00:01:00Z',
        message: { content: 'Main question' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-side',
        isSidechain: true,
        timestamp: '2026-11-26T00:01:01Z',
        message: { content: [{ type: 'text', text: 'Sidechain chatter' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-main',
        isSidechain: false,
        timestamp: '2026-11-26T00:01:02Z',
        message: { content: [{ type: 'text', text: 'Main reply' }] },
      }),
    ];
    const parsed = parseClaudeJsonlLines(lines, 'claude:side-test', Date.now(), 40);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[1].blocks).toEqual([{ type: 'text', text: 'Main reply' }]);
  });

});

describe('Claude driver queueing', () => {
  it('queues by sending without force, so the running turn is never interrupted', async () => {
    const { createClaudeDriver } = await import('../src/main/adapters/claudeAdapter');
    const driver = createClaudeDriver();
    expect(typeof driver.queueMessage).toBe('function');
    const calls: unknown[] = [];
    const fake = { ...driver, sendMessage: async (...args: unknown[]) => (calls.push(args[4]), { ok: true }) };
    const res = await driver.queueMessage!.call(fake, { id: 'claude:x' } as never, 'hi', undefined, {} as never);
    expect(res).toEqual({ ok: true });
    expect(calls).toEqual([{ force: false }]);
  });
});

describe('Claude interrupt marker', () => {
  it('recognises the lines Claude Code records when a turn is interrupted', async () => {
    const { isClaudeInterruptMarker } = await import('../src/main/adapters/claudeAdapter');
    expect(isClaudeInterruptMarker('[Request interrupted by user for tool use]')).toBe(true);
    expect(isClaudeInterruptMarker(' [Request interrupted by user] ')).toBe(true);
    expect(isClaudeInterruptMarker('I said [Request interrupted by user] earlier')).toBe(false);
  });
});

describe('Claude launch flags', () => {
  it('reads --model and --effort from a Claude command line', async () => {
    const { parseClaudeLaunchFlags } = await import('../src/main/adapters/claudeAdapter');
    expect(
      parseClaudeLaunchFlags(['claude', '--resume', 'abc', '--remote-control', '--model', 'claude-fable-5-2[1m]', '--effort', 'medium'])
    ).toEqual({ model: 'claude-fable-5-2[1m]', effort: 'medium' });
    expect(parseClaudeLaunchFlags(['claude', '--model=opus', '--effort=high'])).toEqual({ model: 'opus', effort: 'high' });
    expect(parseClaudeLaunchFlags(['claude', '--resume', 'abc'])).toEqual({});
  });
});

describe('Claude interrupt notice', () => {
  const marker = (ts: number) =>
    JSON.stringify({ type: 'user', uuid: `m${ts}`, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
  const said = (ts: number, text: string) =>
    JSON.stringify({ type: 'user', uuid: `u${ts}`, timestamp: ts, message: { role: 'user', content: text } });
  const notices = (lines: string[]) =>
    parseClaudeJsonlLines(lines, 'claude:t', Date.now(), 60).messages.filter((m) =>
      m.blocks.some((b) => b.type === 'notice' && b.title === 'Turn interrupted')
    ).length;

  const t0 = 1_795_800_000_000; // real epoch milliseconds

  it('hides the notice when a steer follows the interruption at once', () => {
    expect(notices([said(t0, 'start'), marker(t0 + 4000), said(t0 + 4400, 'steer this way')])).toBe(0);
  });

  it('keeps the notice for a real stop', () => {
    expect(notices([said(t0, 'start'), marker(t0 + 4000)])).toBe(1);
    expect(notices([said(t0, 'start'), marker(t0 + 4000), said(t0 + 10 * 60_000, 'later')])).toBe(1);
  });
});

describe('headless Claude never owns a terminal', () => {
  it('ignores the tmux pane a headless (sdk-cli) Claude records', async () => {
    const { withoutHeadlessTmux } = await import('../src/main/adapters/claudeAdapter');
    const headless = withoutHeadlessTmux({ sessionId: 's', pid: 1, entrypoint: 'sdk-cli', tmux: 'sh-x:@2.%2' } as never) as { tmux?: string };
    expect(headless.tmux).toBeUndefined();
    const tui = withoutHeadlessTmux({ sessionId: 's', pid: 1, entrypoint: 'cli', tmux: 'sh-x:@2.%2' } as never) as { tmux?: string };
    expect(tui.tmux).toBe('sh-x:@2.%2');
  });

  it('starts background Claude processes without tmux variables', async () => {
    const { withoutTmuxEnv } = await import('../src/main/services/claudeStreamClient');
    const env = withoutTmuxEnv({ TMUX: '/tmp/tmux-1000/default,1,2', TMUX_PANE: '%2', PATH: '/bin' });
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });
});

describe('Claude background tasks and live PID working state', () => {
  it('inspects active background subagents on disk while excluding finished, foreground, and stale entries', () => {
    const sessionDir = path.join(tmpDir, 'bg-subagents-test');
    const transcriptFile = path.join(sessionDir, 'sess-bg.jsonl');
    const subDir = path.join(sessionDir, 'sess-bg', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(transcriptFile, '');

    const now = Date.now();
    // Active background subagent
    fs.writeFileSync(
      path.join(subDir, 'agent-active1.meta.json'),
      JSON.stringify({ description: 'Design system review', requestShape: 'background' })
    );
    fs.writeFileSync(path.join(subDir, 'agent-active1.jsonl'), '{}\n');

    // Finished background subagent
    fs.writeFileSync(
      path.join(subDir, 'agent-done1.meta.json'),
      JSON.stringify({ description: 'Perf review', requestShape: 'background', finished: true })
    );

    // Foreground workflow subagent (no finished flag, must NOT be treated as background)
    fs.writeFileSync(
      path.join(subDir, 'agent-fg1.meta.json'),
      JSON.stringify({ description: 'Workflow step', requestShape: 'foreground' })
    );

    // Stale background subagent (>20 min old)
    const staleMeta = path.join(subDir, 'agent-stale1.meta.json');
    fs.writeFileSync(
      staleMeta,
      JSON.stringify({ description: 'Old crashed agent', requestShape: 'background' })
    );
    const oldTime = new Date(now - 45 * 60 * 1000);
    fs.utimesSync(staleMeta, oldTime, oldTime);

    const scan = inspectClaudeBackgroundSubagents(transcriptFile, now);
    expect(scan.active).toHaveLength(1);
    expect(scan.active[0]).toMatchObject({
      id: 'active1',
      summary: 'Design system review',
      logPath: path.join(subDir, 'agent-active1.jsonl'),
    });
    expect(scan.finishedIds.has('done1')).toBe(true);
  });

  it('lists background agents/commands as runningTasks after end_turn without counting them as the turn working', () => {
    const now = Date.now();
    const lines = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-launch',
        timestamp: now - 10_000,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_agent_1',
              name: 'Agent',
              input: { description: 'Harness abstraction review', run_in_background: true },
            },
            {
              type: 'tool_use',
              id: 'toolu_bash_1',
              name: 'Bash',
              input: { command: 'npm test', description: 'Run test suite', run_in_background: true },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-acks',
        timestamp: now - 9_500,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_agent_1',
              content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: af3ca8e1' }],
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_bash_1',
              content:
                'Command running in background with ID: bgcmd99. Output is being written to: /tmp/bgcmd99.output. You will be notified.',
            },
          ],
        },
      }),
      // Main Claude concludes its interim status turn while background tasks continue
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-interim',
        timestamp: now - 8_000,
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Still waiting on the background agents.' }],
        },
      }),
      JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: now - 7_900 }),
    ];

    const whileRunning = parseClaudeJsonlLines(lines, 'claude:bg-test', now - 7_900, 40, {
      tailActivity: { working: false, mtimeMs: now - 7_900 },
      isLive: true,
      pidStatus: 'busy',
    });
    // The turn ended; only background work remains: not working, but listed as running tasks.
    expect(whileRunning.liveActivity?.isWorking).toBe(false);
    expect(whileRunning.liveActivity?.runningTasks?.map((t) => ({ id: t.id, summary: t.summary }))).toEqual([
      { id: 'af3ca8e1', summary: 'Harness abstraction review' },
      { id: 'bgcmd99', summary: 'Run test suite' },
    ]);
    expect(whileRunning.liveActivity?.runningTasks?.[1]?.logPath).toBe('/tmp/bgcmd99.output');

    // Once a task-notification arrives for the bash command, only the agent remains
    const afterBashDone = parseClaudeJsonlLines(
      [
        ...lines,
        JSON.stringify({
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: now - 4_000,
          content:
            '<task-notification>\n<task-id>bgcmd99</task-id>\n<tool-use-id>toolu_bash_1</tool-use-id>\n<status>completed</status>\n</task-notification>',
        }),
      ],
      'claude:bg-test',
      now - 4_000,
      40,
      {
        tailActivity: { working: false, mtimeMs: now - 4_000 },
        isLive: true,
        pidStatus: 'busy',
      }
    );
    expect(afterBashDone.liveActivity?.isWorking).toBe(false);
    expect(afterBashDone.liveActivity?.runningTasks?.map((t) => t.id)).toEqual(['af3ca8e1']);

    // When the live PID flips to idle with no OS-live child tasks, JSONL background tasks are cleared
    const whenIdle = parseClaudeJsonlLines(lines, 'claude:bg-test', now - 7_900, 40, {
      tailActivity: { working: false, mtimeMs: now - 7_900 },
      isLive: true,
      pidStatus: 'idle',
    });
    expect(whenIdle.liveActivity?.isWorking).toBe(false);
    expect(whenIdle.liveActivity?.runningTasks).toBeUndefined();

    // When Claude Code reports pidStatus='idle' after an interim turn while a background Bash
    // child still holds tasks/<id>.output open, the OS-verified task stays visible (even past 20m).
    const whenIdleWithLiveChild = parseClaudeJsonlLines(lines, 'claude:bg-test', now - 45 * 60_000, 40, {
      tailActivity: { working: false, mtimeMs: now - 45 * 60_000 },
      isLive: true,
      pidStatus: 'idle',
      liveChildTasks: [{ id: 'bgcmd99', logPath: '/tmp/claude-1000/proj/sess/tasks/bgcmd99.output', pid: 4242 }],
    });
    expect(whenIdleWithLiveChild.liveActivity?.isWorking).toBe(false);
    expect(whenIdleWithLiveChild.liveActivity?.runningTasks).toEqual([
      {
        id: 'bgcmd99',
        summary: 'Run test suite',
        command: 'npm test',
        logPath: '/tmp/bgcmd99.output',
      },
    ]);

    // An OS-verified live child whose launch scrolled past the JSONL tail window still renders
    // when corroborated by our incremental transcript scan, while a foreground Bash command
    // (which also writes to tasks/<id>.output without run_in_background) is NOT misclassified.
    const scrolledOff = parseClaudeJsonlLines([lines[2], lines[3]], 'claude:bg-test', now - 30 * 60_000, 40, {
      tailActivity: { working: false, mtimeMs: now - 30 * 60_000 },
      isLive: true,
      pidStatus: 'idle',
      liveChildTasks: [
        { id: 'bgolder1', logPath: '/tmp/claude-1000/proj/sess/tasks/bgolder1.output', pid: 4243 },
        { id: 'fgcmd1', logPath: '/tmp/claude-1000/proj/sess/tasks/fgcmd1.output', pid: 4244 },
      ],
      backgroundTaskItems: [
        {
          id: 'bgolder1',
          summary: 'Wait for eval run',
          command: 'until test -e done; do sleep 30; done',
          logPath: '/tmp/claude-1000/proj/sess/tasks/bgolder1.output',
          launchedAt: now - 35 * 60_000,
        },
      ],
    });
    expect(scrolledOff.liveActivity?.isWorking).toBe(false);
    expect(scrolledOff.liveActivity?.runningTasks).toEqual([
      {
        id: 'bgolder1',
        summary: 'Wait for eval run',
        command: 'until test -e done; do sleep 30; done',
        logPath: '/tmp/claude-1000/proj/sess/tasks/bgolder1.output',
      },
    ]);

    // Even with no background tasks, a live PID reporting busy keeps liveActivity.isWorking = true
    const busyOnly = parseClaudeJsonlLines(
      [lines[2], lines[3]],
      'claude:bg-test',
      now - 7_900,
      40,
      {
        tailActivity: { working: false, mtimeMs: now - 7_900 },
        isLive: true,
        pidStatus: 'busy',
      }
    );
    expect(busyOnly.liveActivity?.isWorking).toBe(true);
  });

  it('reads live Claude PID busy/idle status and ignores dead PIDs', () => {
    const sessDir = path.join(tmpDir, 'claude-pid-status');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, status: 'busy' })
    );
    expect(readClaudeSessionPidStatus(process.pid, sessDir)).toBe('busy');

    fs.writeFileSync(
      path.join(sessDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, status: 'idle' })
    );
    expect(readClaudeSessionPidStatus(process.pid, sessDir)).toBe('idle');

    // Non-existent PID returns null even if a stale session file exists
    fs.writeFileSync(
      path.join(sessDir, '99999999.json'),
      JSON.stringify({ pid: 99999999, status: 'busy' })
    );
    expect(readClaudeSessionPidStatus(99999999, sessDir)).toBeNull();
  });

  it('detects live Claude background bash children via /proc FDs and ignores MCP/LSP children', () => {
    expect(parseClaudeTaskOutputPath('/tmp/claude-1000/-home-dev/sess-1/tasks/b8vpr7cjy.output')).toEqual({
      id: 'b8vpr7cjy',
      logPath: '/tmp/claude-1000/-home-dev/sess-1/tasks/b8vpr7cjy.output',
    });
    expect(parseClaudeTaskOutputPath('/tmp/claude-1000/p/s/tasks/b123.output (deleted)')).toEqual({
      id: 'b123',
      logPath: '/tmp/claude-1000/p/s/tasks/b123.output',
    });
    expect(parseClaudeTaskOutputPath('pipe:[123456]')).toBeNull();
    expect(parseClaudeTaskOutputPath('/dev/null')).toBeNull();

    const fakeProc = path.join(tmpDir, 'fake-proc-claude');
    // Parent Claude PID 5000 has two children: 5001 (background bash task) and 5002 (MCP server)
    fs.mkdirSync(path.join(fakeProc, '5000', 'task', '5000'), { recursive: true });
    fs.writeFileSync(path.join(fakeProc, '5000', 'task', '5000', 'children'), '5001 5002\n');

    fs.mkdirSync(path.join(fakeProc, '5001', 'fd'), { recursive: true });
    const taskLog = '/tmp/claude-1000/-home-dev/sess-1/tasks/bgchild77.output';
    fs.symlinkSync(taskLog, path.join(fakeProc, '5001', 'fd', '1'));
    fs.symlinkSync(taskLog, path.join(fakeProc, '5001', 'fd', '2'));

    fs.mkdirSync(path.join(fakeProc, '5002', 'fd'), { recursive: true });
    fs.symlinkSync('/dev/null', path.join(fakeProc, '5002', 'fd', '1'));
    fs.symlinkSync('pipe:[99999]', path.join(fakeProc, '5002', 'fd', '2'));

    const detected = inspectClaudeLiveChildTasks(5000, undefined, fakeProc);
    expect(detected).toEqual([{ id: 'bgchild77', logPath: taskLog, pid: 5001 }]);
  });

  it('renders sdk-cli queued_command mid-turn steers when attachment.prompt is a content-block array', () => {
    const now = Date.now();
    const lines = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: now - 10_000,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Running test.' }] },
      }),
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: now - 6_000,
      }),
      JSON.stringify({
        type: 'queue-operation',
        operation: 'remove',
        timestamp: now - 3_000,
        content: 'Compare against hosted API with fixed seed.',
        reason: 'absorbed_mid_turn',
      }),
      JSON.stringify({
        type: 'attachment',
        uuid: 'att-steer-1',
        timestamp: now - 6_000,
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          prompt: [
            { type: 'text', text: 'Compare against hosted API with fixed seed.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: now - 2_000,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Re-prioritizing to check hosted API.' }] },
      }),
    ];

    const parsed = parseClaudeJsonlLines(lines, 'claude:steer-array', now, 40);
    expect(parsed.messages.map((m) => ({ role: m.role, text: m.blocks.map((b) => (b.type === 'text' ? b.text : b.type)).join('') }))).toEqual([
      { role: 'assistant', text: 'Running test.' },
      { role: 'user', text: 'Compare against hosted API with fixed seed.' },
      { role: 'assistant', text: 'Re-prioritizing to check hosted API.' },
    ]);
  });

  it('clears Antigravity one-shot schedule timers on sender SYSTEM_MESSAGE without dropping active commands', async () => {
    const { parseAntigravityJsonlLines } = await import('../src/main/adapters/antigravityAdapter');
    const now = Date.now();
    const t0 = new Date(now - 35_000).toISOString();
    const t1 = new Date(now - 5_000).toISOString();
    const t2 = new Date(now - 3_000).toISOString();

    const baseLines = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: t0,
        content: '<USER_REQUEST>\nWait 30 seconds.\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t0,
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: '30', Prompt: '"30s up"' } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: t0,
        content:
          'Tool is running as a background task with task id: conv-1/task-3\nTask Description: Timer: 30s, Prompt: 30s up',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t0,
        content: 'Waiting 30 seconds.',
        tool_calls: [],
      }),
    ];

    // While waiting for the timer, it is active and keeps isWorking = true.
    const whileWaiting = parseAntigravityJsonlLines(baseLines, 'antigravity:conv-1', now);
    expect(whileWaiting.liveActivity?.isWorking).toBe(true);
    expect(whileWaiting.liveActivity?.runningTasks?.map((t) => t.id)).toEqual(['conv-1/task-3']);

    // Once the one-shot timer fires with `sender=conv-1/task-3` and the turn finishes, it must clear.
    const afterFired = parseAntigravityJsonlLines(
      [
        ...baseLines,
        JSON.stringify({
          step_index: 5,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: t1,
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=' +
            t1 +
            ' sender=conv-1/task-3 priority=MESSAGE_PRIORITY_HIGH content=30s up\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: t2,
          content: '30 seconds are up!',
          tool_calls: [],
        }),
      ],
      'antigravity:conv-1',
      now
    );
    expect(afterFired.liveActivity?.runningTasks).toBeUndefined();
    expect(afterFired.liveActivity?.isWorking).toBe(false);
  });
});

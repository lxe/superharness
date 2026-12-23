import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  inspectAntigravityTail,
  isAntigravityTranscriptTerminal,
  isAntigravityTranscriptTerminalForAcpReap,
  parseAntigravityJsonlLines,
} from '../src/main/adapters/antigravityAdapter';
import { isAntigravityTranscriptCompletedSince } from '../src/main/services/agyAcpClient';

describe('isAntigravityTranscriptTerminal', () => {
  it('returns true for a completed text-only PLANNER_RESPONSE older than 4s (clears stuck CASCADE_RUN_STATUS_RUNNING)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-idle-'));
    const tr = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      tr,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'hi' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All done!',
          tool_calls: [],
        }),
      ].join('\n') + '\n'
    );
    const mtimeMs = Date.now() - 10_000;
    expect(isAntigravityTranscriptTerminal(tr, mtimeMs, Date.now())).toBe(true);
    // Within 4s grace window it stays false
    expect(isAntigravityTranscriptTerminal(tr, Date.now() - 1_000, Date.now())).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns false when the last step has pending tool calls or is USER_INPUT / GENERIC', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-active-'));
    const tr = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      tr,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command' }],
      }) + '\n'
    );
    expect(isAntigravityTranscriptTerminal(tr, Date.now() - 30_000, Date.now())).toBe(false);

    fs.writeFileSync(
      tr,
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'next' }) + '\n'
    );
    expect(isAntigravityTranscriptTerminal(tr, Date.now() - 30_000, Date.now())).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns false while waiting on an active non-daemon background task, and true once that task finishes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-bgtask-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const logFile = path.join(dir, 'task-7112.log');
    fs.writeFileSync(logFile, 'running tests...\n');

    const baseLines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'xcodebuild test', IsDaemon: false } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: conv-1/task-7112\nTask logs are available at: file://${logFile}`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Running tests now. Waiting for results.',
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(tr, baseLines.join('\n') + '\n');

    const now = Date.now();
    // Even after 60s of quiet transcript, the active non-daemon background task keeps it non-terminal
    expect(isAntigravityTranscriptTerminal(tr, now - 60_000, now)).toBe(false);

    // Once the completion SYSTEM_MESSAGE and final reply arrive, it becomes terminal again
    fs.appendFileSync(
      tr,
      [
        JSON.stringify({
          step_index: 4,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'Task id "conv-1/task-7112" finished with result: ok',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All tests passed!',
          tool_calls: [],
        }),
      ].join('\n') + '\n'
    );
    expect(isAntigravityTranscriptTerminal(tr, now - 10_000, now)).toBe(true);

    // Daemon tasks (IsDaemon: true) do NOT keep the conversation permanently working
    const trDaemon = path.join(dir, 'transcript-daemon.jsonl');
    fs.writeFileSync(
      trDaemon,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'vite dev', IsDaemon: true } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: conv-2/task-99\nTask logs are available at: file://${logFile}`,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Dev server is running.',
          tool_calls: [],
        }),
      ].join('\n') + '\n'
    );
    expect(isAntigravityTranscriptTerminal(trDaemon, now - 10_000, now)).toBe(true);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('an Antigravity turn that stopped at an error', () => {
  function varint(value: number): Buffer {
    const bytes: number[] = [];
    let v = value;
    while (v > 0x7f) {
      bytes.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(v);
    return Buffer.from(bytes);
  }

  function lenField(field: number, payload: Buffer): Buffer {
    return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]);
  }

  it('is not working, even with a foreground command still listed, until a newer step lands', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-error-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      vi.resetModules();
      const adapter = await import('../src/main/adapters/antigravityAdapter');
      const { DatabaseSync } = await import('node:sqlite');

      const id = 'conv-error';
      const convDir = path.join(home, '.gemini', 'antigravity', 'conversations');
      const logsDir = path.join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(convDir, { recursive: true });
      fs.mkdirSync(logsDir, { recursive: true });
      const taskLog = path.join(logsDir, 'task-3.log');
      fs.writeFileSync(taskLog, 'building\n');
      const tr = path.join(logsDir, 'transcript.jsonl');
      fs.writeFileSync(
        tr,
        [
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'run the tests' }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Running the tests.',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: 'false' } }],
          }),
          JSON.stringify({
            step_index: 3,
            type: 'GENERIC',
            status: 'RUNNING',
            content: `Tool is running as a background task with task id: ${id}/task-3\nTask logs are available at: file://${taskLog}`,
          }),
        ].join('\n') + '\n'
      );

      // Without the error the thread is working: fresh transcript, command in flight.
      const before = await adapter.loadAntigravityTranscript(id, tr, 40);
      expect(before.liveActivity?.isWorking).toBe(true);
      expect(await adapter.antigravityTurnEndedInError(id, tr)).toBe(false);

      const dbPath = path.join(convDir, `${id}.db`);
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      const message = 'API error (attempt 7): UNAVAILABLE (code 503): No capacity available';
      const payload = lenField(24, lenField(3, lenField(1, Buffer.from(message, 'utf8'))));
      db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(4, 17, payload);

      const after = await adapter.loadAntigravityTranscript(id, tr, 40);
      const last = after.messages[after.messages.length - 1];
      expect(last.id).toBe('agy-error-4');
      expect(adapter.transcriptEndsInAntigravityError(after)).toBe(true);
      expect(after.liveActivity?.isWorking).toBe(false);
      expect(after.liveActivity?.runningTasks).toBeUndefined();
      expect(await adapter.antigravityTurnEndedInError(id, tr)).toBe(true);

      // A retry or a new message writes a newer step, and the thread can work again.
      db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(5, 1, Buffer.from([]));
      db.close();
      fs.utimesSync(dbPath, new Date(), new Date(Date.now() + 2000));
      expect(await adapter.antigravityTurnEndedInError(id, tr)).toBe(false);
      const retried = await adapter.loadAntigravityTranscript(id, tr, 40);
      expect(retried.liveActivity?.isWorking).toBe(true);
    } finally {
      process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('isAntigravityTranscriptCompletedSince (ACP hung-prompt recovery)', () => {
  it('reaps only after transcript mtime advances past pre-turn mtime, writes terminal DONE, and stays quiet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-acp-reap-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const t0 = Date.now() - 30_000;
    const writeStep = (obj: Record<string, unknown>, mtimeMs: number) => {
      fs.writeFileSync(tr, JSON.stringify(obj) + '\n');
      const d = new Date(mtimeMs);
      fs.utimesSync(tr, d, d);
    };

    try {
      // Pre-turn DONE step at t0: MUST NOT trigger reaping when previousMtimeMs === t0
      writeStep({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }, t0);
      expect(isAntigravityTranscriptCompletedSince(tr, t0, 4_000, Date.now(), isAntigravityTranscriptTerminal)).toBe(false);

      // New turn actively running tool calls after t0: MUST NOT reap
      const t1 = t0 + 5_000;
      writeStep(
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] },
        t1
      );
      expect(isAntigravityTranscriptCompletedSince(tr, t0, 4_000, t1 + 20_000, isAntigravityTranscriptTerminal)).toBe(false);

      // New turn finishes with terminal DONE at t2: too fresh at +1s, reaps cleanly at +5s
      const t2 = t0 + 10_000;
      writeStep({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }, t2);
      expect(isAntigravityTranscriptCompletedSince(tr, t0, 4_000, t2 + 1_000, isAntigravityTranscriptTerminal)).toBe(false);
      expect(isAntigravityTranscriptCompletedSince(tr, t0, 4_000, t2 + 5_000, isAntigravityTranscriptTerminal)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never reaps or drops a silent long-running background task (>3m quiet log) while ACP owns the run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-silent-bgtask-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const logFile = path.join(dir, 'task-4269.log');
    const now = Date.now();
    const tenMinAgo = now - 10 * 60_000;
    const preTurnMtime = now - 12 * 60_000;

    try {
      fs.writeFileSync(logFile, '=== LINUX BOOT: 3.173s ===\n');
      fs.utimesSync(logFile, new Date(tenMinAgo), new Date(tenMinAgo));

      const lines = [
        JSON.stringify({
          step_index: 4266,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine: '"python3 /tmp/gauntlet.py"',
                toolSummary: '"Run live Linux vs Ferrite gauntlet"',
                IsDaemon: 'false',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 4269,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Created At: 2026-12-05T17:39:01-08:00\nTool is running as a background task with task id: conv-ferrite/task-4269\nTask Description: python3 /tmp/gauntlet.py\nTask logs are available at: file://${logFile}\nLog output:\n=== LINUX BOOT: 3.173s ===\n`,
        }),
        JSON.stringify({
          step_index: 4270,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Linux booted in 3.173s and is running now.',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(tr, lines.join('\n') + '\n');
      fs.utimesSync(tr, new Date(tenMinAgo), new Date(tenMinAgo));

      // Default (untracked/no active engine) prunes the 10-minute-quiet task as a ghost...
      expect(isAntigravityTranscriptTerminal(tr, tenMinAgo, now)).toBe(true);
      // ...but the strict ACP reap check MUST STILL see the unresolved non-daemon task (no cache pollution!)
      expect(isAntigravityTranscriptTerminalForAcpReap(tr, tenMinAgo, now)).toBe(false);
      expect(
        isAntigravityTranscriptCompletedSince(
          tr,
          preTurnMtime,
          12_000,
          now,
          isAntigravityTranscriptTerminalForAcpReap
        )
      ).toBe(false);

      // With trustUnresolvedTasks (active ACP run), the thread keeps the running task & isWorking
      const activeParsed = parseAntigravityJsonlLines(lines, 'antigravity:conv-ferrite', tenMinAgo, 40, {
        trustUnresolvedTasks: true,
      });
      expect(activeParsed.liveActivity?.isWorking).toBe(true);
      expect(activeParsed.liveActivity?.runningTasks).toHaveLength(1);
      expect(activeParsed.liveActivity?.runningTasks?.[0]).toMatchObject({
        id: 'conv-ferrite/task-4269',
        summary: 'Run live Linux vs Ferrite gauntlet',
        isDaemon: false,
      });

      // Immediately after explicit Stop/cancel, suppressUnresolvedTasks clears it right away
      const cancelledParsed = parseAntigravityJsonlLines(lines, 'antigravity:conv-ferrite', tenMinAgo, 40, {
        suppressUnresolvedTasks: true,
      });
      expect(cancelledParsed.liveActivity?.isWorking).toBe(false);
      expect(cancelledParsed.liveActivity?.runningTasks).toBeUndefined();

      // Once Antigravity records the system-wide tasks-stopped notice, even trustUnresolvedTasks sees idle
      const stoppedLines = [
        ...lines,
        JSON.stringify({
          step_index: 4271,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
        }),
        JSON.stringify({
          step_index: 4272,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Stopped.',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(tr, stoppedLines.join('\n') + '\n');
      const stoppedMtime = now - 20_000;
      fs.utimesSync(tr, new Date(stoppedMtime), new Date(stoppedMtime));
      expect(isAntigravityTranscriptTerminalForAcpReap(tr, stoppedMtime, now)).toBe(true);
      const stoppedParsed = parseAntigravityJsonlLines(stoppedLines, 'antigravity:conv-ferrite', stoppedMtime, 40, {
        trustUnresolvedTasks: true,
      });
      expect(stoppedParsed.liveActivity?.runningTasks).toBeUndefined();
      expect(stoppedParsed.liveActivity?.isWorking).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches parallel background task metadata by Task Description instead of shifting an earlier synchronous command', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-parallel-bg-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const logFile = path.join(dir, 'task-99.log');
    const now = Date.now();
    try {
      fs.writeFileSync(logFile, 'running\n');
      const lines = [
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'run_command',
              args: { CommandLine: '"vite dev"', toolSummary: '"Start dev server"', IsDaemon: 'true' },
            },
            {
              name: 'run_command',
              args: { CommandLine: '"cargo test --release"', toolSummary: '"Run release tests"', IsDaemon: 'false' },
            },
          ],
        }),
        // First command finished synchronously (DONE), second went async (RUNNING)
        JSON.stringify({
          step_index: 11,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Command exited with code 0.',
        }),
        JSON.stringify({
          step_index: 12,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: conv-p/task-99\nTask Description: cargo test --release\nTask logs are available at: file://${logFile}`,
        }),
        JSON.stringify({
          step_index: 13,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Tests are running.',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(tr, lines.join('\n') + '\n');
      const parsed = parseAntigravityJsonlLines(lines, 'antigravity:conv-p', now - 10_000, 40, {
        trustUnresolvedTasks: true,
      });
      expect(parsed.liveActivity?.runningTasks).toEqual([
        {
          id: 'conv-p/task-99',
          summary: 'Run release tests',
          command: 'cargo test --release',
          logPath: logFile,
          isDaemon: false,
        },
      ]);
      expect(parsed.liveActivity?.isWorking).toBe(true);
      expect(inspectAntigravityTail(tr, now - 10_000, now, { trustUnresolvedTasks: true }).isTerminal).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives compaction CHECKPOINT with escaped quotes, omitted isDaemon, and compact transcript truncation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-checkpoint-bg-'));
    const compactTr = path.join(dir, 'transcript.jsonl');
    const fullTr = path.join(dir, 'transcript_full.jsonl');
    const logFile = path.join(dir, 'task-5208.log');
    const now = Date.now();
    const quietMtime = now - 20_000;

    try {
      fs.writeFileSync(logFile, 'stage 1 done\n');
      const fullCheckpointContent = [
        '# Resuming from a compaction',
        'Summary of work.',
        '',
        '# Running Background Tasks',
        'The following background tasks were running at the time this checkpoint was created.',
        '',
        JSON.stringify(
          {
            taskId: 'conv-ferrite/task-5208',
            toolName: 'run_command',
            toolSummary: 'Verify 1 MiB write DMA, push, rebuild balanced PGO+LTO, and run final benchmarks',
            description: 'export PATH="$HOME/.cargo/bin:$PATH"\nset -e\ncargo build --release',
            startTime: '2026-12-06T05:28:34Z',
            stepIndex: 5208,
            logUri: `file://${logFile}`,
            // Note: protobuf JSON omits `isDaemon` when false!
          },
          null,
          2
        ),
        '',
        '# Conversation Logs',
        '- transcript.jsonl',
      ].join('\n');

      const truncatedCheckpointContent =
        '# Resuming from a compaction\nSummary of work.\n<truncated 18000 bytes>\n# Conversation Logs\n- transcript.jsonl';

      const launchStep = JSON.stringify({
        step_index: 5208,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: conv-ferrite/task-5208\nTask Description: export PATH="$HOME/.cargo/bin:$PATH"\nTask logs are available at: file://${logFile}`,
      });
      const statusCheckStep = JSON.stringify({
        step_index: 5211,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created At: 2026-12-05T21:29:34-08:00\nCompleted At: 2026-12-05T21:29:35-08:00\nTask: conv-ferrite/task-5208\nStatus: RUNNING\nLog: file://${logFile}`,
      });
      const interimReply = JSON.stringify({
        step_index: 5214,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'PGO build and gauntlet are currently executing in the background.',
        tool_calls: [],
      });

      const compactLines = [
        launchStep,
        JSON.stringify({
          step_index: 5209,
          type: 'CHECKPOINT',
          status: 'DONE',
          content: truncatedCheckpointContent,
          truncated_fields: ['content'],
        }),
        statusCheckStep,
        interimReply,
      ];
      const fullLines = [
        launchStep,
        JSON.stringify({
          step_index: 5209,
          type: 'CHECKPOINT',
          status: 'DONE',
          content: fullCheckpointContent,
        }),
        statusCheckStep,
        interimReply,
      ];

      // 1. Even with ONLY compact transcript.jsonl (truncated CHECKPOINT), task-5208 MUST survive
      fs.writeFileSync(compactTr, compactLines.join('\n') + '\n');
      fs.utimesSync(compactTr, new Date(quietMtime), new Date(quietMtime));
      expect(isAntigravityTranscriptTerminalForAcpReap(compactTr, quietMtime, now)).toBe(false);
      const compactParsed = parseAntigravityJsonlLines(compactLines, 'antigravity:conv-ferrite', quietMtime, 40, {
        trustUnresolvedTasks: true,
      });
      expect(compactParsed.liveActivity?.runningTasks).toHaveLength(1);
      expect(compactParsed.liveActivity?.runningTasks?.[0].id).toBe('conv-ferrite/task-5208');
      expect(compactParsed.liveActivity?.isWorking).toBe(true);

      // 2. With sibling transcript_full.jsonl (untruncated CHECKPOINT with escaped \" and omitted isDaemon),
      //    inspectAntigravityTail & parseAntigravityJsonlLines parse the JSON cleanly even without launchStep
      const postCompactionFullLines = fullLines.slice(1);
      fs.writeFileSync(fullTr, postCompactionFullLines.join('\n') + '\n');
      fs.utimesSync(fullTr, new Date(quietMtime), new Date(quietMtime));
      expect(isAntigravityTranscriptTerminalForAcpReap(compactTr, quietMtime, now)).toBe(false);
      const fullParsed = parseAntigravityJsonlLines(
        postCompactionFullLines,
        'antigravity:conv-ferrite',
        quietMtime,
        40,
        { trustUnresolvedTasks: true }
      );
      expect(fullParsed.liveActivity?.runningTasks).toEqual([
        {
          id: 'conv-ferrite/task-5208',
          summary: 'Verify 1 MiB write DMA, push, rebuild balanced PGO+LTO, and run final benchmarks',
          command: 'export PATH="$HOME/.cargo/bin:$PATH"\nset -e\ncargo build --release',
          logPath: logFile,
          isDaemon: false,
        },
      ]);
      expect(fullParsed.liveActivity?.isWorking).toBe(true);

      // 3. When manage_task(status) reports COMPLETED, the task is cleared and the turn can finish
      const completedLines = [
        ...postCompactionFullLines,
        JSON.stringify({
          step_index: 5215,
          type: 'GENERIC',
          status: 'DONE',
          content: `Task: conv-ferrite/task-5208\nStatus: COMPLETED\nLog: file://${logFile}`,
        }),
        JSON.stringify({
          step_index: 5216,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All done!',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(fullTr, completedLines.join('\n') + '\n');
      expect(isAntigravityTranscriptTerminalForAcpReap(compactTr, quietMtime, now)).toBe(true);
      const completedParsed = parseAntigravityJsonlLines(
        completedLines,
        'antigravity:conv-ferrite',
        quietMtime,
        40,
        { trustUnresolvedTasks: true }
      );
      expect(completedParsed.liveActivity?.runningTasks).toBeUndefined();
      expect(completedParsed.liveActivity?.isWorking).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('immediately clears Working when a turn is cancelled right after USER_INPUT (within the 35s recency window)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-cancel-user-input-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const now = Date.now();
    const justSentMtime = now - 500;
    try {
      const lines = [
        JSON.stringify({
          step_index: 5529,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nTrace what is happening?\n</USER_REQUEST>',
        }),
      ];
      fs.writeFileSync(tr, lines.join('\n') + '\n');
      fs.utimesSync(tr, new Date(justSentMtime), new Date(justSentMtime));

      // Before cancel: fresh USER_INPUT is actively working
      expect(inspectAntigravityTail(tr, justSentMtime, now).hasActiveTail).toBe(true);
      expect(parseAntigravityJsonlLines(lines, 'antigravity:conv-cancel', justSentMtime, 40).liveActivity?.isWorking).toBe(true);

      // Immediately after explicit Stop/cancel (suppressUnresolvedTasks=true): must NOT stay Working for 35s
      const tailAfterCancel = inspectAntigravityTail(tr, justSentMtime, now, { suppressUnresolvedTasks: true });
      expect(tailAfterCancel.isTerminal).toBe(true);
      expect(tailAfterCancel.hasActiveTail).toBe(false);
      const parsedAfterCancel = parseAntigravityJsonlLines(lines, 'antigravity:conv-cancel', justSentMtime, 40, {
        suppressUnresolvedTasks: true,
      });
      expect(parsedAfterCancel.liveActivity?.isWorking).toBe(false);
      expect(parsedAfterCancel.liveActivity?.runningTasks).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches schedule(IsDaemon=true) even when preceded by a parallel synchronous run_command in the same turn', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-agy-parallel-daemon-cron-'));
    const tr = path.join(dir, 'transcript.jsonl');
    const logFile = path.join(dir, 'task-100.log');
    const now = Date.now();
    const mtime = now - 60_000;
    try {
      fs.writeFileSync(logFile, '');
      fs.utimesSync(logFile, new Date(mtime), new Date(mtime));

      const lines = [
        JSON.stringify({
          step_index: 97,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine: '"systemctl --user disable --now orble-alert-watch.service"',
                WaitMsBeforeAsync: '10000',
              },
            },
            {
              name: 'schedule',
              args: {
                CronExpression: '"36 */6 * * *"',
                IsDaemon: 'true',
                Prompt: '"Periodic Orble check"',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 99,
          type: 'GENERIC',
          status: 'DONE',
          exit_code: 0,
          content: 'Created At: 2026-12-22T21:37:26-08:00\nCompleted At: 2026-12-22T21:37:29-08:00\nCommand exited with code 0.',
        }),
        JSON.stringify({
          step_index: 100,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Created At: 2026-12-22T21:37:28-08:00\nTool is running as a background task with task id: conv-orble/task-100\nTask Description: Cron: 36 */6 * * *, Prompt: Periodic Orble check\nTask logs are available at: file://${logFile}`,
        }),
        JSON.stringify({
          step_index: 101,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Switched to a 6-hour daemon cron.',
          tool_calls: [],
        }),
      ];
      fs.writeFileSync(tr, lines.join('\n') + '\n');
      fs.utimesSync(tr, new Date(mtime), new Date(mtime));

      // Must NOT report Working/running for the daemon cron even with trustUnresolvedTasks=true
      const tail = inspectAntigravityTail(tr, mtime, now, { trustUnresolvedTasks: true });
      expect(tail.isTerminal).toBe(true);
      expect(tail.hasActiveTail).toBe(false);

      const parsed = parseAntigravityJsonlLines(lines, 'antigravity:conv-orble', mtime, 40, {
        trustUnresolvedTasks: true,
      });
      expect(parsed.liveActivity?.isWorking).toBe(false);
      expect(parsed.liveActivity?.runningTasks).toHaveLength(1);
      expect(parsed.liveActivity?.runningTasks?.[0]?.isDaemon).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

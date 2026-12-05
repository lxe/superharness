import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isAntigravityTranscriptTerminal } from '../src/main/adapters/antigravityAdapter';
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
});

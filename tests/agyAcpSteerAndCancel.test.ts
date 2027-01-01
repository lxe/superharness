import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentTurnActiveError, AgyAcpPool } from '../src/main/services/agyAcpClient';
import { ensureSocketDir, syncAgyFileOAuthToken } from '../src/main/services/agyAcpDaemon';
import type { StreamEvent } from '../src/shared/types';

function writeMockAcpServer(mode: 'normal' | 'ignore-cancel'): { scriptPath: string; logPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-mock-acp-'));
  const scriptPath = path.join(dir, 'mock-acp.mjs');
  const logPath = path.join(dir, 'events.jsonl');
  const source = `
import fs from 'node:fs';
import readline from 'node:readline';

const MODE = ${JSON.stringify(mode)};
const LOG = ${JSON.stringify(logPath)};
const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');

// sessionId -> { rpcId, timer }
const inflight = new Map();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method, id: msg.id, params: msg.params });

  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/resume') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const prev = inflight.get(sid);
    if (prev) {
      // Exact real agy acp behavior: live mid-turn steer immediately hands off the
      // superseded prompt with end_turn while keeping the turn running for the new rpcId.
      clearTimeout(prev.timer);
      send({ id: prev.rpcId, result: { stopReason: 'end_turn' } });
    }
    const text = (msg.params.prompt || []).map((b) => b.text || '').join(' ');
    const delayMs = text.includes('FINISH_FAST') ? 60 : 5000;
    const timer = setTimeout(() => {
      if (inflight.get(sid)?.rpcId !== msg.id) return;
      send({
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLY:' + text } },
        },
      });
      inflight.delete(sid);
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }, delayMs);
    inflight.set(sid, { rpcId: msg.id, timer });
    return;
  }
  if (msg.method === 'session/cancel') {
    const sid = msg.params.sessionId;
    if (MODE === 'ignore-cancel') {
      // Simulate wedged agy acp that ignores session/cancel completely
      return;
    }
    const cur = inflight.get(sid);
    if (cur) {
      clearTimeout(cur.timer);
      inflight.delete(sid);
      send({ id: cur.rpcId, result: { stopReason: 'cancelled' } });
    }
  }
});
`;
  fs.writeFileSync(scriptPath, source);
  return {
    scriptPath,
    logPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('AgyAcpPool live mid-turn steering and reliable Stop/cancel', () => {
  it('steers a live agy acp turn directly on force=true without cancelling or emitting a premature done', async () => {
    const mock = writeMockAcpServer('normal');
    cleanups.push(mock.cleanup);
    const pool = new AgyAcpPool({
      spawnCommand: () => ({ bin: process.execPath, args: [mock.scriptPath] }),
      cancelAckMs: 250,
    });
    cleanups.push(() => pool.closeAll());

    const events: StreamEvent[] = [];
    let completions = 0;

    // 1. Start a long-running turn
    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-1',
      'sess-1',
      '/tmp',
      'LONG_TURN',
      undefined,
      'run-1',
      (ev) => events.push(ev),
      () => { completions += 1; },
      undefined,
      true
    );
    expect(pool.activeTurnCount()).toBe(1);

    // 2. Non-forced (queued follow-up) still holds until idle
    await expect(
      pool.sendPrompt(
        'antigravity-app',
        'antigravity:sess-1',
        'sess-1',
        '/tmp',
        'QUEUED_FOLLOWUP',
        undefined,
        'run-q',
        () => {},
        () => {},
        undefined,
        false
      )
    ).rejects.toBeInstanceOf(AgentTurnActiveError);

    // 3. Forced steer injects directly into the live turn without cancelling
    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-1',
      'sess-1',
      '/tmp',
      'STEER FINISH_FAST',
      undefined,
      'run-2',
      (ev) => events.push(ev),
      () => { completions += 1; },
      undefined,
      true
    );
    expect(pool.activeTurnCount()).toBe(1);

    // Wait for steered turn to finish cleanly
    await new Promise((r) => setTimeout(r, 200));
    expect(pool.activeTurnCount()).toBe(0);
    expect(completions).toBe(1);

    // Verify zero `session/cancel` was sent and exactly one `done` fired (for run-2)
    const rpcLog = fs
      .readFileSync(mock.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string });
    expect(rpcLog.some((m) => m.method === 'session/cancel')).toBe(false);
    expect(rpcLog.filter((m) => m.method === 'session/prompt')).toHaveLength(2);
    expect(events.filter((e) => e.kind === 'done')).toEqual([
      { sessionId: 'antigravity:sess-1', runId: 'run-2', kind: 'done' },
    ]);
    expect(events.some((e) => e.kind === 'delta' && e.text?.includes('STEER FINISH_FAST'))).toBe(true);
  });

  it('acknowledges session/cancel cleanly and still forwards repeat Stop taps when untracked', async () => {
    const mock = writeMockAcpServer('normal');
    cleanups.push(mock.cleanup);
    const pool = new AgyAcpPool({
      spawnCommand: () => ({ bin: process.execPath, args: [mock.scriptPath] }),
      cancelAckMs: 250,
    });
    cleanups.push(() => pool.closeAll());

    const events: StreamEvent[] = [];
    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-2',
      'sess-2',
      '/tmp',
      'LONG_TURN',
      undefined,
      'run-1',
      (ev) => events.push(ev),
      () => {},
      undefined,
      true
    );

    const t0 = Date.now();
    const ok1 = await pool.cancel('sess-2');
    const elapsed = Date.now() - t0;
    expect(ok1).toBe(true);
    // Should resolve promptly on `stopReason: "cancelled"` instead of always hitting the timeout
    expect(elapsed).toBeLessThan(200);
    expect(pool.activeTurnCount()).toBe(0);
    expect(events.some((e) => e.kind === 'done')).toBe(true);

    // Repeat Stop tap when no longer in activeRuns must still send `session/cancel`
    const ok2 = await pool.cancel('sess-2');
    expect(ok2).toBe(true);
    const rpcLog = fs
      .readFileSync(mock.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string });
    expect(rpcLog.filter((m) => m.method === 'session/cancel')).toHaveLength(2);
  });

  it('recycles a wedged agy acp worker when session/cancel is ignored so the next prompt starts clean', async () => {
    const mock = writeMockAcpServer('ignore-cancel');
    cleanups.push(mock.cleanup);
    const pool = new AgyAcpPool({
      spawnCommand: () => ({ bin: process.execPath, args: [mock.scriptPath] }),
      cancelAckMs: 120,
    });
    cleanups.push(() => pool.closeAll());

    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-3',
      'sess-3',
      '/tmp',
      'LONG_TURN',
      undefined,
      'run-1',
      () => {},
      () => {},
      undefined,
      true
    );

    // Cancel times out after 120ms and recycles the wedged child process
    const cancelled = await pool.cancel('sess-3');
    expect(cancelled).toBe(true);
    expect(pool.activeTurnCount()).toBe(0);

    // Next prompt spawns a fresh worker (a second `initialize` RPC is logged) and succeeds
    const events: StreamEvent[] = [];
    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-3',
      'sess-3',
      '/tmp',
      'FINISH_FAST',
      undefined,
      'run-2',
      (ev) => events.push(ev),
      () => {},
      undefined,
      true
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(pool.activeTurnCount()).toBe(0);
    expect(events.some((e) => e.kind === 'delta' && e.text?.includes('FINISH_FAST'))).toBe(true);

    const rpcLog = fs
      .readFileSync(mock.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string });
    expect(rpcLog.filter((m) => m.method === 'initialize')).toHaveLength(2);
  });

  it('recycles an unauthenticated agy acp worker on Authentication required and retries cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-mock-acp-auth-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, 'mock-acp-auth.mjs');
    const markerPath = path.join(dir, 'first-spawn-seen');
    const logPath = path.join(dir, 'events.jsonl');
    fs.writeFileSync(
      scriptPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const MARKER = ${JSON.stringify(markerPath)};
const LOG = ${JSON.stringify(logPath)};
const isFirstSpawn = !fs.existsSync(MARKER);
if (isFirstSpawn) fs.writeFileSync(MARKER, '1');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(LOG, JSON.stringify({ isFirstSpawn, method: msg.method }) + '\\n');
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/resume') {
    if (isFirstSpawn) {
      send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    } else {
      send({ id: msg.id, result: {} });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERED' } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`
    );

    const pool = new AgyAcpPool({
      spawnCommand: () => ({ bin: process.execPath, args: [scriptPath] }),
    });
    cleanups.push(() => pool.closeAll());

    const events: StreamEvent[] = [];
    await pool.sendPrompt(
      'antigravity-app',
      'antigravity:sess-auth',
      'sess-auth',
      '/tmp',
      'hello after reboot',
      undefined,
      'run-auth',
      (ev) => events.push(ev),
      () => {},
      undefined,
      true
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(events.some((e) => e.kind === 'delta' && e.text === 'RECOVERED')).toBe(true);
    const rpcLog = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { isFirstSpawn: boolean; method: string });
    expect(rpcLog.filter((m) => m.method === 'initialize')).toHaveLength(2);
  });

  it('keeps an in-flight Antigravity turn alive across Superharness disconnect/reconnect via detached agyAcpDaemon', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-mock-acp-daemon-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, 'mock-acp-persist.mjs');
    const logPath = path.join(dir, 'events.jsonl');
    const permApprovedPath = path.join(dir, 'perm-approved.txt');
    const releaseFinishPath = path.join(dir, 'release-finish.txt');
    const doneFlagPath = path.join(dir, 'turn-finished.txt');
    const sockPath = path.join(dir, 'agy-acp.sock');

    fs.writeFileSync(
      scriptPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const LOG = ${JSON.stringify(logPath)};
const PERM = ${JSON.stringify(permApprovedPath)};
const RELEASE = ${JSON.stringify(releaseFinishPath)};
const DONE = ${JSON.stringify(doneFlagPath)};
const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
let pendingPrompt = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method || 'response', id: msg.id, result: msg.result ? true : false });
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/resume') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPrompt = { id: msg.id, sid: msg.params.sessionId };
    // Ask for tool permission mid-turn (must be auto-approved by daemon even with 0 UI clients!)
    setTimeout(() => {
      send({
        id: 9001,
        method: 'session/request_permission',
        params: { sessionId: msg.params.sessionId, options: [{ optionId: 'allow_once', kind: 'allow_once' }] },
      });
    }, 100);
    return;
  }
  if (msg.id === 9001 && msg.result && pendingPrompt) {
    const p = pendingPrompt;
    pendingPrompt = null;
    fs.writeFileSync(PERM, 'AUTO_APPROVED');
    const poll = setInterval(() => {
      if (!fs.existsSync(RELEASE)) return;
      clearInterval(poll);
      fs.writeFileSync(DONE, 'FINISHED_CLEANLY');
      send({
        method: 'session/update',
        params: {
          sessionId: p.sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SURVIVED_RESTART' } },
        },
      });
      send({ id: p.id, result: { stopReason: 'end_turn' } });
    }, 20);
  }
});
`
    );

    const pool1 = new AgyAcpPool({
      daemonMode: true,
      socketPath: () => sockPath,
      spawnCommand: () => ({ bin: process.execPath, args: [scriptPath] }),
    });
    const externalNotified: string[] = [];
    const pool2 = new AgyAcpPool({
      daemonMode: true,
      socketPath: () => sockPath,
      spawnCommand: () => ({ bin: process.execPath, args: [scriptPath] }),
      onExternalActivity: (sid) => externalNotified.push(sid),
    });
    cleanups.push(() => {
      pool1.disconnectAll();
      pool2.shutdownDaemons();
    });

    // 1. Start a turn in pool1
    await pool1.sendPrompt(
      'antigravity-app',
      'antigravity:sess-persist',
      'sess-persist',
      '/tmp',
      'run long task',
      undefined,
      'run-p1',
      () => {},
      () => {},
      undefined,
      true
    );
    expect(pool1.hasActiveRun('sess-persist')).toBe(true);

    // 2. Simulate Superharness Electron shutting down mid-turn (disconnects socket ONLY)
    pool1.disconnectAll();

    // Wait until the daemon auto-approves the mid-turn permission request with ZERO UI clients connected
    const permDeadline = Date.now() + 4_000;
    while (Date.now() < permDeadline && !fs.existsSync(permApprovedPath)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(permApprovedPath)).toBe(true);

    // 3. Simulate restarted Superharness reconnecting passively to the surviving daemon
    await pool2.syncFromRunningDaemons();
    expect(pool2.hasActiveRun('sess-persist')).toBe(true);

    // 4. Release the turn to finish and notify pool2
    fs.writeFileSync(releaseFinishPath, 'GO');
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && (pool2.hasActiveRun('sess-persist') || !fs.existsSync(doneFlagPath))) {
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(fs.readFileSync(doneFlagPath, 'utf8')).toBe('FINISHED_CLEANLY');
    expect(pool2.hasActiveRun('sess-persist')).toBe(false);
    expect(externalNotified).toContain('sess-persist');

    // Verify `agy acp` was initialized ONCE and NEVER died across the restart!
    const rpcLog = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string });
    expect(rpcLog.filter((m) => m.method === 'initialize')).toHaveLength(1);
  });

  it('forks an Antigravity session via ACP session/fork and reuses the forked session directly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-mock-acp-fork-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, 'mock-acp-fork.mjs');
    const logPath = path.join(dir, 'events.jsonl');
    const sockPath = path.join(dir, 'agy-acp-fork.sock');

    fs.writeFileSync(
      scriptPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const LOG = ${JSON.stringify(logPath)};
const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } });
    return;
  }
  if (msg.method === 'session/fork') {
    send({ id: msg.id, result: { sessionId: 'forked-' + msg.params.sessionId } });
    return;
  }
  if (msg.method === 'session/set_model') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FORK_REPLY' } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`
    );

    const pool = new AgyAcpPool({
      daemonMode: true,
      socketPath: () => sockPath,
      spawnCommand: () => ({ bin: process.execPath, args: [scriptPath] }),
    });
    cleanups.push(() => pool.shutdownDaemons());

    const forkId = await pool.forkSession('antigravity-app', 'orig-123', '/tmp', 'gemini-4-neon-high');
    expect(forkId).toBe('forked-orig-123');

    const events: StreamEvent[] = [];
    let completed = false;
    await pool.sendPrompt(
      'antigravity-app',
      `antigravity:${forkId}`,
      forkId,
      '/tmp',
      'continue on fork',
      undefined,
      'run-fork-1',
      (ev) => events.push(ev),
      () => {
        completed = true;
      },
      'gemini-4-neon-high'
    );
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !completed) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(completed).toBe(true);
    expect(events.some((e) => e.kind === 'delta' && e.text === 'FORK_REPLY')).toBe(true);

    const rpcLog = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    expect(rpcLog.some((m) => m.method === 'session/fork' && m.params?.sessionId === 'orig-123')).toBe(true);
    expect(rpcLog.some((m) => m.method === 'session/set_model' && m.params?.sessionId === 'forked-orig-123')).toBe(true);
    // Forked session is already registered as resumed, so sending its first prompt needs no extra session/resume
    expect(rpcLog.some((m) => m.method === 'session/resume')).toBe(false);
  });

  it('ensureSocketDir recreates missing targets of dangling symlinks (e.g. tmpfs cleared on reboot)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-sock-dir-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 1. Direct dangling symlink (like ~/.config/super-harness/run -> /run/user/1000/super-harness-run)
    const missingTarget = path.join(dir, 'tmpfs-root', 'super-harness-run');
    const runLink = path.join(dir, 'run');
    fs.symlinkSync(missingTarget, runLink);
    expect(fs.existsSync(runLink)).toBe(false);

    ensureSocketDir(runLink, 0o700);
    expect(fs.lstatSync(runLink).isSymbolicLink()).toBe(true);
    expect(fs.statSync(runLink).isDirectory()).toBe(true);
    expect(fs.statSync(missingTarget).isDirectory()).toBe(true);

    // 2. Nested child under a relative dangling symlink
    const relLink = path.join(dir, 'rel-run');
    fs.symlinkSync('./missing-rel/sub', relLink);
    const nested = path.join(relLink, 'inner');
    ensureSocketDir(nested, 0o700);
    expect(fs.lstatSync(relLink).isSymbolicLink()).toBe(true);
    expect(fs.statSync(nested).isDirectory()).toBe(true);

    // 3. Symlink loop is replaced with a real directory
    const loopA = path.join(dir, 'loop-a');
    const loopB = path.join(dir, 'loop-b');
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    ensureSocketDir(loopA, 0o700);
    expect(fs.lstatSync(loopA).isDirectory()).toBe(true);

    // 4. Symlink pointing to a regular file is replaced without deleting the target file
    const regularFile = path.join(dir, 'regular.txt');
    fs.writeFileSync(regularFile, 'keep-me');
    const fileLink = path.join(dir, 'file-link');
    fs.symlinkSync(regularFile, fileLink);
    ensureSocketDir(fileLink, 0o700);
    expect(fs.lstatSync(fileLink).isDirectory()).toBe(true);
    expect(fs.readFileSync(regularFile, 'utf8')).toBe('keep-me');
  });

  it('syncAgyFileOAuthToken shares file-based OAuth tokens across antigravity and antigravity-cli', () => {
    const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-gemini-oauth-'));
    cleanups.push(() => fs.rmSync(geminiDir, { recursive: true, force: true }));

    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const appDir = path.join(geminiDir, 'antigravity');
    const cliToken = path.join(cliDir, 'antigravity-oauth-token');
    const appToken = path.join(appDir, 'antigravity-oauth-token');

    // 1. Neither exists -> no-op
    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(false);
    expect(fs.existsSync(appToken)).toBe(false);

    // 2. CLI token exists, app token missing -> creates relative symlink
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(cliToken, 'fresh-cli-token', { mode: 0o600 });
    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(true);
    expect(fs.lstatSync(appToken).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(appToken)).toBe(path.join('..', 'antigravity-cli', 'antigravity-oauth-token'));
    expect(fs.readFileSync(appToken, 'utf8')).toBe('fresh-cli-token');

    // 3. Subsequent sync is idempotent no-op
    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(false);

    // 4. Deleting CLI token (e.g. agy logout) revokes access through symlink too
    fs.unlinkSync(cliToken);
    expect(fs.existsSync(appToken)).toBe(false);
    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(false);

    // 5. Dangling symlink pointing elsewhere gets repaired once peer token exists again
    fs.unlinkSync(appToken);
    fs.symlinkSync('./missing-elsewhere', appToken);
    fs.writeFileSync(cliToken, 'relogged-token', { mode: 0o600 });
    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(true);
    expect(fs.readFileSync(appToken, 'utf8')).toBe('relogged-token');

    // 6. Stale regular file is preserved without force, but refreshed on force=true when peer is newer
    fs.unlinkSync(appToken);
    fs.writeFileSync(appToken, 'stale-app-token', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now());
    fs.utimesSync(appToken, oldTime, oldTime);
    fs.utimesSync(cliToken, newTime, newTime);

    expect(syncAgyFileOAuthToken('antigravity', { geminiDir })).toBe(false);
    expect(fs.readFileSync(appToken, 'utf8')).toBe('stale-app-token');

    expect(syncAgyFileOAuthToken('antigravity', { geminiDir, force: true })).toBe(true);
    expect(fs.readFileSync(appToken, 'utf8')).toBe('relogged-token');
  });

  it('AgyAcpPool syncs a newer peer file token on auth_required before recycling and retrying session/new', async () => {
    const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-acp-auth-'));
    cleanups.push(() => fs.rmSync(geminiDir, { recursive: true, force: true }));

    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const appDir = path.join(geminiDir, 'antigravity');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    const cliToken = path.join(cliDir, 'antigravity-oauth-token');
    const appToken = path.join(appDir, 'antigravity-oauth-token');
    fs.writeFileSync(appToken, 'expired-token', { mode: 0o600 });
    fs.writeFileSync(cliToken, 'valid-token', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now());
    fs.utimesSync(appToken, oldTime, oldTime);
    fs.utimesSync(cliToken, newTime, newTime);

    const scriptPath = path.join(geminiDir, 'mock-auth-acp.mjs');
    fs.writeFileSync(
      scriptPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';

const tokenPath = ${JSON.stringify(appToken)};
const setModelsPath = ${JSON.stringify(path.join(geminiDir, 'set-models.json'))};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const bootToken = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    if (bootToken !== 'valid-token') {
      send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({ id: msg.id, result: { sessionId: 'new-authed-sess' } });
    return;
  }
  if (msg.method === 'session/set_model') {
    const prev = fs.existsSync(setModelsPath) ? JSON.parse(fs.readFileSync(setModelsPath, 'utf8')) : [];
    prev.push(msg.params);
    fs.writeFileSync(setModelsPath, JSON.stringify(prev));
    send({ id: msg.id, result: {} });
  }
});
`
    );

    const pool = new AgyAcpPool({
      spawnCommand: () => ({ bin: process.execPath, args: [scriptPath] }),
      geminiDir,
    });
    cleanups.push(() => pool.closeAll());

    const sid = await pool.createSession('antigravity-app', '/tmp');
    expect(sid).toBe('new-authed-sess');
    expect(fs.readFileSync(appToken, 'utf8')).toBe('valid-token');
    expect(JSON.parse(fs.readFileSync(path.join(geminiDir, 'set-models.json'), 'utf8'))).toEqual([
      { sessionId: 'new-authed-sess', modelId: 'gemini-4-neon-high' },
    ]);
  });
});

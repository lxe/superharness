import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectCodexRolloutActivity,
  resolveCodexWorkingState,
} from '../src/main/adapters/codexAdapter';
import {
  CodexAppServerClient,
  isCodexTurnInProgressStatus,
  WsFrameDecoder,
} from '../src/main/services/codexAppServerClient';

const tempPaths: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-codex-reg-'));
  tempPaths.push(dir);
  return dir;
}

afterEach(() => {
  while (tempPaths.length > 0) {
    const p = tempPaths.pop()!;
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

/** Encode an unmasked server-to-client WebSocket text frame. */
function encodeWsServerFrame(payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(len, 2);
  return Buffer.concat([hdr, payload]);
}

/** Minimal Unix-socket JSON-RPC WebSocket server mimicking codex app-server. */
async function startFakeCodexDaemon(
  handler: (
    method: string,
    params: Record<string, unknown>,
    sendNotif: (method: string, params: Record<string, unknown>) => void
  ) => Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }>
): Promise<{ sockPath: string; close: () => Promise<void>; calls: Array<{ method: string; params: Record<string, unknown> }> }> {
  const dir = makeTempDir();
  const sockPath = path.join(dir, 'daemon.sock');
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const sendObj = (obj: Record<string, unknown>) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsServerFrame(Buffer.from(JSON.stringify(obj), 'utf8')));
      }
    };
    const sendNotif = (method: string, params: Record<string, unknown>) =>
      sendObj({ jsonrpc: '2.0', method, params });

    const dec = new WsFrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const frame of dec.push(chunk)) {
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
        const method = typeof msg.method === 'string' ? msg.method : '';
        if (!method || msg.id === undefined) continue;
        const params = (msg.params ?? {}) as Record<string, unknown>;
        calls.push({ method, params });
        if (method === 'initialize') {
          sendObj({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
          continue;
        }
        void handler(method, params, sendNotif).then((out) => {
          if (out.error) {
            sendObj({ jsonrpc: '2.0', id: msg.id, error: out.error });
          } else {
            sendObj({ jsonrpc: '2.0', id: msg.id, result: out.result ?? {} });
          }
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return {
    sockPath,
    calls,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('inspectCodexRolloutActivity (no 48KB cliff or tool-output false terminals)', () => {
  it('does not mark an empty thread with a recent settings update as running', () => {
    const rollout = path.join(makeTempDir(), 'metadata-only.jsonl');
    fs.writeFileSync(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { originator: 'super-harness' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied' } }),
    ].join('\n') + '\n');
    const activity = inspectCodexRolloutActivity(rollout, true, fs.statSync(rollout).mtimeMs + 100);
    expect(activity.working).toBe(false);
    expect(activity.activeTurnId).toBeUndefined();
  });

  it('keeps working=true when task_started is >150KB behind EOF during a long tool-heavy turn', () => {
    const dir = makeTempDir();
    const rollout = path.join(dir, 'rollout.jsonl');
    const lines: string[] = [
      JSON.stringify({
        timestamp: '2026-11-30T19:46:19.344Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-long-1' },
      }),
    ];
    // Write ~180KB of completed tool outputs (>48KB old window!)
    for (let i = 0; i < 12; i++) {
      lines.push(
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', call_id: `call-${i}` },
        })
      );
      lines.push(
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: `call-${i}`,
            output: `output-${i}: ` + 'x'.repeat(15_000),
          },
        })
      );
    }
    fs.writeFileSync(rollout, lines.join('\n') + '\n', 'utf8');

    const now = fs.statSync(rollout).mtimeMs + 35_000; // 35s thinking pause (> old 20s timeout!)
    const activity = inspectCodexRolloutActivity(rollout, true, now);
    expect(activity.working).toBe(true);
    expect(activity.activeTurnId).toBe('turn-long-1');
    expect(activity.sawTerminalEvent).toBe(false);
  });

  it('ignores literal "task_complete" or "turn_aborted" text inside shell tool outputs', () => {
    const dir = makeTempDir();
    const rollout = path.join(dir, 'rollout.jsonl');
    const lines = [
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-grep-1' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c1',
          output: 'rg match: if (line.includes(\'"task_complete"\') || line.includes(\'"turn_aborted"\'))',
        },
      }),
    ];
    fs.writeFileSync(rollout, lines.join('\n') + '\n', 'utf8');

    const activity = inspectCodexRolloutActivity(rollout, true, fs.statSync(rollout).mtimeMs + 5000);
    expect(activity.working).toBe(true);
    expect(activity.sawTerminalEvent).toBe(false);
    expect(activity.activeTurnId).toBe('turn-grep-1');
  });

  it('returns working=false immediately once event_msg/task_complete or turn_aborted is written', () => {
    const dir = makeTempDir();
    const rollout = path.join(dir, 'rollout.jsonl');
    const base = [
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-end-1' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'turn_aborted', turn_id: 'turn-end-1', reason: 'interrupted' },
      }),
    ];
    fs.writeFileSync(rollout, base.join('\n') + '\n', 'utf8');

    const activity = inspectCodexRolloutActivity(rollout, true, fs.statSync(rollout).mtimeMs + 100);
    expect(activity.working).toBe(false);
    expect(activity.sawTerminalEvent).toBe(true);
    expect(activity.activeTurnId).toBeUndefined();
  });
});

describe('resolveCodexWorkingState (prevents Codex Desktop vs daemon thrash)', () => {
  it('stays working when Codex Desktop runs a turn and managed daemon projects status="interrupted"', () => {
    expect(
      resolveCodexWorkingState({
        ownActiveTurn: false,
        foreignActiveTurn: false,
        daemonTurns: [{ id: 'turn-desktop-1', status: 'interrupted' }],
        rolloutActivity: {
          working: true,
          mtimeMs: Date.now(),
          activeTurnId: 'turn-desktop-1',
          sawTerminalEvent: false,
        },
      })
    ).toBe(true);
  });

  it('stops working once rollout writes terminal event and daemon has no inProgress turn', () => {
    expect(
      resolveCodexWorkingState({
        ownActiveTurn: false,
        foreignActiveTurn: false,
        daemonTurns: [{ id: 'turn-desktop-1', status: 'interrupted' }],
        rolloutActivity: {
          working: false,
          mtimeMs: Date.now(),
          sawTerminalEvent: true,
        },
      })
    ).toBe(false);
  });

  it('recognizes both camelCase and snake_case in-progress statuses and foreign active turns', () => {
    expect(isCodexTurnInProgressStatus('inProgress')).toBe(true);
    expect(isCodexTurnInProgressStatus('in_progress')).toBe(true);
    expect(isCodexTurnInProgressStatus('completed')).toBe(false);
    expect(
      resolveCodexWorkingState({
        ownActiveTurn: false,
        foreignActiveTurn: true,
        daemonTurns: [],
        rolloutActivity: { working: false, mtimeMs: 0, sawTerminalEvent: false },
      })
    ).toBe(true);
    expect(
      resolveCodexWorkingState({
        ownActiveTurn: false,
        foreignActiveTurn: false,
        daemonTurns: [{ id: 't1', status: 'in_progress' }],
        rolloutActivity: { working: false, mtimeMs: 0, sawTerminalEvent: false },
      })
    ).toBe(true);
  });

  it('respects daemon completed/failed status when it matches rollout activeTurnId', () => {
    expect(
      resolveCodexWorkingState({
        ownActiveTurn: false,
        foreignActiveTurn: false,
        daemonTurns: [{ id: 'turn-1', status: 'completed' }],
        rolloutActivity: {
          working: true,
          mtimeMs: Date.now(),
          activeTurnId: 'turn-1',
          sawTerminalEvent: false,
        },
      })
    ).toBe(false);
  });
});

describe('CodexAppServerClient.interruptTurn and writer-lock handling', () => {
  it('interrupts an active daemon turn discovered via thread/read fallback', async () => {
    const daemon = await startFakeCodexDaemon(async (method) => {
      if (method === 'thread/turns/list') {
        return { result: { data: [] } };
      }
      if (method === 'thread/read') {
        return {
          result: {
            thread: {
              id: 't-1',
              status: { type: 'active' },
              turns: [{ id: 'turn-live-9', status: 'inProgress' }],
            },
          },
        };
      }
      if (method === 'turn/interrupt') {
        return { result: {} };
      }
      return { result: {} };
    });

    const client = new CodexAppServerClient(daemon.sockPath);
    try {
      const res = await client.interruptTurn('t-1');
      expect(res.ok).toBe(true);
      expect(daemon.calls.some((c) => c.method === 'turn/interrupt' && c.params.turnId === 'turn-live-9')).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it('reports ownedByDesktop=true with an actionable error when Codex Desktop holds the writer lock', async () => {
    const daemon = await startFakeCodexDaemon(async (method) => {
      if (method === 'thread/turns/list') {
        return { result: { data: [{ id: 'turn-dt-1', status: 'interrupted' }] } };
      }
      if (method === 'thread/read') {
        return {
          result: {
            thread: {
              id: 't-desktop',
              status: { type: 'notLoaded' },
              turns: [{ id: 'turn-dt-1', status: 'interrupted' }],
            },
          },
        };
      }
      if (method === 'thread/resume') {
        return {
          error: { code: -32600, message: 'thread t-desktop already has an active writer' },
        };
      }
      return { result: {} };
    });

    const client = new CodexAppServerClient(daemon.sockPath);
    try {
      const res = await client.interruptTurn('t-desktop', {
        rolloutActive: true,
        rolloutTurnId: 'turn-dt-1',
      });
      expect(res.ok).toBe(false);
      expect(res.ownedByDesktop).toBe(true);
      expect(res.error).toMatch(/Codex Desktop/i);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it('interrupts an in-flight turn/start race as soon as turnId arrives', async () => {
    let releaseTurnStart: (() => void) | null = null;
    const daemon = await startFakeCodexDaemon(async (method) => {
      if (method === 'thread/resume') return { result: {} };
      if (method === 'turn/start') {
        await new Promise<void>((r) => {
          releaseTurnStart = r;
        });
        return { result: { turn: { id: 'turn-race-1', status: 'inProgress' } } };
      }
      if (method === 'turn/interrupt') return { result: {} };
      return { result: {} };
    });

    const client = new CodexAppServerClient(daemon.sockPath);
    try {
      const sendP = client.sendTurn({
        shSessionId: 'codex:t-race',
        nativeThreadId: 't-race',
        cwd: '/tmp',
        prompt: 'hello',
        runId: 'r1',
        onEvent: () => {},
        onComplete: () => {},
      });

      // Wait until turn/start is in flight
      for (let i = 0; i < 30 && !releaseTurnStart; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(releaseTurnStart).not.toBeNull();

      const interruptP = client.interruptTurn('t-race');
      await new Promise((r) => setTimeout(r, 60));
      releaseTurnStart!();

      await sendP;
      const res = await interruptP;
      expect(res.ok).toBe(true);
      expect(
        daemon.calls.some((c) => c.method === 'turn/interrupt' && c.params.turnId === 'turn-race-1')
      ).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it('cools down failing thread/resume calls when another writer owns the thread', async () => {
    let resumeCalls = 0;
    const daemon = await startFakeCodexDaemon(async (method) => {
      if (method === 'thread/resume') {
        resumeCalls++;
        return { error: { code: -32600, message: 'thread t-locked already has an active writer' } };
      }
      return { result: {} };
    });

    const client = new CodexAppServerClient(daemon.sockPath);
    try {
      await expect(client.resumeThread('t-locked')).rejects.toThrow(/active writer/i);
      expect(client.isExternallyOwned('t-locked')).toBe(true);
      // Subsequent best-effort resume calls during cooldown are skipped cleanly
      await client.resumeThread('t-locked');
      await client.resumeThread('t-locked');
      expect(resumeCalls).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

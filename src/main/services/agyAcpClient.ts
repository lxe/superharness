import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ImageAttachment, StreamEvent } from '../../shared/types';
import { whichBinary } from '../utils/system';
import { AGY_ACP_DAEMON_VERSION, ensureSocketDir, syncAgyFileOAuthToken } from './agyAcpDaemon';

type AppDataDirName = 'antigravity' | 'antigravity-cli';

const EXTERNAL_TURN_FRESHNESS_MS = 35_000;
const ACP_WATCHDOG_INTERVAL_MS = 5_000;
const ACP_POST_DONE_QUIET_MS = 60_000;
const ACP_SEND_REAP_QUIET_MS = 4_000;
const ACP_CANCEL_ACK_MS = 2_500;
const ACP_ORPHAN_CANCEL_WAIT_MS = 1_200;
const DAEMON_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Explicit Antigravity model slug used whenever a caller passes the `"pro"` alias
 * (which Antigravity's router maps to `gemini-helium-tiered-xhigh` instead of Neon)
 * or omits a model when creating a new Antigravity session.
 */
export const DEFAULT_AGY_EXPLICIT_MODEL = 'gemini-4-neon-high';

export function resolveAgyExplicitModel(
  model?: string,
  opts?: { requireExplicit?: boolean }
): string | undefined {
  const trimmed = model?.trim() ?? '';
  if (!trimmed) {
    return opts?.requireExplicit ? DEFAULT_AGY_EXPLICIT_MODEL : undefined;
  }
  if (trimmed.toLowerCase() === 'pro') {
    return DEFAULT_AGY_EXPLICIT_MODEL;
  }
  return trimmed;
}

function defaultDaemonSocketPath(appDataDir: AppDataDirName): string {
  return path.join(os.homedir(), '.config', 'super-harness', 'run', `agy-acp-${appDataDir}.sock`);
}

function resolveDaemonScriptPath(): string | null {
  const candidates = [
    path.join(__dirname, 'agyAcpDaemon.js'),
    path.resolve(__dirname, '../../../dist/main/main/services/agyAcpDaemon.js'),
    path.join(__dirname, 'agyAcpDaemon.ts'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function connectUnixSocket(socketPath: string, timeoutMs = 1_500): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Timed out connecting to agyAcpDaemon at ${socketPath}`));
    }, timeoutMs);
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });
  });
}

function inspectLastTranscriptStep(
  transcriptPath: string
): { mtimeMs: number; stepType: string; status: string; toolCallCount: number } | null {
  try {
    if (!fs.existsSync(transcriptPath)) return null;
    const st = fs.statSync(transcriptPath);
    const readBytes = Math.min(st.size, 65_536);
    if (readBytes <= 0) return null;

    const fd = fs.openSync(transcriptPath, 'r');
    let tailText = '';
    try {
      const buf = Buffer.allocUnsafe(readBytes);
      const bytesRead = fs.readSync(fd, buf, 0, readBytes, Math.max(0, st.size - readBytes));
      tailText = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const lines = tailText.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const stepType = typeof obj.type === 'string' ? obj.type : '';
      const status = typeof obj.status === 'string' ? obj.status : '';
      if (!stepType && !status) continue;
      const toolCallCount = Array.isArray(obj.tool_calls) ? obj.tool_calls.length : 0;
      return { mtimeMs: st.mtimeMs, stepType, status, toolCallCount };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inspects the tail of an Antigravity `transcript.jsonl` file to determine whether
 * an external Antigravity Desktop/CLI process is actively executing a turn right now.
 * Prevents `agy acp` from starting an overlapping parallel turn that would fork
 * conversation state on disk.
 */
export function isExternalAntigravityTurnActive(
  transcriptPath: string,
  nowMs: number = Date.now()
): boolean {
  const last = inspectLastTranscriptStep(transcriptPath);
  if (!last) return false;
  if (nowMs - last.mtimeMs >= EXTERNAL_TURN_FRESHNESS_MS) return false;
  if (last.status === 'RUNNING') return true;
  if (
    last.stepType === 'GENERIC' ||
    last.stepType === 'SYSTEM_MESSAGE' ||
    last.stepType === 'USER_INPUT'
  ) {
    return true;
  }
  if (last.stepType === 'PLANNER_RESPONSE') {
    return last.toolCallCount > 0;
  }
  // Any other completed terminal step (e.g. final text-only PLANNER_RESPONSE or DONE)
  return false;
}

/**
 * Returns true when an Antigravity `transcript.jsonl` file has already written a
 * terminal completed step (e.g. final text-only `PLANNER_RESPONSE` with `status: 'DONE'`)
 * since `sinceMs` and has been quiet for at least `quietMs`. Used to recover from
 * `agy acp` occasionally dropping the final JSON-RPC response for `session/prompt`
 * after the turn finishes on disk.
 */
export type AntigravityTerminalCheck = (
  transcriptPath: string,
  mtimeMs: number,
  nowMs: number
) => boolean;

export function isAntigravityTranscriptCompletedSince(
  transcriptPath: string,
  previousMtimeMs: number,
  quietMs: number = ACP_POST_DONE_QUIET_MS,
  nowMs: number = Date.now(),
  isTerminalCheck?: AntigravityTerminalCheck
): boolean {
  const last = inspectLastTranscriptStep(transcriptPath);
  if (!last) return false;
  // File must have strictly advanced beyond its pre-turn mtime so a slow-starting
  // new prompt can never mistake the prior turn's terminal DONE step for its own.
  if (last.mtimeMs <= previousMtimeMs) return false;
  if (nowMs - last.mtimeMs < quietMs) return false;
  if (isTerminalCheck) {
    return isTerminalCheck(transcriptPath, last.mtimeMs, nowMs);
  }
  if (last.status === 'RUNNING') return false;
  if (
    last.stepType === 'GENERIC' ||
    last.stepType === 'SYSTEM_MESSAGE' ||
    last.stepType === 'USER_INPUT'
  ) {
    return false;
  }
  if (last.stepType === 'PLANNER_RESPONSE') {
    return last.toolCallCount === 0 && (last.status === 'DONE' || last.status === 'COMPLETED' || !last.status);
  }
  return last.status === 'DONE' || last.status === 'CANCELLED' || last.status === 'ERROR';
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface ActivePromptRun {
  shSessionId: string;
  nativeSessionId: string;
  runId: string;
  startedAt: number;
  initialMtimeMs: number;
  lastUpdateAt: number;
  rpcId?: number;
  onEvent: (ev: StreamEvent) => void;
  onComplete: () => void;
  promptPromise?: Promise<unknown>;
}

/**
 * Persistent JSON-RPC 2.0 client for Antigravity's official Agent Client Protocol
 * (`agy acp --app-data-dir <antigravity | antigravity-cli>`).
 *
 * Gives Superharness direct, native, bidirectional read+write control over BOTH
 * Antigravity Desktop conversations (`~/.gemini/antigravity`) and Antigravity CLI
 * conversations (`~/.gemini/antigravity-cli`), including native multimodal image blocks
 * and live `session/cancel`.
 */

/** The conversation is mid-turn; the message should be held until the turn ends. */
export class AgentTurnActiveError extends Error {}

export interface AgyAcpPoolOptions {
  isTerminalCheck?: AntigravityTerminalCheck;
  /** Optional custom spawn command for deterministic testing. */
  spawnCommand?: (appDataDir: AppDataDirName) => { bin: string; args: string[] };
  /** Override cancel acknowledgement timeout (ms). */
  cancelAckMs?: number;
  /**
   * Run `agy acp` inside a detached Unix-socket daemon so restarting Superharness never
   * kills active Antigravity turns or background tasks. Defaults to `true` in production
   * (when `spawnCommand` is not provided) and `false` when a custom test `spawnCommand`
   * is passed unless explicitly set to `true`.
   */
  daemonMode?: boolean;
  /** Custom Unix-socket path generator (primarily for tests). */
  socketPath?: (appDataDir: AppDataDirName) => string;
  /** Override `~/.gemini` root directory for file-based OAuth token syncing (primarily for tests). */
  geminiDir?: string;
  /** Callback invoked when an inherited daemon session updates or completes after restart. */
  onExternalActivity?: (nativeSessionId: string) => void;
}

class AcpConnection {
  private proc: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private resumedSessions = new Set<string>();
  private lastAppliedModel = new Map<string, string>();
  private lastTranscriptMtime = new Map<string, number>();
  private lastCancelledAt = new Map<string, number>();
  private activeRuns = new Map<string, ActivePromptRun>(); // nativeSessionId -> run
  /** Sessions already mid-turn inside a surviving detached daemon from before Electron restarted. */
  private inheritedActiveSessions = new Set<string>();
  private inheritedNotifyAt = new Map<string, number>();
  private probeInFlight = false;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private stdoutBuf = '';
  private stderrTail = '';
  private readonly isTerminalCheck?: AntigravityTerminalCheck;
  private readonly spawnCommand?: (appDataDir: AppDataDirName) => { bin: string; args: string[] };
  private readonly cancelAckMs: number;
  private readonly useDaemon: boolean;
  private readonly socketPath: string;
  private readonly geminiDir?: string;
  private onExternalActivity?: (nativeSessionId: string) => void;

  constructor(
    private readonly appDataDir: AppDataDirName,
    opts?: AgyAcpPoolOptions
  ) {
    this.isTerminalCheck = opts?.isTerminalCheck;
    this.spawnCommand = opts?.spawnCommand;
    this.cancelAckMs = opts?.cancelAckMs ?? ACP_CANCEL_ACK_MS;
    this.useDaemon = opts?.daemonMode ?? !opts?.spawnCommand;
    this.socketPath = opts?.socketPath ? opts.socketPath(appDataDir) : defaultDaemonSocketPath(appDataDir);
    this.geminiDir = opts?.geminiDir;
    this.onExternalActivity = opts?.onExternalActivity;
  }

  setOnExternalActivity(fn: ((nativeSessionId: string) => void) | undefined): void {
    this.onExternalActivity = fn;
  }

  private isTransportAlive(): boolean {
    if (this.socket) return !this.socket.destroyed && this.socket.writable;
    return Boolean(this.proc && !this.proc.killed);
  }

  private ensureWatchdog(): void {
    if (this.watchdogTimer || this.activeRuns.size === 0) return;
    this.watchdogTimer = setInterval(() => {
      for (const nativeSid of Array.from(this.activeRuns.keys())) {
        this.reapRunIfCompletedOnDisk(nativeSid, ACP_POST_DONE_QUIET_MS);
      }
      if (this.activeRuns.size === 0) this.stopWatchdog();
    }, ACP_WATCHDOG_INTERVAL_MS);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (!this.watchdogTimer) return;
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  /**
   * Self-heals when `agy acp` writes a terminal DONE step to `transcript.jsonl`
   * but drops/leaks the JSON-RPC response for `session/prompt`, leaving the session
   * wedged in `activeRuns` (`Working` forever and holding every subsequent message).
   */
  private reapRunIfCompletedOnDisk(
    nativeSessionId: string,
    quietMs: number,
    nowMs: number = Date.now()
  ): boolean {
    const run = this.activeRuns.get(nativeSessionId);
    if (!run) return false;
    if (nowMs - run.lastUpdateAt < quietMs) return false;
    const transcriptPath = this.getTranscriptPath(nativeSessionId);
    if (
      !isAntigravityTranscriptCompletedSince(
        transcriptPath,
        run.initialMtimeMs,
        quietMs,
        nowMs,
        this.isTerminalCheck
      )
    ) {
      return false;
    }

    console.warn(
      `[agyAcp] reaping stale completed run session=${run.shSessionId} runId=${run.runId} (transcript DONE on disk, quiet ${Math.round((nowMs - run.lastUpdateAt) / 1000)}s)`
    );
    this.activeRuns.delete(nativeSessionId);
    if (run.rpcId !== undefined) this.pending.delete(run.rpcId);
    this.resumedSessions.delete(nativeSessionId);
    this.lastTranscriptMtime.set(nativeSessionId, this.getTranscriptMtime(nativeSessionId));

    try {
      this.sendJson({
        method: 'session/cancel',
        params: { sessionId: nativeSessionId },
      });
    } catch {
      // ignore if child already gone
    }

    // Recycle the wedged `agy acp` process when no other sessions are mid-turn on it so
    // the next prompt starts on a clean connection instead of hitting stale server state.
    if (this.activeRunCount() === 0) {
      this.recycle();
    }

    run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'done' });
    run.onComplete();
    return true;
  }

  private getTranscriptPath(nativeSessionId: string): string {
    return path.join(
      os.homedir(),
      '.gemini',
      this.appDataDir,
      'brain',
      nativeSessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
  }

  private getTranscriptMtime(nativeSessionId: string): number {
    try {
      const tr = this.getTranscriptPath(nativeSessionId);
      return fs.existsSync(tr) ? fs.statSync(tr).mtimeMs : 0;
    } catch {
      return 0;
    }
  }

  private attachDaemonSocket(sock: net.Socket): void {
    this.socket = sock;
    this.proc = null;
    this.initialized = false;
    this.resumedSessions.clear();
    this.stdoutBuf = '';
    this.stderrTail = '';

    sock.on('data', (chunk: Buffer) => {
      if (this.socket !== sock) return;
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) this.handleLine(line);
    });

    const handleDisconnect = (reason: string) => {
      if (this.socket !== sock) return;
      this.socket = null;
      this.initialized = false;
      this.initPromise = null;
      this.resumedSessions.clear();
      this.lastAppliedModel.clear();
      this.inheritedActiveSessions.clear();
      const err = new Error(reason);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      for (const run of this.activeRuns.values()) {
        run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'error', error: err.message });
        run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'done' });
        run.onComplete();
      }
      this.activeRuns.clear();
      this.stopWatchdog();
    };

    sock.on('close', () => handleDisconnect(`Antigravity ACP daemon (${this.appDataDir}) disconnected`));
    sock.on('error', (err) =>
      handleDisconnect(`Antigravity ACP daemon (${this.appDataDir}) socket error: ${err.message}`)
    );
  }

  private async spawnDetachedDaemon(daemonScript: string, bin: string, args: string[]): Promise<void> {
    const dir = path.dirname(this.socketPath);
    ensureSocketDir(dir, 0o700);
    const nodeBin = await whichBinary('node');
    const runnerBin = nodeBin || process.execPath;
    const usingElectron = !nodeBin;
    const daemonArgs = [
      ...(daemonScript.endsWith('.ts') ? ['--experimental-strip-types'] : []),
      daemonScript,
      '--socket',
      this.socketPath,
      '--app-data-dir',
      this.appDataDir,
      '--bin',
      bin,
      '--args-json',
      JSON.stringify(args),
    ];
    const child = spawn(runnerBin, daemonArgs, {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        ...(usingElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    });
    child.unref();
  }

  private async connectOrSpawnDaemon(bin: string, args: string[], daemonScript: string): Promise<void> {
    let sock: net.Socket | null = null;
    try {
      sock = await connectUnixSocket(this.socketPath, 600);
    } catch {
      await this.spawnDetachedDaemon(daemonScript, bin, args);
      const deadline = Date.now() + DAEMON_CONNECT_TIMEOUT_MS;
      let lastErr: unknown;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
        try {
          sock = await connectUnixSocket(this.socketPath, 500);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!sock) {
        throw lastErr instanceof Error
          ? lastErr
          : new Error(`Failed to connect to agyAcpDaemon at ${this.socketPath}`);
      }
    }

    this.attachDaemonSocket(sock);

    // Sync daemon version and any sessions already mid-turn from before Electron restarted.
    try {
      const status = await this.request('sh/status', {});
      const version = Number(status.version ?? 0);
      const activeIds = Array.isArray(status.activeSessionIds)
        ? status.activeSessionIds.map(String).filter(Boolean)
        : [];
      if (version !== AGY_ACP_DAEMON_VERSION && activeIds.length === 0) {
        // Safely upgrade an idle daemon from an older Superharness version.
        await this.request('sh/shutdown', {}).catch(() => {});
        this.disconnect();
        await new Promise((r) => setTimeout(r, 80));
        await this.spawnDetachedDaemon(daemonScript, bin, args);
        const deadline = Date.now() + DAEMON_CONNECT_TIMEOUT_MS;
        let freshSock: net.Socket | null = null;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
          try {
            freshSock = await connectUnixSocket(this.socketPath, 500);
            break;
          } catch {
            // wait
          }
        }
        if (!freshSock) throw new Error('Failed to reconnect after upgrading agyAcpDaemon');
        this.attachDaemonSocket(freshSock);
      } else {
        this.inheritedActiveSessions = new Set(activeIds);
      }
    } catch {
      // Non-fatal; continue with initialize
    }

    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    this.initialized = true;
  }

  /**
   * Reconnects passively to an already-running detached daemon after a Superharness restart
   * without spawning a new daemon when none is running yet. Hydrates `inheritedActiveSessions`
   * so in-flight turns & background tasks continue showing live state immediately after restart.
   */
  async probeExistingDaemon(): Promise<void> {
    if (!this.useDaemon || this.isTransportAlive() || this.initPromise || this.probeInFlight) return;
    if (!fs.existsSync(this.socketPath)) return;
    this.probeInFlight = true;
    try {
      const sock = await connectUnixSocket(this.socketPath, 500);
      this.attachDaemonSocket(sock);
      const status = await this.request('sh/status', {});
      const activeIds = Array.isArray(status.activeSessionIds)
        ? status.activeSessionIds.map(String).filter(Boolean)
        : [];
      this.inheritedActiveSessions = new Set(activeIds);
      if (status.initialized) {
        this.initialized = true;
      } else {
        await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        this.initialized = true;
      }
      for (const sid of activeIds) {
        this.onExternalActivity?.(sid);
      }
    } catch {
      this.disconnect();
    } finally {
      this.probeInFlight = false;
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.isTransportAlive() && this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      syncAgyFileOAuthToken(this.appDataDir, { geminiDir: this.geminiDir });
      let bin: string;
      let args: string[];
      if (this.spawnCommand) {
        ({ bin, args } = this.spawnCommand(this.appDataDir));
      } else {
        const resolved = await whichBinary('agy');
        if (!resolved) throw new Error('agy binary not found in PATH');
        bin = resolved;
        args = ['acp', '--app-data-dir', this.appDataDir];
      }

      const daemonScript = this.useDaemon ? resolveDaemonScriptPath() : null;
      if (this.useDaemon && daemonScript) {
        await this.connectOrSpawnDaemon(bin, args, daemonScript);
        return;
      }

      const child = spawn(bin, args, {
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;
      this.socket = null;
      this.initialized = false;
      this.resumedSessions.clear();
      this.stdoutBuf = '';
      this.stderrTail = '';

      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.proc !== child) return;
        this.stdoutBuf += chunk.toString('utf8');
        const lines = this.stdoutBuf.split('\n');
        this.stdoutBuf = lines.pop() ?? '';
        for (const line of lines) this.handleLine(line);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (this.proc !== child) return;
        this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000);
      });

      child.on('exit', (code) => {
        // Ignore stale exit events from a previously recycled ACP child process
        if (this.proc !== child) return;
        this.proc = null;
        this.initialized = false;
        this.initPromise = null;
        this.resumedSessions.clear();
        this.lastAppliedModel.clear();
        const err = new Error(
          `Antigravity ACP (${this.appDataDir}) exited (${code ?? 'signal'}): ${this.stderrTail.trim()}`
        );
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        for (const run of this.activeRuns.values()) {
          run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'error', error: err.message });
          run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'done' });
          run.onComplete();
        }
        this.activeRuns.clear();
        this.stopWatchdog();
      });

      await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private sendJson(obj: Record<string, unknown>): void {
    const line = `${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`;
    if (this.socket) {
      if (this.socket.destroyed || !this.socket.writable) {
        throw new Error('Antigravity ACP daemon socket not writable');
      }
      this.socket.write(line);
      return;
    }
    if (!this.proc?.stdin?.writable) {
      throw new Error('Antigravity ACP stdin not writable');
    }
    this.proc.stdin.write(line);
  }

  private requestWithId(
    method: string,
    params: Record<string, unknown>
  ): { id: number; promise: Promise<Record<string, unknown>> } {
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.sendJson({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return { id, promise };
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestWithId(method, params).promise;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. Response to one of our RPC requests
    if (typeof msg.id === 'number' && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = msg.error as Record<string, unknown>;
        p.reject(new Error(String(e.message || JSON.stringify(e))));
      } else {
        p.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
      return;
    }

    // 2. Server -> Client permission request (approve cleanly using allow_once / first allow option)
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const options = Array.isArray(params.options)
        ? (params.options as Array<Record<string, unknown>>)
        : [];
      const preferred =
        options.find((o) => String(o.kind || '').includes('allow')) ?? options[0];
      const optionId = preferred?.optionId ?? preferred?.id ?? 'allow_once';
      try {
        this.sendJson({
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId } },
        });
      } catch {
        // ignore
      }
      return;
    }

    // 3. Daemon lifecycle notifications for sessions inherited across a Superharness restart
    if (msg.method === 'sh/prompt_completed') {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const sid = String(params.sessionId || '');
      if (sid) {
        this.inheritedActiveSessions.delete(sid);
        this.inheritedNotifyAt.delete(sid);
        this.onExternalActivity?.(sid);
      }
      return;
    }

    if (msg.method === 'sh/upstream_exited') {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const sids = Array.isArray(params.sessionIds) ? params.sessionIds.map(String) : [];
      const toNotify = new Set<string>([...this.inheritedActiveSessions, ...sids]);
      this.inheritedActiveSessions.clear();
      this.inheritedNotifyAt.clear();
      this.resumedSessions.clear();
      this.lastAppliedModel.clear();
      for (const sid of toNotify) {
        if (sid) this.onExternalActivity?.(sid);
      }
      return;
    }

    // 4. Server -> Client live streaming session updates
    if (msg.method === 'session/update') {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const nativeSid = String(params.sessionId || '');
      const run = this.activeRuns.get(nativeSid);
      if (!run) {
        if (nativeSid && this.inheritedActiveSessions.has(nativeSid)) {
          const now = Date.now();
          const last = this.inheritedNotifyAt.get(nativeSid) ?? 0;
          if (now - last > 500) {
            this.inheritedNotifyAt.set(nativeSid, now);
            this.onExternalActivity?.(nativeSid);
          }
        }
        return;
      }
      run.lastUpdateAt = Date.now();
      const update = (params.update ?? {}) as Record<string, unknown>;
      const kind = String(update.sessionUpdate || '');

      if (kind === 'agent_message_chunk') {
        const content = (update.content ?? {}) as Record<string, unknown>;
        if (content.type === 'text' && typeof content.text === 'string' && content.text) {
          run.onEvent({
            sessionId: run.shSessionId,
            runId: run.runId,
            kind: 'delta',
            text: content.text,
          });
        }
      } else if (kind === 'agent_thought_chunk') {
        const content = (update.content ?? {}) as Record<string, unknown>;
        if (content.type === 'text' && typeof content.text === 'string' && content.text) {
          run.onEvent({
            sessionId: run.shSessionId,
            runId: run.runId,
            kind: 'block',
            block: { type: 'thinking', text: content.text },
          });
        }
      } else if (kind === 'tool_call') {
        const title = String(update.title || update.name || 'tool');
        run.onEvent({
          sessionId: run.shSessionId,
          runId: run.runId,
          kind: 'block',
          block: {
            type: 'tool_call',
            name: title,
            status: String(update.status || 'running'),
          },
        });
      }
    }
  }

  private isAuthRequiredError(msg: string): boolean {
    return /auth(?:entication)?[\s_-]*required|not logged in/i.test(msg);
  }

  async createSession(cwd: string, model?: string): Promise<string> {
    await this.ensureConnected();
    const safeCwd = fs.existsSync(cwd) ? cwd : os.homedir();
    let res: Record<string, unknown>;
    try {
      res = await this.request('session/new', { cwd: safeCwd, mcpServers: [] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if ((/exited|not writable|closed|disconnected/i.test(msg) || this.isAuthRequiredError(msg)) && this.activeRunCount() === 0) {
        if (this.isAuthRequiredError(msg)) {
          syncAgyFileOAuthToken(this.appDataDir, { geminiDir: this.geminiDir, force: true });
        }
        this.recycle();
        await this.ensureConnected();
        try {
          res = await this.request('session/new', { cwd: safeCwd, mcpServers: [] });
        } catch (retryErr) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          if (this.isAuthRequiredError(retryMsg) && this.activeRunCount() === 0) {
            this.recycle();
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }
    const sid = String(res.sessionId || '');
    if (!sid) throw new Error('ACP session/new did not return a sessionId');
    const explicitModel = resolveAgyExplicitModel(model, { requireExplicit: true });
    if (explicitModel) {
      try {
        await this.request('session/set_model', { sessionId: sid, modelId: explicitModel });
        this.lastAppliedModel.set(sid, explicitModel);
      } catch (err) {
        console.warn(
          `[agyAcp] session/set_model failed on createSession sid=${sid} model=${explicitModel}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.resumedSessions.add(sid);
    return sid;
  }

  async forkSession(nativeSessionId: string, cwd: string, model?: string): Promise<string> {
    await this.ensureConnected();
    const safeCwd = fs.existsSync(cwd) ? cwd : os.homedir();
    const params = { sessionId: nativeSessionId, cwd: safeCwd, mcpServers: [] };
    let res: Record<string, unknown>;
    try {
      res = await this.request('session/fork', params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        (/exited|not writable|closed|disconnected/i.test(msg) || this.isAuthRequiredError(msg)) &&
        this.activeRunCount() === 0
      ) {
        if (this.isAuthRequiredError(msg)) {
          syncAgyFileOAuthToken(this.appDataDir, { geminiDir: this.geminiDir, force: true });
        }
        this.recycle();
        await this.ensureConnected();
        try {
          res = await this.request('session/fork', params);
        } catch (retryErr) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          if (this.isAuthRequiredError(retryMsg) && this.activeRunCount() === 0) {
            this.recycle();
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }
    const sid = String(res.sessionId || '');
    if (!sid) throw new Error('ACP session/fork did not return a sessionId');
    const explicitModel = resolveAgyExplicitModel(model);
    if (explicitModel) {
      try {
        await this.request('session/set_model', { sessionId: sid, modelId: explicitModel });
        this.lastAppliedModel.set(sid, explicitModel);
      } catch (err) {
        console.warn(
          `[agyAcp] session/set_model failed on forkSession sid=${sid} model=${explicitModel}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.resumedSessions.add(sid);
    return sid;
  }

  activeRunCount(): number {
    return this.getActiveRunIds().length;
  }

  hasActiveRun(nativeSessionId: string): boolean {
    return this.activeRuns.has(nativeSessionId) || this.inheritedActiveSessions.has(nativeSessionId);
  }

  getActiveRunIds(): string[] {
    if (this.inheritedActiveSessions.size === 0) return Array.from(this.activeRuns.keys());
    const merged = new Set<string>([...this.activeRuns.keys(), ...this.inheritedActiveSessions]);
    return Array.from(merged);
  }

  getCancelledAt(nativeSessionId: string): number {
    return this.lastCancelledAt.get(nativeSessionId) ?? 0;
  }

  wasCancelledAfter(nativeSessionId: string, transcriptMtimeMs: number): boolean {
    const cancelledAt = this.lastCancelledAt.get(nativeSessionId);
    // Allow a 3s grace margin after cancel so `agy acp`'s own cancel flush touching
    // transcript.jsonl does not immediately flip the session back to active/Working.
    // Starting any real new turn clears `lastCancelledAt` immediately in `sendPrompt`.
    return Boolean(cancelledAt && cancelledAt + 3_000 >= transcriptMtimeMs);
  }

  async sendPrompt(
    shSessionId: string,
    nativeSessionId: string,
    cwd: string,
    promptText: string,
    attachments: ImageAttachment[] | undefined,
    runId: string,
    onEvent: (ev: StreamEvent) => void,
    onComplete: () => void,
    model?: string,
    force = false
  ): Promise<void> {
    // Self-heal if a prior `session/prompt` already completed on disk without an RPC reply.
    if (this.activeRuns.has(nativeSessionId)) {
      this.reapRunIfCompletedOnDisk(nativeSessionId, ACP_SEND_REAP_QUIET_MS);
    }

    // `agy acp` supports live mid-turn steering: sending a new `session/prompt` while one is
    // already running injects the steer into the active turn without cancelling in-flight tools
    // (the superseded `session/prompt` RPC returns `stopReason: "end_turn"` and hands off to the
    // new prompt). Only non-forced sends (queued follow-ups) wait for the turn to end.
    const existingRun = this.activeRuns.get(nativeSessionId);
    const hasInheritedRun = this.inheritedActiveSessions.has(nativeSessionId);
    if ((existingRun || hasInheritedRun) && !force) {
      throw new AgentTurnActiveError(
        'This Antigravity conversation is mid-turn in Superharness; the message is held until it ends.'
      );
    }
    const isLiveSteer = Boolean((existingRun || hasInheritedRun) && force);

    const transcriptPath = this.getTranscriptPath(nativeSessionId);
    if (!isLiveSteer) {
      if (isExternalAntigravityTurnActive(transcriptPath)) {
        throw new AgentTurnActiveError(
          'Antigravity Desktop is mid-turn on this conversation; the message is held until it ends so the conversation does not fork.'
        );
      }
    }

    const currentMtime = this.getTranscriptMtime(nativeSessionId);
    const prevMtime = this.lastTranscriptMtime.get(nativeSessionId) ?? 0;
    const externallyUpdated =
      !isLiveSteer &&
      this.resumedSessions.has(nativeSessionId) &&
      prevMtime > 0 &&
      currentMtime > prevMtime + 500;

    // If Antigravity Desktop or CLI updated this conversation externally since our last ACP turn,
    // drop cached session state (and recycle the ACP worker when idle) so we re-load fresh disk state.
    if (externallyUpdated) {
      if (this.activeRunCount() === 0) {
        this.recycle();
      } else {
        this.resumedSessions.delete(nativeSessionId);
      }
    }

    await this.ensureConnected();
    const safeCwd = fs.existsSync(cwd) ? cwd : os.homedir();

    if (!this.resumedSessions.has(nativeSessionId)) {
      try {
        await this.request('session/resume', {
          sessionId: nativeSessionId,
          cwd: safeCwd,
          mcpServers: [],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/exited|not writable|closed|disconnected/i.test(msg) || (this.isAuthRequiredError(msg) && this.activeRunCount() === 0)) {
          // Idle ACP worker exited or booted before the keyring unlocked / file token synced —
          // sync any peer file-based OAuth token, recycle once cleanly, and retry.
          if (this.isAuthRequiredError(msg)) {
            syncAgyFileOAuthToken(this.appDataDir, { geminiDir: this.geminiDir, force: true });
          }
          this.recycle();
          await this.ensureConnected();
          try {
            await this.request('session/resume', {
              sessionId: nativeSessionId,
              cwd: safeCwd,
              mcpServers: [],
            });
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (this.isAuthRequiredError(retryMsg) && this.activeRunCount() === 0) {
              // Don't leave an unauthenticated worker pinned in memory; next send spawns fresh.
              this.recycle();
            }
            throw retryErr;
          }
        } else {
          throw err;
        }
      }
      this.resumedSessions.add(nativeSessionId);
    }

    this.inheritedActiveSessions.delete(nativeSessionId);

    const explicitModel = resolveAgyExplicitModel(model);
    if (explicitModel && this.lastAppliedModel.get(nativeSessionId) !== explicitModel) {
      try {
        await this.request('session/set_model', { sessionId: nativeSessionId, modelId: explicitModel });
        this.lastAppliedModel.set(nativeSessionId, explicitModel);
      } catch (err) {
        console.warn(
          `[agyAcp] session/set_model failed on sendPrompt sid=${nativeSessionId} model=${explicitModel}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (attachments && attachments.length > 0) {
      for (const att of attachments) {
        try {
          const data = fs.readFileSync(att.path).toString('base64');
          promptBlocks.push({
            type: 'image',
            mimeType: att.mimeType || 'image/png',
            data,
          });
        } catch {
          // fallback reference if file unreadable
          promptBlocks.push({ type: 'text', text: `[Attached image: ${att.path}]` });
        }
      }
    }
    if (promptText.trim()) {
      promptBlocks.push({ type: 'text', text: promptText.trim() });
    } else if (promptBlocks.length > 0) {
      promptBlocks.push({ type: 'text', text: 'Inspect the attached image(s).' });
    }

    const now = Date.now();
    this.lastCancelledAt.delete(nativeSessionId);
    const activeRun: ActivePromptRun = {
      shSessionId,
      nativeSessionId,
      runId,
      startedAt: now,
      initialMtimeMs: this.getTranscriptMtime(nativeSessionId),
      lastUpdateAt: now,
      onEvent,
      onComplete,
    };
    this.activeRuns.set(nativeSessionId, activeRun);
    this.ensureWatchdog();
    onEvent({ sessionId: shSessionId, runId, kind: 'start' });

    // Run turn asynchronously so IPC `sendMessage` returns immediately while updates stream live
    const rpc = this.requestWithId('session/prompt', {
      sessionId: nativeSessionId,
      prompt: promptBlocks,
    });
    activeRun.rpcId = rpc.id;
    const promptPromise = rpc.promise
      .catch((err) => {
        if (this.activeRuns.get(nativeSessionId)?.runId !== runId) return;
        // Drop cached resume flag in case session needs fresh resume next time
        this.resumedSessions.delete(nativeSessionId);
        onEvent({
          sessionId: shSessionId,
          runId,
          kind: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.lastTranscriptMtime.set(nativeSessionId, this.getTranscriptMtime(nativeSessionId));
        if (this.activeRuns.get(nativeSessionId)?.runId === runId) {
          this.activeRuns.delete(nativeSessionId);
          if (this.activeRuns.size === 0) this.stopWatchdog();
          onEvent({ sessionId: shSessionId, runId, kind: 'done' });
          onComplete();
        }
      });
    activeRun.promptPromise = promptPromise;
  }

  async cancel(nativeSessionId: string): Promise<boolean> {
    this.inheritedActiveSessions.delete(nativeSessionId);
    this.inheritedNotifyAt.delete(nativeSessionId);
    const run = this.activeRuns.get(nativeSessionId);
    if (run) {
      this.lastCancelledAt.set(nativeSessionId, Date.now());
      this.activeRuns.delete(nativeSessionId);
      this.resumedSessions.delete(nativeSessionId);
      if (this.activeRuns.size === 0) this.stopWatchdog();
      let settled = false;
      const trackedPromise = run.promptPromise
        ? run.promptPromise.then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            }
          )
        : null;
      try {
        // Keep `run.rpcId` in `this.pending` while awaiting `session/cancel` so `agy acp`'s
        // `stopReason: "cancelled"` reply resolves `run.promptPromise` immediately (~50ms).
        this.sendJson({
          method: 'session/cancel',
          params: { sessionId: nativeSessionId },
        });
        if (trackedPromise) {
          await Promise.race([
            trackedPromise,
            new Promise<void>((r) => setTimeout(r, this.cancelAckMs)),
          ]);
        }
      } catch {
        // Ignore write error if worker already exited
      }
      if (!settled) {
        if (run.rpcId !== undefined) this.pending.delete(run.rpcId);
        // If `agy acp` ignored `session/cancel`, recycle the wedged worker when no other
        // session is actively running on it so the turn genuinely stops.
        if (this.activeRunCount() === 0) {
          console.warn(
            `[agyAcp] session/cancel timed out for ${run.shSessionId}; recycling wedged agy acp worker`
          );
          this.recycle();
        }
      }
      run.onEvent({ sessionId: run.shSessionId, runId: run.runId, kind: 'done' });
      run.onComplete();
      return true;
    }

    // Even when `nativeSessionId` is not tracked in `activeRuns` (e.g. a repeat Stop tap, an
    // inherited turn from before restart, or an untracked turn still running in `agy acp`),
    // still send `session/cancel` and escalate to recycling the worker if it stays running.
    if (this.isTransportAlive() && this.initialized) {
      this.lastCancelledAt.set(nativeSessionId, Date.now());
      this.resumedSessions.delete(nativeSessionId);
      try {
        this.sendJson({
          method: 'session/cancel',
          params: { sessionId: nativeSessionId },
        });
      } catch {
        // ignore if transport already closed
      }
      if (this.activeRunCount() === 0) {
        const waitMs = Math.min(this.cancelAckMs, ACP_ORPHAN_CANCEL_WAIT_MS);
        await new Promise<void>((r) => setTimeout(r, waitMs));
        if (
          this.activeRunCount() === 0 &&
          isExternalAntigravityTurnActive(this.getTranscriptPath(nativeSessionId))
        ) {
          console.warn(
            `[agyAcp] untracked session ${nativeSessionId} still running after session/cancel; recycling agy acp worker`
          );
          this.recycle();
        }
      }
      return true;
    }

    this.lastCancelledAt.set(nativeSessionId, Date.now());
    return false;
  }

  /**
   * Disconnects from the persistent detached daemon WITHOUT stopping `agy acp` or any
   * running turns / background tasks (used when Superharness Electron restarts or quits).
   * In direct non-daemon mode (unit tests), closes the direct child process.
   */
  disconnect(): void {
    this.stopWatchdog();
    this.initialized = false;
    this.initPromise = null;
    this.resumedSessions.clear();
    this.lastAppliedModel.clear();
    this.activeRuns.clear();
    this.inheritedActiveSessions.clear();
    this.inheritedNotifyAt.clear();
    this.pending.clear();
    if (this.socket) {
      const oldSock = this.socket;
      this.socket = null;
      try {
        oldSock.removeAllListeners();
        oldSock.destroy();
      } catch {
        // ignore
      }
      return;
    }
    if (this.proc) {
      const oldProc = this.proc;
      this.proc = null;
      try {
        oldProc.stdout?.removeAllListeners();
        oldProc.stderr?.removeAllListeners();
        oldProc.removeAllListeners();
        oldProc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  /**
   * Recycles the underlying `agy acp` worker process (used on wedged cancel timeout,
   * auth_required recovery, or post-upgrade host restart when idle).
   */
  recycle(): void {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      try {
        this.sendJson({ method: 'sh/recycle', params: {} });
      } catch {
        // ignore write errors
      }
    }
    this.disconnect();
  }

  /** Explicitly shuts down the detached daemon (used in test cleanup and daemon upgrades). */
  shutdownDaemon(): void {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      try {
        this.sendJson({ method: 'sh/shutdown', params: {} });
      } catch {
        // ignore
      }
    }
    this.disconnect();
  }

  close(): void {
    this.recycle();
  }
}

export class AgyAcpPool {
  private connections = new Map<AppDataDirName, AcpConnection>();
  private readonly opts: AgyAcpPoolOptions;
  private onExternalActivity?: (nativeSessionId: string) => void;

  constructor(optsOrCheck?: AntigravityTerminalCheck | AgyAcpPoolOptions) {
    this.opts =
      typeof optsOrCheck === 'function' ? { isTerminalCheck: optsOrCheck } : (optsOrCheck ?? {});
    this.onExternalActivity = this.opts.onExternalActivity;
  }

  setOnExternalActivity(fn: ((nativeSessionId: string) => void) | undefined): void {
    this.onExternalActivity = fn;
    for (const conn of this.connections.values()) {
      conn.setOnExternalActivity(fn);
    }
  }

  private getConn(dir: AppDataDirName): AcpConnection {
    let conn = this.connections.get(dir);
    if (!conn) {
      conn = new AcpConnection(dir, {
        ...this.opts,
        onExternalActivity: this.onExternalActivity,
      });
      this.connections.set(dir, conn);
    }
    return conn;
  }

  /**
   * Reconnects passively to any already-running persistent `agy-acp` daemons so sessions
   * that were mid-turn across a Superharness restart immediately appear live again.
   */
  async syncFromRunningDaemons(): Promise<void> {
    await Promise.all([
      this.getConn('antigravity').probeExistingDaemon(),
      this.getConn('antigravity-cli').probeExistingDaemon(),
    ]);
  }

  async sendPrompt(
    originApp: 'antigravity-app' | 'antigravity-cli',
    shSessionId: string,
    nativeSessionId: string,
    cwd: string,
    promptText: string,
    attachments: ImageAttachment[] | undefined,
    runId: string,
    onEvent: (ev: StreamEvent) => void,
    onComplete: () => void,
    model?: string,
    force = false
  ): Promise<void> {
    const dir: AppDataDirName = originApp === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity';
    await this.getConn(dir).sendPrompt(
      shSessionId,
      nativeSessionId,
      cwd,
      promptText,
      attachments,
      runId,
      onEvent,
      onComplete,
      model,
      force
    );
  }

  async createSession(
    originApp: 'antigravity-app' | 'antigravity-cli',
    cwd: string,
    model?: string
  ): Promise<string> {
    const dir: AppDataDirName = originApp === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity';
    return this.getConn(dir).createSession(cwd, model);
  }

  async forkSession(
    originApp: 'antigravity-app' | 'antigravity-cli',
    nativeSessionId: string,
    cwd: string,
    model?: string
  ): Promise<string> {
    const dir: AppDataDirName = originApp === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity';
    return this.getConn(dir).forkSession(nativeSessionId, cwd, model);
  }

  async cancel(nativeSessionId: string): Promise<boolean> {
    let cancelled = false;
    for (const conn of this.connections.values()) {
      if (await conn.cancel(nativeSessionId)) cancelled = true;
    }
    return cancelled;
  }

  /** Disconnects from persistent daemons without interrupting active sessions or background tasks. */
  disconnectAll(): void {
    for (const conn of this.connections.values()) {
      conn.disconnect();
    }
    this.connections.clear();
  }

  /** Recycles/stops workers; in direct mode kills direct children, in daemon mode recycles inner workers. */
  closeAll(): void {
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }

  /** Shuts down persistent daemons completely (for test cleanup). */
  shutdownDaemons(): void {
    for (const conn of this.connections.values()) {
      conn.shutdownDaemon();
    }
    this.connections.clear();
  }

  /** Prompts running over Superharness's own `agy acp` connections (including inherited daemon runs). */
  activeTurnCount(): number {
    let n = 0;
    for (const conn of this.connections.values()) n += conn.activeRunCount();
    return n;
  }

  hasActiveRun(nativeSessionId: string): boolean {
    for (const conn of this.connections.values()) {
      if (conn.hasActiveRun(nativeSessionId)) return true;
    }
    return false;
  }

  getActiveRunIds(): Set<string> {
    const ids = new Set<string>();
    for (const conn of this.connections.values()) {
      for (const id of conn.getActiveRunIds()) ids.add(id);
    }
    return ids;
  }

  getCancelledAt(nativeSessionId: string): number {
    let latest = 0;
    for (const conn of this.connections.values()) {
      latest = Math.max(latest, conn.getCancelledAt(nativeSessionId));
    }
    return latest;
  }

  wasCancelledAfter(nativeSessionId: string, transcriptMtimeMs: number): boolean {
    for (const conn of this.connections.values()) {
      if (conn.wasCancelledAfter(nativeSessionId, transcriptMtimeMs)) return true;
    }
    return false;
  }

  /** Recycles idle workers (e.g. after an `agy` binary upgrade); returns how many were recycled. */
  closeIdle(): number {
    let n = 0;
    for (const [dir, conn] of Array.from(this.connections.entries())) {
      if (conn.activeRunCount() > 0) continue;
      conn.recycle();
      this.connections.delete(dir);
      n++;
    }
    return n;
  }
}

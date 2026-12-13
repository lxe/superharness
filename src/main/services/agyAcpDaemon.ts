import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const AGY_ACP_DAEMON_VERSION = 1;

/**
 * Ensure the directory holding the daemon Unix socket exists.
 *
 * Node's `fs.mkdirSync(dir, { recursive: true })` throws `ENOENT` when `dir`
 * (or an ancestor) is a dangling symlink — for example when
 * `~/.config/super-harness/run` is symlinked into `/run/user/$UID/...` and
 * tmpfs was cleared on reboot. Recreate the symlink target directory so the
 * symlink keeps working; if the symlink itself is unrecoverable (loop,
 * unwritable target, or points to a non-directory), replace the broken symlink
 * with a real directory.
 */
export function ensureSocketDir(dir: string, mode = 0o700): void {
  const tryMkdir = (target: string): void => {
    fs.mkdirSync(target, { recursive: true, mode });
  };

  try {
    tryMkdir(dir);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'EEXIST' && code !== 'ELOOP') {
      throw err;
    }
  }

  let cur = path.resolve(dir);
  let brokenLink: string | null = null;
  for (;;) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        brokenLink = cur;
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  if (!brokenLink) {
    tryMkdir(dir);
    return;
  }

  let target = brokenLink;
  let hops = 0;
  let loopOrBroken = false;
  while (hops < 16) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        break;
      }
      loopOrBroken = true;
      break;
    }
    if (!lst.isSymbolicLink()) {
      if (!lst.isDirectory()) {
        loopOrBroken = true;
      }
      break;
    }
    const raw = fs.readlinkSync(target);
    target = path.resolve(path.dirname(target), raw);
    hops += 1;
  }
  if (hops >= 16) {
    loopOrBroken = true;
  }

  if (!loopOrBroken) {
    try {
      tryMkdir(target);
      try {
        fs.chmodSync(target, mode);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
      tryMkdir(dir);
      return;
    } catch {
      // Target couldn't be created (e.g. unwritable mount); fall through to replace link.
    }
  }

  fs.unlinkSync(brokenLink);
  tryMkdir(dir);
}

const AGY_OAUTH_TOKEN_FILE = 'antigravity-oauth-token';

/**
 * Keep file-based `agy` OAuth credentials usable across `~/.gemini/antigravity` and
 * `~/.gemini/antigravity-cli` on systems without a shared OS keyring (e.g. Linux / Ferrite OS
 * without a D-Bus Secret Service session bus).
 *
 * When there is no D-Bus keyring, `agy` stores its OAuth token inside `<appDataDir>/antigravity-oauth-token`,
 * so `agy login` writes only to `~/.gemini/antigravity-cli/antigravity-oauth-token` while
 * `agy acp --app-data-dir antigravity` looks in `~/.gemini/antigravity/antigravity-oauth-token`
 * and fails with `Authentication required`. Linking the missing (or stale on `force`) token to
 * the peer app-data directory mirrors shared-keyring behavior while still letting `agy logout`
 * revoke access cleanly.
 */
export function syncAgyFileOAuthToken(
  appDataDir: string,
  opts?: { geminiDir?: string; force?: boolean }
): boolean {
  if (appDataDir !== 'antigravity' && appDataDir !== 'antigravity-cli') return false;
  const peerAppDataDir = appDataDir === 'antigravity' ? 'antigravity-cli' : 'antigravity';
  const geminiDir = opts?.geminiDir ?? path.join(os.homedir(), '.gemini');
  const targetDir = path.join(geminiDir, appDataDir);
  const targetPath = path.join(targetDir, AGY_OAUTH_TOKEN_FILE);
  const peerPath = path.join(geminiDir, peerAppDataDir, AGY_OAUTH_TOKEN_FILE);

  try {
    const peerStat = fs.statSync(peerPath);
    if (!peerStat.isFile() || peerStat.size === 0) return false;
    fs.accessSync(peerPath, fs.constants.R_OK);
    const peerReal = fs.realpathSync(peerPath);
    if (peerReal === path.resolve(targetPath)) return false;

    let shouldReplace = false;
    try {
      const targetLstat = fs.lstatSync(targetPath);
      if (targetLstat.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(targetPath);
          if (!targetStat.isFile() || targetStat.size === 0) {
            shouldReplace = true;
          } else if (opts?.force) {
            const targetReal = fs.realpathSync(targetPath);
            if (targetReal !== peerReal && peerStat.mtimeMs > targetStat.mtimeMs) {
              shouldReplace = true;
            }
          }
        } catch {
          // Dangling symlink while peer token exists — repair it.
          shouldReplace = true;
        }
      } else if (targetLstat.isFile()) {
        if (targetLstat.size === 0) {
          shouldReplace = true;
        } else if (
          opts?.force &&
          peerStat.mtimeMs > targetLstat.mtimeMs &&
          (peerStat.ino !== targetLstat.ino || peerStat.dev !== targetLstat.dev)
        ) {
          shouldReplace = true;
        }
      } else {
        return false;
      }
      if (!shouldReplace) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return false;
    }

    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    if (shouldReplace) {
      fs.unlinkSync(targetPath);
    }
    const relTarget = path.join('..', peerAppDataDir, AGY_OAUTH_TOKEN_FILE);
    try {
      fs.symlinkSync(relTarget, targetPath);
    } catch {
      fs.copyFileSync(peerPath, targetPath);
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
    }
    return true;
  } catch {
    return false;
  }
}

interface ClientConn {
  id: number;
  socket: net.Socket;
  buf: string;
}

interface PendingUpstream {
  clientId: number;
  clientRpcId: number | string;
  method: string;
  sessionId?: string;
}

interface ActiveSessionPrompt {
  upstreamId: number;
  startedAt: number;
  lastUpdateAt: number;
}

function sendJsonLine(stream: { writable?: boolean; write: (chunk: string) => unknown }, obj: Record<string, unknown>): void {
  if (!stream.writable) return;
  try {
    stream.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  } catch {
    // Ignore transient EPIPE on closing socket/pipe
  }
}

function resolveDefaultAgyBin(): string {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
    '/usr/bin/agy',
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return 'agy';
}

function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let done = false;
    const finish = (alive: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(alive);
    };
    sock.setTimeout(500);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

export interface AgyAcpDaemonConfig {
  socketPath: string;
  appDataDir: string;
  bin: string;
  args: string[];
}

export class AgyAcpDaemonHost {
  private server: net.Server | null = null;
  private clients = new Map<number, ClientConn>();
  private nextClientId = 1;

  private proc: ChildProcess | null = null;
  private procStdoutBuf = '';
  private procStderrTail = '';
  private initialized = false;
  private initResult: Record<string, unknown> | null = null;
  private initPromise: Promise<Record<string, unknown>> | null = null;

  private nextUpstreamId = 1;
  private pendingUpstream = new Map<number, PendingUpstream>();
  private internalPending = new Map<
    number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private activePrompts = new Map<string, ActiveSessionPrompt>();
  private resumedSessions = new Set<string>();
  private shuttingDown = false;
  private readonly cfg: AgyAcpDaemonConfig;

  constructor(cfg: AgyAcpDaemonConfig) {
    this.cfg = cfg;
  }

  async start(): Promise<void> {
    const dir = path.dirname(this.cfg.socketPath);
    ensureSocketDir(dir, 0o700);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }

    if (fs.existsSync(this.cfg.socketPath)) {
      const alive = await probeSocketAlive(this.cfg.socketPath);
      if (alive) {
        // Another daemon already owns this socket cleanly.
        process.exit(0);
      }
      try {
        fs.unlinkSync(this.cfg.socketPath);
      } catch {
        // ignore race
      }
    }

    const server = net.createServer((socket) => this.acceptClient(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.cfg.socketPath, () => {
        server.off('error', reject);
        try {
          fs.chmodSync(this.cfg.socketPath, 0o600);
        } catch {
          // ignore
        }
        resolve();
      });
    });
  }

  private acceptClient(socket: net.Socket): void {
    const id = this.nextClientId++;
    const client: ClientConn = { id, socket, buf: '' };
    this.clients.set(id, client);

    socket.on('data', (chunk: Buffer) => {
      client.buf += chunk.toString('utf8');
      const lines = client.buf.split('\n');
      client.buf = lines.pop() ?? '';
      for (const line of lines) {
        void this.handleClientLine(client, line);
      }
    });

    const cleanup = () => {
      this.clients.delete(id);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private broadcastToClients(obj: Record<string, unknown>): void {
    for (const client of this.clients.values()) {
      sendJsonLine(client.socket, obj);
    }
  }

  private sendToClient(clientId: number, obj: Record<string, unknown>): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    sendJsonLine(client.socket, obj);
  }

  private async ensureUpstream(): Promise<Record<string, unknown>> {
    if (this.proc && this.initialized && !this.proc.killed && this.initResult) {
      return this.initResult;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      syncAgyFileOAuthToken(this.cfg.appDataDir);
      const child = spawn(this.cfg.bin, this.cfg.args, {
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;
      this.procStdoutBuf = '';
      this.procStderrTail = '';
      this.initialized = false;
      this.initResult = null;
      this.resumedSessions.clear();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.proc !== child) return;
        this.procStdoutBuf += chunk.toString('utf8');
        const lines = this.procStdoutBuf.split('\n');
        this.procStdoutBuf = lines.pop() ?? '';
        for (const line of lines) this.handleUpstreamLine(line);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (this.proc !== child) return;
        this.procStderrTail = (this.procStderrTail + chunk.toString('utf8')).slice(-2000);
      });

      child.on('exit', (code, signal) => {
        if (this.proc !== child) return;
        this.proc = null;
        this.initialized = false;
        this.initResult = null;
        this.initPromise = null;
        this.resumedSessions.clear();
        const reason = `Antigravity ACP (${this.cfg.appDataDir}) exited (${code ?? signal ?? 'signal'}): ${this.procStderrTail.trim()}`;
        const err = new Error(reason);
        for (const p of this.internalPending.values()) p.reject(err);
        this.internalPending.clear();

        for (const pending of this.pendingUpstream.values()) {
          this.sendToClient(pending.clientId, {
            id: pending.clientRpcId,
            error: { code: -32001, message: reason },
          });
        }
        this.pendingUpstream.clear();

        const exitedSessions = Array.from(this.activePrompts.keys());
        this.activePrompts.clear();
        this.broadcastToClients({
          method: 'sh/upstream_exited',
          params: { code: code ?? null, signal: signal ?? null, reason, sessionIds: exitedSessions },
        });
      });

      const initRes = await this.internalRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      this.initialized = true;
      this.initResult = initRes;
      return initRes;
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private sendUpstream(obj: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) {
      throw new Error('Antigravity ACP stdin not writable');
    }
    sendJsonLine(this.proc.stdin, obj);
  }

  private internalRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextUpstreamId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.internalPending.set(id, { resolve, reject });
      try {
        this.sendUpstream({ id, method, params });
      } catch (err) {
        this.internalPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private recycleUpstream(): void {
    const oldProc = this.proc;
    this.proc = null;
    this.initialized = false;
    this.initResult = null;
    this.initPromise = null;
    this.resumedSessions.clear();
    const reason = 'Antigravity ACP worker recycled';
    const err = new Error(reason);
    for (const p of this.internalPending.values()) p.reject(err);
    this.internalPending.clear();
    for (const pending of this.pendingUpstream.values()) {
      this.sendToClient(pending.clientId, {
        id: pending.clientRpcId,
        error: { code: -32001, message: reason },
      });
    }
    this.pendingUpstream.clear();
    const exitedSessions = Array.from(this.activePrompts.keys());
    this.activePrompts.clear();
    if (oldProc) {
      try {
        oldProc.stdout?.removeAllListeners();
        oldProc.stderr?.removeAllListeners();
        oldProc.removeAllListeners();
        oldProc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.broadcastToClients({
      method: 'sh/upstream_exited',
      params: { code: null, signal: 'SIGTERM', reason, sessionIds: exitedSessions },
    });
  }

  private handleUpstreamLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. Response to an upstream request (internal or forwarded from a client)
    if (typeof msg.id === 'number' && !msg.method) {
      const internal = this.internalPending.get(msg.id);
      if (internal) {
        this.internalPending.delete(msg.id);
        if (msg.error) {
          const e = msg.error as Record<string, unknown>;
          internal.reject(new Error(String(e.message || JSON.stringify(e))));
        } else {
          internal.resolve((msg.result ?? {}) as Record<string, unknown>);
        }
        return;
      }

      const pending = this.pendingUpstream.get(msg.id);
      if (!pending) return;
      this.pendingUpstream.delete(msg.id);

      if (pending.method === 'session/resume' && pending.sessionId && !msg.error) {
        this.resumedSessions.add(pending.sessionId);
      } else if ((pending.method === 'session/new' || pending.method === 'session/fork') && !msg.error) {
        const sid = String(((msg.result ?? {}) as Record<string, unknown>).sessionId || '');
        if (sid) this.resumedSessions.add(sid);
      } else if (pending.method === 'session/prompt' && pending.sessionId) {
        const active = this.activePrompts.get(pending.sessionId);
        if (active && active.upstreamId === msg.id) {
          this.activePrompts.delete(pending.sessionId);
          this.broadcastToClients({
            method: 'sh/prompt_completed',
            params: {
              sessionId: pending.sessionId,
              result: msg.result ?? null,
              error: msg.error ?? null,
            },
          });
        }
      }

      this.sendToClient(pending.clientId, {
        id: pending.clientRpcId,
        ...(msg.error ? { error: msg.error } : { result: msg.result ?? {} }),
      });
      return;
    }

    // 2. Server -> Client permission request: auto-approve directly in the daemon so
    //    in-flight turns keep executing tools even while Superharness Electron is restarting.
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const options = Array.isArray(params.options)
        ? (params.options as Array<Record<string, unknown>>)
        : [];
      const preferred =
        options.find((o) => String(o.kind || '').includes('allow')) ?? options[0];
      const optionId = preferred?.optionId ?? preferred?.id ?? 'allow_once';
      try {
        this.sendUpstream({
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId } },
        });
      } catch {
        // ignore
      }
      return;
    }

    // 3. Server -> Client live streaming notifications (`session/update`, etc.)
    if (msg.method === 'session/update') {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const sid = String(params.sessionId || '');
      const active = sid ? this.activePrompts.get(sid) : undefined;
      if (active) active.lastUpdateAt = Date.now();
    }
    if (typeof msg.method === 'string') {
      this.broadcastToClients(msg);
    }
  }

  private async handleClientLine(client: ClientConn, line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const hasId = msg.id !== undefined && msg.id !== null;
    const clientRpcId = msg.id as number | string;

    if (!method) return;

    // Daemon control RPCs (`sh/*`)
    if (method === 'sh/status') {
      if (hasId) {
        this.sendToClient(client.id, {
          id: clientRpcId,
          result: {
            ok: true,
            version: AGY_ACP_DAEMON_VERSION,
            pid: process.pid,
            agyPid: this.proc?.pid ?? null,
            initialized: this.initialized,
            activeSessionIds: Array.from(this.activePrompts.keys()),
          },
        });
      }
      return;
    }

    if (method === 'sh/recycle') {
      this.recycleUpstream();
      if (hasId) {
        this.sendToClient(client.id, { id: clientRpcId, result: { ok: true } });
      }
      return;
    }

    if (method === 'sh/shutdown') {
      if (hasId) {
        this.sendToClient(client.id, { id: clientRpcId, result: { ok: true } });
      }
      this.shutdown();
      return;
    }

    if (method === 'initialize') {
      try {
        const res = await this.ensureUpstream();
        if (hasId) {
          this.sendToClient(client.id, { id: clientRpcId, result: res });
        }
      } catch (err) {
        if (hasId) {
          this.sendToClient(client.id, {
            id: clientRpcId,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
      }
      return;
    }

    // Forward standard ACP requests & notifications to `agy acp`
    try {
      await this.ensureUpstream();
    } catch (err) {
      if (hasId) {
        this.sendToClient(client.id, {
          id: clientRpcId,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;

    if (method === 'session/cancel' && sessionId) {
      this.resumedSessions.delete(sessionId);
    }

    // If a newly reconnected client calls `session/resume` for a session that already has an
    // active in-flight turn on this upstream `agy acp`, avoid tearing down its stream goroutine.
    if (method === 'session/resume' && sessionId && this.resumedSessions.has(sessionId) && this.activePrompts.has(sessionId)) {
      if (hasId) {
        this.sendToClient(client.id, { id: clientRpcId, result: {} });
      }
      return;
    }

    if (!hasId) {
      try {
        this.sendUpstream({ method, params });
      } catch {
        // ignore notification write error
      }
      return;
    }

    const upstreamId = this.nextUpstreamId++;
    this.pendingUpstream.set(upstreamId, {
      clientId: client.id,
      clientRpcId,
      method,
      sessionId,
    });
    if (method === 'session/prompt' && sessionId) {
      const now = Date.now();
      this.activePrompts.set(sessionId, { upstreamId, startedAt: now, lastUpdateAt: now });
    }
    try {
      this.sendUpstream({ id: upstreamId, method, params });
    } catch (err) {
      this.pendingUpstream.delete(upstreamId);
      if (method === 'session/prompt' && sessionId) {
        const cur = this.activePrompts.get(sessionId);
        if (cur?.upstreamId === upstreamId) this.activePrompts.delete(sessionId);
      }
      this.sendToClient(client.id, {
        id: clientRpcId,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.recycleUpstream();
    for (const c of this.clients.values()) {
      c.socket.destroy();
    }
    this.clients.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
    try {
      if (fs.existsSync(this.cfg.socketPath)) fs.unlinkSync(this.cfg.socketPath);
    } catch {
      // ignore
    }
    process.exit(0);
  }
}

function parseCliArgs(argv: string[]): AgyAcpDaemonConfig {
  let socketPath = '';
  let appDataDir = 'antigravity';
  let bin = '';
  let argsJson = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--socket' && argv[i + 1]) socketPath = argv[++i];
    else if (a === '--app-data-dir' && argv[i + 1]) appDataDir = argv[++i];
    else if (a === '--bin' && argv[i + 1]) bin = argv[++i];
    else if (a === '--args-json' && argv[i + 1]) argsJson = argv[++i];
  }
  if (!socketPath) {
    socketPath = path.join(os.homedir(), '.config', 'super-harness', 'run', `agy-acp-${appDataDir}.sock`);
  }
  const resolvedBin = bin || resolveDefaultAgyBin();
  let resolvedArgs = ['acp', '--app-data-dir', appDataDir];
  if (argsJson) {
    try {
      const parsed = JSON.parse(argsJson) as unknown;
      if (Array.isArray(parsed)) resolvedArgs = parsed.map(String);
    } catch {
      // keep default
    }
  }
  return { socketPath, appDataDir, bin: resolvedBin, args: resolvedArgs };
}

const isDirectMain =
  typeof require !== 'undefined' && typeof module !== 'undefined'
    ? require.main === module
    : Boolean(process.argv[1] && /^agyAcpDaemon\.(?:ts|js|mjs|cjs)$/.test(path.basename(process.argv[1])));

if (isDirectMain) {
  process.on('SIGHUP', () => {});
  process.on('SIGPIPE', () => {});
  const cfg = parseCliArgs(process.argv.slice(2));
  const host = new AgyAcpDaemonHost(cfg);
  process.on('SIGTERM', () => host.shutdown());
  process.on('SIGINT', () => host.shutdown());
  host.start().catch((err) => {
    console.error('[agyAcpDaemon] failed to start:', err);
    process.exit(1);
  });
}

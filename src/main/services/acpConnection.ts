import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { ImageAttachment } from '../../shared/types';

/**
 * One Agent Client Protocol agent process (https://agentclientprotocol.com): JSON-RPC 2.0,
 * one message per line, over the agent's stdin/stdout. Shared by the Grok host and the generic
 * ACP harness; each adds its own sessions on top.
 *
 *  - Every request has a timeout (30s unless the caller passes another, or null for a whole
 *    `session/prompt` turn), so a stuck agent fails the call instead of wedging the chat.
 *  - When the process ends, every open request fails with the reason and `onExit` runs once.
 *  - Superharness has no approval UI, so a permission prompt is allowed once; any other request
 *    from the agent is declined. The client advertises no file-system or terminal capabilities.
 *  - `close` ends stdin, then sends SIGTERM after 2s and SIGKILL 5s later if it is still running.
 */

export const ACP_RESPONSE_TIMEOUT_MS = 30_000;
const TERM_GRACE_MS = 2_000;
const KILL_GRACE_MS = 5_000;

export interface AcpConnectionOptions {
  command: string;
  args?: string[];
  cwd: string;
  /** Added to the app's environment. */
  env?: Record<string, string>;
  /** Names the agent in errors, such as "Grok". */
  label: string;
  /** Optional override for picking an option on `session/request_permission` (defaults to `pickAllowOption`). */
  pickPermissionOption?: (params: Record<string, unknown>) => string | undefined;
  /** Notifications from the agent; a leading underscore (extension methods) is dropped. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Runs once when the process ends or is closed. */
  onExit?: (conn: AcpConnection, reason: string) => void;
}

interface Pending {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

export const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/** The option a permission prompt is answered with: allow once, else any allow, else the first. */
export function pickAllowOption(params: Record<string, unknown>): string | undefined {
  const options = (Array.isArray(params.options) ? params.options : []).map(asRecord);
  const pick =
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow')) ??
    options[0];
  return typeof pick?.optionId === 'string' ? pick.optionId : undefined;
}

/** ACP prompt content: the text, then attachments as base64 image blocks (unreadable files skipped). */
export function buildAcpPromptBlocks(text: string, attachments?: ImageAttachment[]): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (text) blocks.push({ type: 'text', text });
  for (const att of attachments ?? []) {
    try {
      blocks.push({
        type: 'image',
        data: fs.readFileSync(att.path).toString('base64'),
        mimeType: att.mimeType?.startsWith('image/') ? att.mimeType : 'image/png',
      });
    } catch {
      // Attachment vanished; the text still goes through.
    }
  }
  return blocks;
}

export class AcpConnection {
  /** The agent's `initialize` result (capabilities, auth methods, agent info). */
  init: Record<string, unknown> = {};
  private proc: ChildProcess | null;
  private stdoutBuf = '';
  private stderrTail = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private exited = false;

  private constructor(private readonly opts: AcpConnectionOptions) {
    const proc = spawn(opts.command, opts.args ?? [], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    proc.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nl).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line.trim()) this.handleLine(line);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    proc.on('error', (err) => this.finish(err.message));
    proc.on('close', (code, signal) => this.finish(this.exitReason(code, signal)));
  }

  /** Starts the agent and runs the `initialize` handshake; the process is closed if that fails. */
  static async open(opts: AcpConnectionOptions, timeoutMs = ACP_RESPONSE_TIMEOUT_MS): Promise<AcpConnection> {
    const conn = new AcpConnection(opts);
    try {
      conn.init = await conn.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'super-harness', version: '1' },
        },
        timeoutMs
      );
      return conn;
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  get alive(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.exited ? undefined : this.proc?.pid;
  }

  get agentCapabilities(): Record<string, unknown> {
    return asRecord(this.init.agentCapabilities);
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null = ACP_RESPONSE_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited) {
        reject(new Error(`${this.opts.label} is not running`));
        return;
      }
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`${this.opts.label} did not answer ${method} within ${timeoutMs / 1000}s`));
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ method, params });
  }

  /** Stops the agent; open requests fail and `onExit` runs now, not when the process is gone. */
  close(): void {
    const proc = this.proc;
    this.finish(`${this.opts.label} was closed`);
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.stdin?.end();
    } catch {
      // already closed
    }
    const kill = (signal: NodeJS.Signals) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      try {
        proc.kill(signal);
      } catch {
        // already gone
      }
    };
    setTimeout(() => {
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS).unref?.();
    }, TERM_GRACE_MS).unref?.();
  }

  private exitReason(code: number | null, signal: NodeJS.Signals | null): string {
    const tail = this.stderrTail.trim().split('\n').pop();
    return tail || `${this.opts.label} exited (${code ?? signal ?? 'unknown'})`;
  }

  private finish(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    this.opts.onExit?.(this, reason);
  }

  private send(obj: Record<string, unknown>): void {
    try {
      this.proc?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
    } catch {
      // The process is closing; `finish` settles everything.
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // agents may log non-JSON lines
    }
    const method = typeof msg.method === 'string' ? msg.method.replace(/^_/, '') : '';
    if (!method && typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const e = asRecord(msg.error);
        const data = typeof e.data === 'string' ? `: ${e.data}` : '';
        p.reject(new Error(`${String(e.message ?? 'error')}${data}`));
      } else p.resolve(asRecord(msg.result));
      return;
    }
    if (method && msg.id !== undefined) {
      if (method === 'session/request_permission') {
        const optionId = (this.opts.pickPermissionOption ?? pickAllowOption)(asRecord(msg.params));
        this.send({
          id: msg.id,
          result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
        });
        return;
      }
      this.send({ id: msg.id, error: { code: -32601, message: `Superharness does not handle ${method}` } });
      return;
    }
    if (method) this.opts.onNotification?.(method, asRecord(msg.params));
  }
}

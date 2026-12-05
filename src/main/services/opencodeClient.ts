import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { whichBinary } from '../utils/system';

const execFileAsync = promisify(execFile);

/**
 * Client for the OpenCode background server (`opencode service`), the process every
 * OpenCode client shares (the TUI, the web app, `opencode run`) unless started with
 * `--standalone`. Super Harness talks to it over its v2 HTTP API (`/api/...`) with HTTP
 * basic auth (user `opencode`, password from the service record), and follows the global
 * `/api/event` server-sent event stream for live activity.
 *
 * The server writes its URL and password to `$XDG_STATE_HOME/opencode/service.json` when
 * it starts; the client re-reads that file on every connection attempt, so a restarted
 * server on a new port is picked up without restarting Super Harness.
 */

export const OPENCODE_DATA_DIR = path.join(
  process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
  'opencode'
);
export const OPENCODE_DB = path.join(OPENCODE_DATA_DIR, 'opencode.db');
export const OPENCODE_SERVICE_RECORD = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'opencode',
  'service.json'
);

/** `opencode` on PATH, else the installer's default location. */
export async function resolveOpencodeBinary(): Promise<string | null> {
  const onPath = await whichBinary('opencode');
  if (onPath) return onPath;
  const fallback = path.join(os.homedir(), '.opencode', 'bin', 'opencode');
  return fs.existsSync(fallback) ? fallback : null;
}

export interface OpencodeServiceRecord {
  url: string;
  password: string;
  pid?: number;
}

export function readOpencodeServiceRecord(file = OPENCODE_SERVICE_RECORD): OpencodeServiceRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof raw.url !== 'string' || typeof raw.password !== 'string') return null;
    return { url: raw.url.replace(/\/+$/, ''), password: raw.password, pid: typeof raw.pid === 'number' ? raw.pid : undefined };
  } catch {
    return null;
  }
}

export class OpencodeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface OpencodeEvent {
  id?: string;
  type: string;
  created?: number;
  data?: Record<string, unknown>;
}

/** Parses one SSE `data:` payload; null for keep-alives and malformed frames. */
export function parseOpencodeSseData(payload: string): OpencodeEvent | null {
  try {
    const obj = JSON.parse(payload) as Record<string, unknown>;
    if (typeof obj.type !== 'string') return null;
    return {
      id: typeof obj.id === 'string' ? obj.id : undefined,
      type: obj.type,
      created: typeof obj.created === 'number' ? obj.created : undefined,
      data: obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined,
    };
  } catch {
    return null;
  }
}

export class OpencodeServerClient {
  private eventReq: http.ClientRequest | null = null;
  private eventUrl: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private listener: ((ev: OpencodeEvent) => void) | null = null;
  private closed = false;
  /** True while the event stream is connected (a cheap "server is up" signal). */
  streaming = false;

  constructor(private readonly recordPath = OPENCODE_SERVICE_RECORD) {}

  record(): OpencodeServiceRecord | null {
    return readOpencodeServiceRecord(this.recordPath);
  }

  private authHeader(rec: OpencodeServiceRecord): string {
    return `Basic ${Buffer.from(`opencode:${rec.password}`).toString('base64')}`;
  }

  /** JSON request; returns the parsed body (the API wraps results in `{ data }`). */
  async request<T = unknown>(method: string, apiPath: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const rec = this.record();
    if (!rec) throw new OpencodeHttpError(0, 'OpenCode server is not running (no service record)');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${rec.url}${apiPath}`, {
        method,
        headers: { Authorization: this.authHeader(rec), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 400);
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const err = (parsed.error ?? parsed) as Record<string, unknown>;
          if (typeof err.message === 'string') msg = err.message;
        } catch {
          // plain-text error
        }
        throw new OpencodeHttpError(res.status, `OpenCode ${method} ${apiPath} failed (${res.status}): ${msg}`);
      }
      return (text ? JSON.parse(text) : null) as T;
    } catch (err) {
      if (err instanceof OpencodeHttpError) throw err;
      throw new OpencodeHttpError(0, `OpenCode server unreachable: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** `data` of a `{ data }` response. */
  async get<T = unknown>(apiPath: string, timeoutMs?: number): Promise<T> {
    const res = await this.request<{ data: T }>('GET', apiPath, undefined, timeoutMs);
    return res?.data as T;
  }

  async isUp(): Promise<boolean> {
    try {
      await this.request('GET', '/api/info', undefined, 2500);
      return true;
    } catch {
      return false;
    }
  }

  /** Starts the user's OpenCode background service (what `opencode` itself does on launch). */
  async startService(): Promise<boolean> {
    const bin = await resolveOpencodeBinary();
    if (!bin) return false;
    try {
      await execFileAsync(bin, ['service', 'start'], { timeout: 20_000 });
    } catch {
      // fall through to the probe; `start` may report "already running"
    }
    for (let i = 0; i < 20; i++) {
      if (await this.isUp()) {
        this.connectEvents();
        return true;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  /** Restarts the OpenCode background service onto a newly upgraded binary and reconnects SSE. */
  async restartService(): Promise<boolean> {
    const bin = await resolveOpencodeBinary();
    if (!bin) return false;
    this.close();
    try {
      await execFileAsync(bin, ['service', 'restart'], { timeout: 20_000 });
    } catch {
      return false;
    }
    for (let i = 0; i < 20; i++) {
      if (await this.isUp()) {
        this.connectEvents();
        return true;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  /** Follows `/api/event`; reconnects every few seconds while the server is down. */
  setEventListener(fn: ((ev: OpencodeEvent) => void) | null): void {
    this.listener = fn;
    if (fn) this.connectEvents();
  }

  connectEvents(): void {
    if (this.closed || !this.listener) return;
    const rec = this.record();
    const url = rec ? `${rec.url}/api/event` : null;
    if (this.eventReq && url === this.eventUrl) return;
    this.disconnectEvents();
    if (!rec || !url) {
      this.scheduleReconnect();
      return;
    }
    this.eventUrl = url;
    const req = http.get(url, { headers: { Authorization: this.authHeader(rec), Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        this.dropStream(req);
        return;
      }
      this.streaming = true;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk: string) => {
        buf += chunk.replace(/\r/g, '');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const data = frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue;
          const ev = parseOpencodeSseData(data);
          if (ev) {
            try {
              this.listener?.(ev);
            } catch {
              // a listener error must not kill the stream
            }
          }
        }
      });
      res.on('end', () => this.dropStream(req));
      res.on('error', () => this.dropStream(req));
    });
    req.on('error', () => this.dropStream(req));
    req.setTimeout(0);
    this.eventReq = req;
  }

  private dropStream(req: http.ClientRequest): void {
    if (this.eventReq !== req) return;
    this.eventReq = null;
    this.eventUrl = null;
    this.streaming = false;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || !this.listener) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectEvents();
    }, 5000);
    this.reconnectTimer.unref?.();
  }

  private disconnectEvents(): void {
    const req = this.eventReq;
    this.eventReq = null;
    this.eventUrl = null;
    this.streaming = false;
    try {
      req?.destroy();
    } catch {
      // ignore
    }
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.disconnectEvents();
  }
}

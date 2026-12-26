import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImageAttachment, UnifiedSession } from '../../shared/types';
import { loadRemoteHosts } from '../adapters/remoteClaude';
import {
  CODEX_ALL_USER_SOURCE_KINDS,
  CodexAppServerClient,
  type CodexAppServerItemBlockMapper,
} from './codexAppServerClient';

/**
 * Codex threads on other machines, found the way Codex finds them and reached through each
 * machine's own Codex service.
 *
 * Discovery is Codex's remote control: every machine with remote control on enrolls with
 * ChatGPT as a remote environment, and `GET /backend-api/wham/remote/control/environments`
 * lists them (the list the Codex app shows). Controlling one through ChatGPT's relay needs the
 * Codex app's TPM-held device key and is not open to other apps, so Superharness reaches a
 * listed machine it can also SSH into by forwarding that machine's Codex app-server socket
 * (`~/.codex/app-server-control/app-server-control.sock`) and speaking the same app-server
 * protocol it uses locally. Threads stay in sync with the Codex app on that machine.
 */

export interface CodexRemoteEnvironment {
  envId: string;
  name: string;
  hostName: string;
  online: boolean;
  busy: boolean;
  os?: string;
  installationId?: string;
}

const AUTH_PATH = path.join(os.homedir(), '.codex', 'auth.json');
const ENV_URL = 'https://chatgpt.com/backend-api/wham/remote/control/environments?limit=100';
const SSH_BASE = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6'];

/** Lists this account's Codex remote-control machines, with Codex's own login. */
export async function fetchCodexRemoteEnvironments(): Promise<CodexRemoteEnvironment[]> {
  const auth = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')) as {
    tokens?: { access_token?: string; account_id?: string };
  };
  const token = auth.tokens?.access_token;
  if (!token) return [];
  const res = await fetch(ENV_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      'ChatGPT-Account-Id': auth.tokens?.account_id ?? '',
      originator: 'codex_cli_rs',
      'User-Agent': 'codex_cli_rs',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Codex remote environments: HTTP ${res.status}`);
  const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
  return (body.items ?? []).map((e) => ({
    envId: String(e.env_id ?? ''),
    name: String(e.display_name ?? e.name ?? e.host_name ?? ''),
    hostName: String(e.host_name ?? e.name ?? ''),
    online: e.online === true,
    busy: e.busy === true,
    os: typeof e.os === 'string' ? e.os : undefined,
    installationId: typeof e.installation_id === 'string' ? e.installation_id : undefined,
  }));
}

/** "lxebook-2021.local" and "lxebook-2021" are the same machine. */
export function sameMachineName(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\.local\.?$/, '').replace(/\.$/, '');
  return Boolean(a && b) && norm(a) === norm(b);
}

function sshOut(host: string, cmd: string, timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ssh', [...SSH_BASE, host, cmd], { timeout }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout).trim())
    );
  });
}

/** One machine: its SSH host, the forwarded socket, and a Codex client on it. */
interface RemoteCodexHost {
  host: string;
  label: string;
  env: CodexRemoteEnvironment;
  localSock: string;
  tunnel: ChildProcess | null;
  client: CodexAppServerClient;
  failedAt: number;
  lastSessions: UnifiedSession[];
  lastSeenAt: number;
  supportsRecencySort: boolean;
}

/**
 * Resolves a remote Codex thread's true activity timestamp.
 *
 * Codex app-server's `updatedAt` reflects rollout file `mtime` (which gets bumped whenever
 * Codex touches/resumes/migrates a thread even with zero new messages), whereas `recencyAt`
 * tracks actual conversation turns. Prefer `recencyAt` for idle threads so untouched remote
 * threads never jump to "now" in the sidebar; for actively running threads take the max.
 */
export function resolveRemoteCodexUpdatedAt(
  t: Record<string, unknown>,
  isActive: boolean
): number {
  const updatedAt =
    (typeof t.updatedAt === 'number' && Number.isFinite(t.updatedAt) ? t.updatedAt : 0) * 1000;
  const recencyAt =
    (typeof t.recencyAt === 'number' && Number.isFinite(t.recencyAt) ? t.recencyAt : 0) * 1000;
  if (isActive) return Math.max(recencyAt, updatedAt);
  if (recencyAt > 0) return recencyAt;
  return updatedAt;
}

/**
 * Resolves which configured SSH hosts should be connected for remote Codex threads.
 * Every host in `remote-hosts.json` (whose probed hostname isn't this local machine) is
 * included directly over SSH even when ChatGPT's cloud `/environments` list is stale or
 * omits the host; cloud environment metadata is merged in when available.
 */
export function resolveTargetRemoteCodexHosts(
  configured: Array<{ host: string; label?: string }>,
  sshHostnames: Map<string, string | null>,
  envs: CodexRemoteEnvironment[],
  localHostname: string
): Array<{ host: string; label: string; env: CodexRemoteEnvironment }> {
  const targets: Array<{ host: string; label: string; env: CodexRemoteEnvironment }> = [];
  for (const h of configured) {
    const probed = sshHostnames.get(h.host) ?? '';
    if (probed && sameMachineName(probed, localHostname)) continue;
    const matchedEnv = envs.find(
      (e) =>
        !sameMachineName(e.hostName, localHostname) &&
        (sameMachineName(probed, e.hostName) ||
          (h.label ? sameMachineName(h.label, e.hostName) || sameMachineName(h.label, e.name) : false))
    );
    const label = h.label || matchedEnv?.name || probed || h.host;
    const env: CodexRemoteEnvironment = matchedEnv ?? {
      envId: '',
      name: label,
      hostName: probed || h.host,
      online: true,
      busy: false,
    };
    targets.push({ host: h.host, label, env });
  }
  return targets;
}

/** How long a machine whose SSH tunnel dropped waits before Superharness reconnects. */
export const TUNNEL_RETRY_MS = 30_000;

/** Thrown while a dropped tunnel is inside its retry wait; not itself a new failure. */
class TunnelRetryWait extends Error {}

/**
 * When the last real tunnel failure happened, after a refresh that failed with `err`. A refresh
 * that only hit the retry wait keeps the old time: the session list refreshes every 15 s, so
 * restarting the 30 s clock on each one would mean never reconnecting.
 */
export function tunnelFailedAtAfter(prevFailedAt: number, err: unknown, now: number): number {
  return err instanceof TunnelRetryWait && prevFailedAt ? prevFailedAt : now;
}

/** Whether a machine with no tunnel must still wait before reconnecting. */
export function tunnelRetryWaiting(failedAt: number, now: number): boolean {
  return failedAt > 0 && now - failedAt < TUNNEL_RETRY_MS;
}

export class RemoteCodexHosts {
  private hosts = new Map<string, RemoteCodexHost>();
  /** SSH host -> its hostname (retried after 30s if a probe previously failed). */
  private sshNames = new Map<string, string | null>();
  private sshProbeFailedAt = new Map<string, number>();
  private envs: CodexRemoteEnvironment[] = [];
  private envsAt = 0;
  private sessions: UnifiedSession[] = [];
  private refreshing: Promise<void> | null = null;
  private lastRefreshAt = 0;
  private disposed = false;

  constructor(
    private readonly mapItemToBlocks: CodexAppServerItemBlockMapper,
    private readonly onActivity: (threadId: string) => void,
    private readonly maxThreadsPerHost = 60
  ) {}

  /** The Codex client for a remote session's machine (by its SSH host). */
  clientFor(host: string): CodexAppServerClient | undefined {
    return this.hosts.get(host)?.client;
  }

  /** Last known remote sessions; refreshes in the background at most every 15 s. */
  cachedSessions(): UnifiedSession[] {
    if (Date.now() - this.lastRefreshAt > 15_000) void this.refresh();
    return this.sessions;
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    this.lastRefreshAt = Date.now();
    this.refreshing = this.refreshOnce()
      .catch(() => undefined)
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    if (Date.now() - this.envsAt > 60_000) {
      try {
        this.envs = await fetchCodexRemoteEnvironments();
        this.envsAt = Date.now();
      } catch {
        // keep the last list
      }
    }
    const localName = os.hostname();
    const configured = loadRemoteHosts();
    const now = Date.now();
    for (const h of configured) {
      const existingName = this.sshNames.get(h.host);
      const retryDue =
        existingName === undefined ||
        (existingName === null && now - (this.sshProbeFailedAt.get(h.host) ?? 0) > 30_000);
      if (retryDue) {
        try {
          this.sshNames.set(h.host, await sshOut(h.host, 'hostname'));
          this.sshProbeFailedAt.delete(h.host);
        } catch {
          this.sshNames.set(h.host, null);
          this.sshProbeFailedAt.set(h.host, now);
        }
      }
    }
    const targetHosts = resolveTargetRemoteCodexHosts(configured, this.sshNames, this.envs, localName);
    const wanted = new Set<string>();
    for (const target of targetHosts) {
      wanted.add(target.host);
      if (!this.hosts.has(target.host)) {
        const localSock = path.join(
          os.tmpdir(),
          `sh-codex-${crypto.createHash('sha1').update(target.host).digest('hex').slice(0, 10)}.sock`
        );
        this.hosts.set(target.host, {
          host: target.host,
          label: target.label,
          env: target.env,
          localSock,
          tunnel: null,
          client: new CodexAppServerClient(localSock, this.mapItemToBlocks, (threadId) => this.onActivity(threadId)),
          failedAt: 0,
          lastSessions: [],
          lastSeenAt: 0,
          supportsRecencySort: true,
        });
      } else {
        const existing = this.hosts.get(target.host)!;
        existing.env = target.env;
        existing.label = target.label;
      }
    }
    for (const [host, h] of this.hosts) {
      if (!wanted.has(host)) this.closeHost(h);
    }
    const prevKey = this.sessions.map((s) => `${s.id}:${s.updatedAt}:${s.status}`).join(',');
    const all: UnifiedSession[] = [];
    for (const h of this.hosts.values()) {
      try {
        await this.ensureTunnel(h);
        await h.client.ensureConnected();
        let threads: Array<Record<string, unknown>>;
        if (h.supportsRecencySort) {
          try {
            threads = await h.client.listThreads({
              limit: this.maxThreadsPerHost,
              sortKey: 'recency_at',
              archived: false,
              sourceKinds: CODEX_ALL_USER_SOURCE_KINDS,
            });
          } catch (sortErr) {
            const msg = sortErr instanceof Error ? sortErr.message : String(sortErr);
            if (/recency_at|sortKey|invalid params|unknown variant/i.test(msg)) {
              h.supportsRecencySort = false;
              threads = await h.client.listThreads({
                limit: this.maxThreadsPerHost,
                sortKey: 'updated_at',
                archived: false,
                sourceKinds: CODEX_ALL_USER_SOURCE_KINDS,
              });
            } else {
              throw sortErr;
            }
          }
        } else {
          threads = await h.client.listThreads({
            limit: this.maxThreadsPerHost,
            sortKey: 'updated_at',
            archived: false,
            sourceKinds: CODEX_ALL_USER_SOURCE_KINDS,
          });
        }
        const hostSessions = threads.map((t) => this.toSession(h, t));
        h.lastSessions = hostSessions;
        h.lastSeenAt = Date.now();
        h.failedAt = 0;
        for (const s of hostSessions) all.push(s);
      } catch (err) {
        h.failedAt = tunnelFailedAtAfter(h.failedAt, err, Date.now());
        h.client.close();
        // Keep last-known threads visible (marked offline) instead of wiping them on a transient hiccup.
        for (const s of h.lastSessions) {
          all.push({
            ...s,
            status: 'idle',
            isLive: false,
            hostOffline: true,
            hostLastSeenAt: h.lastSeenAt || undefined,
          });
        }
      }
    }
    this.sessions = all;
    const nextKey = all.map((s) => `${s.id}:${s.updatedAt}:${s.status}`).join(',');
    if (nextKey !== prevKey && all.length > 0) {
      this.onActivity(all[0].nativeId);
    }
  }

  private async ensureTunnel(h: RemoteCodexHost): Promise<void> {
    if (h.tunnel && h.tunnel.exitCode === null && fs.existsSync(h.localSock)) return;
    if (!h.tunnel && tunnelRetryWaiting(h.failedAt, Date.now())) {
      throw new TunnelRetryWait(`${h.label}: waiting before reconnecting`);
    }
    const home = await sshOut(h.host, 'printf %s "$HOME"');
    const remoteSock = `${home}/.codex/app-server-control/app-server-control.sock`;
    try {
      fs.unlinkSync(h.localSock);
    } catch {
      // not there
    }
    const child = spawn(
      'ssh',
      [
        ...SSH_BASE,
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'StreamLocalBindUnlink=yes',
        '-o', 'ServerAliveInterval=15',
        '-N',
        '-L', `${h.localSock}:${remoteSock}`,
        h.host,
      ],
      { stdio: 'ignore' }
    );
    h.tunnel = child;
    child.on('exit', () => {
      if (h.tunnel === child) {
        h.tunnel = null;
        h.failedAt = Date.now();
        h.client.close();
      }
    });
    for (let i = 0; i < 50 && !fs.existsSync(h.localSock); i++) {
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!fs.existsSync(h.localSock)) throw new Error(`${h.label}: SSH forwarding did not come up`);
  }

  private toSession(h: RemoteCodexHost, t: Record<string, unknown>): UnifiedSession {
    const id = String(t.id);
    const cwd = typeof t.cwd === 'string' ? t.cwd : '';
    const title =
      (typeof t.name === 'string' && t.name.trim()) ||
      (typeof t.preview === 'string' && t.preview.trim().slice(0, 90)) ||
      'Codex Session';
    const status = (t.status as { type?: string } | undefined)?.type;
    const isActive = status === 'active';
    const updatedAt = resolveRemoteCodexUpdatedAt(t, isActive);
    const createdAt = (typeof t.createdAt === 'number' ? t.createdAt : 0) * 1000 || updatedAt;
    const forkedFromId = typeof t.forkedFromId === 'string' ? t.forkedFromId : undefined;
    return {
      id: `codex:${id}`,
      nativeId: id,
      harness: 'codex',
      harnessGroup: 'codex',
      title,
      preview: typeof t.preview === 'string' ? t.preview.slice(0, 140) : title,
      cwd,
      projectName: cwd ? path.basename(cwd) : h.label,
      nativeSection: h.label,
      nativeSectionOrder: 800,
      model: typeof t.model === 'string' ? t.model : undefined,
      reasoningEffort: typeof t.reasoningEffort === 'string' ? t.reasoningEffort : undefined,
      status: status === 'active' ? 'running' : 'idle',
      isLive: status === 'active',
      isRemote: false,
      transcriptPath: typeof t.path === 'string' ? t.path : undefined,
      createdAt,
      updatedAt,
      pinned: false,
      folderId: null,
      tags: ['remote-host'],
      hidden: false,
      dispatchMode: 'codex-resume',
      hostAddress: h.host,
      hostLabel: h.label,
      forkedFrom: forkedFromId ? { sessionId: `codex:${forkedFromId}`, title: '', at: createdAt } : undefined,
    } as UnifiedSession;
  }

  /** Copies local attachment files to the machine so its Codex can read them. */
  async uploadAttachments(host: string, attachments: ImageAttachment[]): Promise<ImageAttachment[]> {
    const dir = '/tmp/superharness-attachments';
    await sshOut(host, `mkdir -p ${dir}`);
    const out: ImageAttachment[] = [];
    for (const a of attachments) {
      if (!a.path || !fs.existsSync(a.path)) {
        out.push(a);
        continue;
      }
      const remotePath = `${dir}/${path.basename(a.path)}`;
      await new Promise<void>((resolve, reject) =>
        execFile('scp', [...SSH_BASE, '-q', a.path, `${host}:${remotePath}`], { timeout: 60_000 }, (err) =>
          err ? reject(err) : resolve()
        )
      );
      out.push({ ...a, path: remotePath });
    }
    return out;
  }

  private closeHost(h: RemoteCodexHost): void {
    h.client.close();
    try {
      h.tunnel?.kill('SIGTERM');
    } catch {
      // gone
    }
    h.tunnel = null;
    try {
      fs.unlinkSync(h.localSock);
    } catch {
      // not there
    }
    this.hosts.delete(h.host);
  }

  shutdown(): void {
    this.disposed = true;
    for (const h of [...this.hosts.values()]) this.closeHost(h);
  }
}

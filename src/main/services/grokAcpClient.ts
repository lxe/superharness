import fs from 'node:fs';
import os from 'node:os';
import type { ImageAttachment, QueuedMessageItem, StreamEvent, UnifiedBlock } from '../../shared/types';
import { toolCallFocus } from '../adapters/toolFocus';
import { AcpConnection, asRecord, buildAcpPromptBlocks } from './acpConnection';

/**
 * Superharness's own Grok Build host: one long-lived `grok agent stdio` process speaking the
 * Agent Client Protocol (ACP, JSON-RPC 2.0 over stdio), shared by every Grok session
 * Superharness drives. Grok writes the same `~/.grok/sessions/<cwd>/<id>/updates.jsonl` its
 * TUI writes, so the adapter's transcript parser is the source of truth; stream events here
 * only drive the live overlay.
 *
 * Protocol facts (checked against grok 1.0.96):
 *  - `session/new` creates a session, `session/resume` reopens one without replaying its
 *    history (`session/load` replays everything as notifications; used only as a fallback).
 *  - `session/prompt` resolves when the turn ends. Sent while a turn runs, it joins Grok's
 *    own prompt queue (`x.ai/queue/changed`) and runs after the turn: that is "queue".
 *  - `_x.ai/interject` adds a message to the running turn at its next model call: "steer".
 *  - `session/set_model` and `session/set_config_option` (`reasoning_effort`) change the
 *    model and effort of a loaded session; `session/cancel` stops the turn.
 *  - Extension notifications arrive with a leading underscore (`_x.ai/...`).
 * The host closes after five idle minutes and respawns on the next message. The process,
 * JSON-RPC, timeouts and permission answers are the shared AcpConnection's.
 */

const HOST_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export interface GrokTurnHooks {
  shSessionId: string;
  runId: string;
  onEvent: (ev: StreamEvent) => void;
  /** Grok persisted something (a message, a finished tool call, the end of a turn). */
  onPersisted: () => void;
  onSettled: () => void;
}

export interface GrokTurnError {
  code?: number;
  message?: string;
  data?: string;
  model?: string;
}

/** Session `_meta` for a permission mode (`yoloMode` = always-approve, `autoMode` = auto-review). */
export type GrokPermissionMode = 'ask' | 'auto' | 'always-approve';

export function grokPermissionMeta(mode: GrokPermissionMode | undefined): Record<string, unknown> | undefined {
  if (mode === 'always-approve') return { yoloMode: true, autoMode: false };
  if (mode === 'auto') return { yoloMode: false, autoMode: true };
  if (mode === 'ask') return { yoloMode: false, autoMode: false };
  return undefined;
}

export interface GrokRetryState {
  reason: string;
  attempt: number;
  maxRetries: number;
}

interface GrokSessionState {
  nativeId: string;
  cwd: string;
  /** `session/prompt` requests still open (the running one plus Grok-queued ones). */
  inflight: number;
  hooks: GrokTurnHooks | null;
  model?: string;
  effort?: string;
  permission?: GrokPermissionMode;
  retry?: GrokRetryState;
  focus?: string;
  queued: QueuedMessageItem[];
  /** Grok already reported this turn's error (turn_completed), so the failed request adds nothing. */
  errorReported?: boolean;
  /** updates.jsonl size/mtime after our last turn ended, to spot writes by other processes. */
  fileStamp?: string;
  updatesPath?: string;
}

export function fileStamp(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

/** ACP prompt content: shared with the generic ACP harness. */
export { buildAcpPromptBlocks as buildGrokPromptBlocks };

/** The answer Superharness gives a Grok permission prompt: auto-approve in YOLO mode. */
export function pickGrokPermissionOption(params: Record<string, unknown>): string | undefined {
  const options = (Array.isArray(params.options) ? params.options : []).map(asRecord);
  const pick =
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow')) ??
    options[0];
  return typeof pick?.optionId === 'string' ? pick.optionId : undefined;
}

/** Live overlay block for a tool call Grok just announced (`tool_call` update). */
export function grokLiveToolBlock(update: Record<string, unknown>): UnifiedBlock {
  const meta = asRecord(asRecord(update._meta)['x.ai/tool']);
  const name = typeof meta.name === 'string' ? meta.name : typeof update.title === 'string' ? update.title : 'tool';
  const kind = typeof update.kind === 'string' ? update.kind : typeof meta.kind === 'string' ? meta.kind : '';
  const input = asRecord(update.rawInput);
  if (kind === 'execute' && typeof input.command === 'string') {
    return { type: 'command', command: input.command, status: 'running' };
  }
  return { type: 'tool_call', name, args: JSON.stringify(input, null, 2).slice(0, 4000), status: 'running' };
}

export class GrokAcpHost {
  private conn: AcpConnection | null = null;
  private ready: Promise<void> | null = null;
  private sessions = new Map<string, GrokSessionState>();
  private idleTimer: NodeJS.Timeout | null = null;
  private bin = 'grok';

  constructor(private readonly spawnArgs: string[] = ['--no-auto-update', 'agent', '--always-approve', 'stdio']) {}

  /** Pid of the host process, so discovery never mistakes it for a terminal. */
  pid(): number | undefined {
    return this.conn?.pid;
  }

  has(nativeId: string): boolean {
    return this.sessions.has(nativeId);
  }

  isBusy(nativeId: string): boolean {
    return (this.sessions.get(nativeId)?.inflight ?? 0) > 0;
  }

  retryState(nativeId: string): GrokRetryState | undefined {
    const s = this.sessions.get(nativeId);
    return s && s.inflight > 0 ? s.retry : undefined;
  }

  focus(nativeId: string): string | undefined {
    const s = this.sessions.get(nativeId);
    return s && s.inflight > 0 ? s.focus : undefined;
  }

  queuedMessages(nativeId: string): QueuedMessageItem[] {
    return this.sessions.get(nativeId)?.queued ?? [];
  }

  /** True when updates.jsonl is exactly as our last turn left it. */
  isFileOurs(nativeId: string): boolean {
    const s = this.sessions.get(nativeId);
    if (!s?.updatesPath) return true;
    return !s.fileStamp || s.fileStamp === fileStamp(s.updatesPath);
  }

  activeTurnCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.inflight > 0) n++;
    return n;
  }

  private async ensureHost(bin: string): Promise<void> {
    // `ready` is set before the first await, so two callers racing here share one process.
    if (this.ready) return this.ready;
    this.bin = bin;
    this.ready = (async () => {
      const conn = await AcpConnection.open({
        command: bin,
        args: this.spawnArgs,
        cwd: os.homedir(),
        label: 'Grok',
        pickPermissionOption: pickGrokPermissionOption,
        onNotification: (method, params) => this.handleNotification(method, params),
        onExit: (c, reason) => this.onExit(c, reason),
      });
      this.conn = conn;
      const init = conn.init;
      const meta = asRecord(init._meta);
      const methods = (Array.isArray(init.authMethods) ? init.authMethods : []).map(asRecord);
      const methodId =
        typeof meta.defaultAuthMethodId === 'string'
          ? meta.defaultAuthMethodId
          : typeof methods[0]?.id === 'string'
            ? (methods[0].id as string)
            : null;
      if (methodId) {
        try {
          await this.request('authenticate', { methodId, _meta: { headless: true } });
        } catch (err) {
          throw new Error(
            `Grok Build is not signed in (${err instanceof Error ? err.message : String(err)}). Run \`grok login\` once in a terminal.`
          );
        }
      }
    })();
    try {
      await this.ready;
    } catch (err) {
      this.ready = null;
      this.shutdown();
      throw err;
    }
  }

  private onExit(conn: AcpConnection, reason: string): void {
    if (this.conn !== conn) return;
    this.conn = null;
    this.ready = null;
    for (const s of this.sessions.values()) {
      const hooks = s.hooks;
      if (hooks && s.inflight > 0) {
        hooks.onEvent({ sessionId: hooks.shSessionId, runId: hooks.runId, kind: 'error', error: `Grok stopped: ${reason}` });
        hooks.onEvent({ sessionId: hooks.shSessionId, runId: hooks.runId, kind: 'done' });
        hooks.onSettled();
      }
    }
    this.sessions.clear();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs?: number | null): Promise<Record<string, unknown>> {
    if (!this.conn) return Promise.reject(new Error('Grok host is not running'));
    return this.conn.request(method, params, timeoutMs);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s) return;
    const hooks = s.hooks;
    const emit = (ev: Omit<StreamEvent, 'sessionId' | 'runId'>) => {
      if (hooks && s.inflight > 0) hooks.onEvent({ sessionId: hooks.shSessionId, runId: hooks.runId, ...ev });
    };
    if (method === 'x.ai/queue/changed') {
      const entries = (Array.isArray(params.entries) ? params.entries : []).map(asRecord);
      s.queued = entries
        .filter((e) => typeof e.text === 'string')
        .map((e, i) => ({ id: String(e.id ?? i), text: String(e.text), createdAt: Date.now(), source: 'native' as const }));
      hooks?.onPersisted();
      return;
    }
    const update = asRecord(params.update);
    const tag = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (method === 'session/update') {
      if (tag === 'agent_message_chunk') {
        const content = asRecord(update.content);
        if (typeof content.text === 'string' && content.text) emit({ kind: 'delta', text: content.text });
      } else if (tag === 'tool_call') {
        emit({ kind: 'block', block: grokLiveToolBlock(update) });
        const meta = asRecord(asRecord(update._meta)['x.ai/tool']);
        s.focus = toolCallFocus(typeof meta.name === 'string' ? meta.name : String(update.title ?? 'tool'), update.rawInput);
      } else if (tag === 'tool_call_update') {
        if (update.status === 'completed' || update.status === 'failed') {
          s.focus = undefined;
          hooks?.onPersisted();
        }
      } else if (tag === 'user_message_chunk') {
        hooks?.onPersisted();
      }
      return;
    }
    if (method === 'x.ai/session_notification' || method === 'x.ai/session/update') {
      if (tag === 'retry_state') {
        if (update.type === 'retrying') {
          s.retry = {
            reason: typeof update.reason === 'string' ? update.reason : 'The model call failed.',
            attempt: typeof update.attempt === 'number' ? update.attempt : 1,
            maxRetries: typeof update.max_retries === 'number' ? update.max_retries : 0,
          };
        } else s.retry = undefined;
        hooks?.onPersisted();
      } else if (tag === 'turn_completed') {
        s.retry = undefined;
        s.focus = undefined;
        const err = asRecord(update.error);
        if (Object.keys(err).length > 0) {
          s.errorReported = true;
          emit({
            kind: 'error',
            error: describeGrokTurnError({
              code: typeof err.code === 'number' ? err.code : undefined,
              message: typeof err.message === 'string' ? err.message : undefined,
              data: typeof err.data === 'string' ? err.data : undefined,
              model: s.model,
            }),
          });
        }
        hooks?.onPersisted();
      } else if (tag === 'response_completed' || tag === 'model_changed') {
        if (tag === 'model_changed') {
          if (typeof update.model_id === 'string') s.model = update.model_id;
          if (typeof update.reasoning_effort === 'string') s.effort = update.reasoning_effort;
        }
        hooks?.onPersisted();
      }
    }
  }

  private scheduleIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.activeTurnCount() === 0) this.shutdown();
    }, HOST_IDLE_TIMEOUT_MS);
  }

  /**
   * Opens a session in the host: an existing one with `session/resume` (falling back to
   * `session/load`), or a new one with `session/new`. Returns the native session id.
   */
  async ensureSession(
    bin: string,
    opts: { nativeId?: string; cwd: string; updatesPath?: string; model?: string; effort?: string; permission?: GrokPermissionMode }
  ): Promise<string> {
    await this.ensureHost(bin);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const cwd = fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
    if (opts.nativeId && this.sessions.has(opts.nativeId)) return opts.nativeId;
    let nativeId = opts.nativeId;
    let result: Record<string, unknown>;
    const meta = grokPermissionMeta(opts.permission);
    const base = { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) };
    if (nativeId) {
      try {
        result = await this.request('session/resume', { sessionId: nativeId, ...base });
      } catch {
        result = await this.request('session/load', { sessionId: nativeId, ...base }, 120_000);
      }
    } else {
      result = await this.request('session/new', base);
      nativeId = typeof result.sessionId === 'string' ? result.sessionId : undefined;
      if (!nativeId) throw new Error('Grok did not return a session id');
    }
    const models = asRecord(result.models);
    const options = (Array.isArray(result.configOptions) ? result.configOptions : []).map(asRecord);
    const effortOpt = options.find((o) => o.id === 'reasoning_effort');
    const state: GrokSessionState = {
      nativeId,
      cwd,
      inflight: 0,
      hooks: null,
      model: typeof models.currentModelId === 'string' ? models.currentModelId : undefined,
      effort: typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined,
      permission: opts.permission,
      queued: [],
      updatesPath: opts.updatesPath,
      fileStamp: fileStamp(opts.updatesPath),
    };
    this.sessions.set(nativeId, state);
    if (opts.model?.trim() && opts.model.trim() !== state.model) await this.setModel(nativeId, opts.model.trim());
    if (opts.effort?.trim() && opts.effort.trim() !== state.effort) await this.setEffort(nativeId, opts.effort.trim());
    return nativeId;
  }

  /** Where Grok writes this session's updates (known once the first prompt lands). */
  setUpdatesPath(nativeId: string, updatesPath: string): void {
    const s = this.sessions.get(nativeId);
    if (s) s.updatesPath = updatesPath;
  }

  currentModel(nativeId: string): { model?: string; effort?: string; permission?: GrokPermissionMode } {
    const s = this.sessions.get(nativeId);
    return { model: s?.model, effort: s?.effort, permission: s?.permission };
  }

  /** Switches the permission mode of an open session: Grok applies `_meta` on a repeated resume. */
  async setPermission(nativeId: string, mode: GrokPermissionMode): Promise<void> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error('Grok session is not open in Superharness');
    await this.request('session/resume', { sessionId: nativeId, cwd: s.cwd, mcpServers: [], _meta: grokPermissionMeta(mode) });
    s.permission = mode;
  }

  async setModel(nativeId: string, modelId: string): Promise<void> {
    await this.request('session/set_model', { sessionId: nativeId, modelId });
    const s = this.sessions.get(nativeId);
    if (s) s.model = modelId;
  }

  /** Returns the effort Grok actually set (it lists the levels each model supports). */
  async setEffort(nativeId: string, level: string): Promise<string | undefined> {
    const res = await this.request('session/set_config_option', { sessionId: nativeId, configId: 'reasoning_effort', value: level });
    const opt = (Array.isArray(res.configOptions) ? res.configOptions : []).map(asRecord).find((o) => o.id === 'reasoning_effort');
    const s = this.sessions.get(nativeId);
    const value = typeof opt?.currentValue === 'string' ? opt.currentValue : level;
    if (s) s.effort = value;
    return value;
  }

  /**
   * Sends a message. While a turn runs it steers (`_x.ai/interject`) or, with `queue`, joins
   * Grok's prompt queue; otherwise it starts a turn. Returns what happened.
   */
  async prompt(
    nativeId: string,
    text: string,
    attachments: ImageAttachment[] | undefined,
    hooks: GrokTurnHooks,
    opts?: { queue?: boolean }
  ): Promise<'started' | 'steered' | 'queued'> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error('Grok session is not open in Superharness');
    const blocks = buildAcpPromptBlocks(text, attachments);
    if (s.inflight > 0 && !opts?.queue) {
      await this.request('_x.ai/interject', { sessionId: nativeId, text, content: blocks });
      return 'steered';
    }
    const queued = s.inflight > 0;
    if (!queued) {
      s.hooks = hooks;
      hooks.onEvent({ sessionId: hooks.shSessionId, runId: hooks.runId, kind: 'start' });
    }
    s.inflight++;
    const turn = this.request('session/prompt', { sessionId: nativeId, prompt: blocks }, null);
    void turn
      .catch((err) => {
        const h = s.hooks;
        if (s.errorReported) return;
        if (h) h.onEvent({ sessionId: h.shSessionId, runId: h.runId, kind: 'error', error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        s.errorReported = false;
        s.inflight = Math.max(0, s.inflight - 1);
        if (s.inflight > 0) return;
        s.retry = undefined;
        s.focus = undefined;
        s.fileStamp = fileStamp(s.updatesPath);
        const h = s.hooks;
        s.hooks = null;
        if (h) {
          h.onEvent({ sessionId: h.shSessionId, runId: h.runId, kind: 'done' });
          h.onSettled();
        }
        this.scheduleIdleClose();
      });
    return queued ? 'queued' : 'started';
  }

  /**
   * Grok's own fork (`_x.ai/session/fork`): copies the session's history into a new session
   * on disk (the source is only read). Returns the new session id.
   */
  async fork(bin: string, opts: { sourceSessionId: string; cwd: string }): Promise<string> {
    await this.ensureHost(bin);
    const res = await this.request('_x.ai/session/fork', {
      sourceSessionId: opts.sourceSessionId,
      sourceCwd: opts.cwd,
      newCwd: opts.cwd,
    });
    const id = typeof res.newSessionId === 'string' ? res.newSessionId : '';
    if (!id) throw new Error('Grok did not return the forked session id');
    if (this.sessions.size === 0) this.scheduleIdleClose();
    return id;
  }

  cancel(nativeId: string): boolean {
    const s = this.sessions.get(nativeId);
    if (!s || s.inflight === 0 || !this.conn) return false;
    this.conn.notify('session/cancel', { sessionId: nativeId });
    return true;
  }

  /** Drops a session from the host (another process took it over, or its file moved on). */
  closeSession(nativeId: string): void {
    const s = this.sessions.get(nativeId);
    if (!s || s.inflight > 0) return;
    this.sessions.delete(nativeId);
    if (this.conn) void this.request('session/close', { sessionId: nativeId }).catch(() => undefined);
    if (this.sessions.size === 0) this.scheduleIdleClose();
  }

  /** Closes the host when nothing runs in it; returns how many open sessions it held. */
  closeIdle(): number {
    if (!this.conn || this.activeTurnCount() > 0) return 0;
    const n = this.sessions.size;
    this.shutdown();
    return Math.max(n, 1);
  }

  shutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    // Closing runs onExit right away, which settles open turns and forgets the sessions.
    this.conn?.close();
  }
}

/** Short, human summary of a Grok turn error (`turn_completed.error`). */
export function summarizeGrokError(err: GrokTurnError): string {
  const data = (err.data ?? '').trim();
  const label = (err.message ?? '').trim();
  const m = data.match(/API error \(status (\d{3})[^)]*\):\s*([\s\S]*)$/);
  if (m) {
    const reason = m[2].split('\n')[0].replace(/^[a-z_]+:\s*/, '').trim();
    const head = label || 'API error';
    return `${head} (HTTP ${m[1]})${reason ? `: ${reason}` : ''}`;
  }
  const first = (data || label || 'The model call failed.').split('\n')[0];
  return first.length > 300 ? `${first.slice(0, 300)}…` : first;
}

/** "grok-build: Rate limited (HTTP 429): rate limit exceeded for this team" */
export function describeGrokTurnError(err: GrokTurnError): string {
  return `${err.model || 'Grok'}: ${summarizeGrokError(err)}`;
}

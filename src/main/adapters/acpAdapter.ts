import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AcpAgentDefinition,
  AcpAgentTestResult,
  HarnessDetection,
  ImageAttachment,
  QueuedMessageItem,
  StartSessionRequest,
  StreamEvent,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { AcpConnection, asRecord, buildAcpPromptBlocks } from '../services/acpConnection';
import { cleanTextPreview, projectNameFromCwd } from '../utils/system';
import {
  computeFileFingerprint,
  formatPromptWithImagePaths,
  moveFileAttachmentsIntoPrompt,
  type DispatchContext,
  type HarnessDriver,
} from './types';

/**
 * Generic driver for any Agent Client Protocol agent the user lists in
 * `~/.config/super-harness/acp-agents.json`:
 *
 *   { "agents": [{ "id": "gemini", "name": "Gemini CLI", "command": "gemini", "args": ["--experimental-acp"] }] }
 *
 * ACP agents keep no history in a shared format, so Superharness hosts these sessions itself and
 * logs each one to `~/.config/super-harness/acp-sessions/<id>.jsonl`, which is the transcript.
 * Each session runs in its own agent process (AcpConnection, shared with the Grok host), which
 * closes after five idle minutes and is reopened with `session/resume` or `session/load`.
 */
export type AcpAgentConfig = AcpAgentDefinition;


/** A session/update notification from an agent (`params.update`). */
export interface AcpUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

/**
 * The models an agent offers for a session. Agents report them in `session/new` (and when a
 * session is reopened) either as a `configOptions` select with category `model` (current ACP),
 * or as the older `models: { availableModels, currentModelId }` set with `session/set_model`.
 */
export interface AcpModels {
  models: Array<{ id: string; label: string }>;
  current?: string;
  /** The config option ID to set, when the agent uses `configOptions`. */
  configId?: string;
}

export function parseAcpModels(res: Record<string, unknown>): AcpModels | null {
  const opts = Array.isArray(res.configOptions) ? (res.configOptions as Array<Record<string, unknown>>) : [];
  // An agent may tag several selectors as `model` (fx also has `provider`), so `model` by ID wins.
  const opt = opts.find((o) => o.id === 'model') ?? opts.find((o) => o.category === 'model');
  if (opt && Array.isArray(opt.options)) {
    const models: AcpModels['models'] = [];
    // Options may be flat or grouped ({ group, name, options: [...] }).
    const walk = (list: unknown[]) => {
      for (const o of list as Array<Record<string, unknown>>) {
        if (Array.isArray(o.options)) walk(o.options);
        else if (typeof o.value === 'string') models.push({ id: o.value, label: typeof o.name === 'string' ? o.name : o.value });
      }
    };
    walk(opt.options);
    if (models.length) {
      return { models, current: typeof opt.currentValue === 'string' ? opt.currentValue : undefined, configId: String(opt.id) };
    }
  }
  const legacy = res.models as { availableModels?: Array<Record<string, unknown>>; currentModelId?: unknown } | undefined;
  if (legacy && Array.isArray(legacy.availableModels) && legacy.availableModels.length) {
    return {
      models: legacy.availableModels
        .filter((m) => typeof m.modelId === 'string')
        .map((m) => ({ id: String(m.modelId), label: typeof m.name === 'string' ? m.name : String(m.modelId) })),
      current: typeof legacy.currentModelId === 'string' ? legacy.currentModelId : undefined,
    };
  }
  return null;
}

/** Tags a session whose agent can fork it (read by canForkSession in shared/forking.ts). */
export const ACP_FORK_TAG = 'acp-fork';

/** An agent process closes after this long with no turn running or queued. */
export const ACP_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** `session/load` replays the whole history, so it gets longer than other requests. */
const LOAD_TIMEOUT_MS = 120_000;
/** After Stop, a turn the agent has not ended by then is ended by closing the agent. */
const ABORT_GRACE_MS = 10_000;

const labelOf = (agent: AcpAgentConfig) => agent.name ?? agent.id;

/** Starts an agent process and runs the ACP handshake. */
function openAgent(
  agent: AcpAgentConfig,
  cwd: string,
  hooks: Pick<Parameters<typeof AcpConnection.open>[0], 'onNotification' | 'onExit'> = {},
  timeoutMs?: number
): Promise<AcpConnection> {
  return AcpConnection.open({ command: agent.command, args: agent.args, env: agent.env, cwd, label: labelOf(agent), ...hooks }, timeoutMs);
}

const sessionCaps = (conn: AcpConnection) => {
  const caps = conn.agentCapabilities;
  return { ...asRecord(caps.session), ...asRecord(caps.sessionCapabilities) };
};
/** `session/fork` (unstable ACP), advertised as `sessionCapabilities.fork` (`session.fork` in the RFD). */
const canFork = (conn: AcpConnection) => Boolean(sessionCaps(conn).fork);
/** `session/resume` reopens a session without replaying its history. */
const canResume = (conn: AcpConnection) => Boolean(sessionCaps(conn).resume);
const canLoad = (conn: AcpConnection) => conn.agentCapabilities.loadSession === true;
const canSendImages = (conn: AcpConnection) => asRecord(conn.agentCapabilities.promptCapabilities).image === true;

const CONFIG_DIR = path.join(os.homedir(), '.config', 'super-harness');
export const ACP_AGENTS_PATH = path.join(CONFIG_DIR, 'acp-agents.json');
export const ACP_SESSIONS_DIR = path.join(CONFIG_DIR, 'acp-sessions');
/** The models each agent last reported, keyed by agent ID (see `acpModelsFor`). */
export const ACP_MODELS_PATH = path.join(CONFIG_DIR, 'acp-models.json');

type ModelCache = Record<string, AcpModels & { command: string; updatedAt: number }>;
const commandKey = (a: AcpAgentConfig) => JSON.stringify([a.command, ...(a.args ?? [])]);

function readModelCache(file: string): ModelCache {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ModelCache;
  } catch {
    return {};
  }
}

/** Remembers what an agent reported, so the new-session picker can list its models. */
export function rememberAcpModels(agent: AcpAgentConfig, models: AcpModels | null, file = ACP_MODELS_PATH): void {
  if (!models) return;
  const cache = readModelCache(file);
  cache[agent.id] = { ...models, command: commandKey(agent), updatedAt: Date.now() };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`);
  } catch {
    // the picker just falls back to the agent's default model
  }
}

/**
 * The agent's models. ACP has no "list models" call: agents report them when a session is
 * created. So this uses what the last session (or Test) reported, and only when nothing is known
 * for this command does it start the agent and open a throwaway session to ask.
 */
export async function acpModelsFor(agent: AcpAgentConfig, file = ACP_MODELS_PATH, timeoutMs = 20_000): Promise<AcpModels | null> {
  const cached = readModelCache(file)[agent.id];
  if (cached && cached.command === commandKey(agent)) return cached;
  let conn: AcpConnection | null = null;
  try {
    conn = await openAgent(agent, os.homedir(), {}, timeoutMs);
    const models = parseAcpModels(await conn.request('session/new', { cwd: os.homedir(), mcpServers: [] }, timeoutMs));
    rememberAcpModels(agent, models, file);
    return models;
  } catch {
    return null;
  } finally {
    conn?.close();
  }
}

export function loadAcpAgents(configPath = ACP_AGENTS_PATH): AcpAgentConfig[] {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { agents?: unknown };
    if (!Array.isArray(raw.agents)) return [];
    return raw.agents.filter(
      (a): a is AcpAgentConfig =>
        Boolean(a) &&
        typeof (a as AcpAgentConfig).id === 'string' &&
        typeof (a as AcpAgentConfig).command === 'string' &&
        Boolean((a as AcpAgentConfig).id && (a as AcpAgentConfig).command) &&
        ((a as AcpAgentConfig).args === undefined || Array.isArray((a as AcpAgentConfig).args))
    );
  } catch {
    return [];
  }
}

/** Checks and writes the agent list, keeping any other keys in the file. */
export function saveAcpAgents(agents: AcpAgentConfig[], configPath = ACP_AGENTS_PATH): { ok: boolean; error?: string } {
  const seen = new Set<string>();
  const clean: AcpAgentConfig[] = [];
  for (const a of agents) {
    const id = String(a.id ?? '').trim();
    const command = String(a.command ?? '').trim();
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return { ok: false, error: `"${id || '(empty)'}" is not a valid ID: use letters, digits, dot, dash or underscore.` };
    if (!command) return { ok: false, error: `${id} needs a command.` };
    if (seen.has(id)) return { ok: false, error: `Two agents use the ID ${id}.` };
    seen.add(id);
    const args = (a.args ?? []).map(String).filter((x) => x.length > 0);
    const env = a.env && Object.keys(a.env).length ? a.env : undefined;
    clean.push({ id, ...(a.name?.trim() ? { name: a.name.trim() } : {}), command, ...(args.length ? { args } : {}), ...(env ? { env } : {}) });
  }
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  } catch {
    // new file
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify({ ...raw, agents: clean }, null, 2)}\n`);
  return { ok: true };
}

/** Where a command resolves on PATH (or the path itself, when it is one), or null. */
export function resolveAcpCommand(command: string, envPath = process.env.PATH ?? ''): string | null {
  const isExec = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes('/')) return isExec(command) ? command : null;
  for (const dir of envPath.split(path.delimiter)) {
    if (dir && isExec(path.join(dir, command))) return path.join(dir, command);
  }
  return null;
}

/** Starts the agent, runs the ACP `initialize` handshake, and stops it. */
export async function testAcpAgent(agent: AcpAgentConfig, timeoutMs = 20_000, modelsFile = ACP_MODELS_PATH): Promise<AcpAgentTestResult> {
  const started = Date.now();
  let conn: AcpConnection | null = null;
  try {
    conn = await openAgent(agent, os.homedir(), {}, timeoutMs);
    // A session reports the agent's models; refresh the picker's list while we're here.
    let models: AcpModels | null = null;
    try {
      models = parseAcpModels(await conn.request('session/new', { cwd: os.homedir(), mcpServers: [] }, timeoutMs));
      rememberAcpModels(agent, models, modelsFile);
    } catch {
      // handshake worked; the agent just would not open a session (e.g. not logged in)
    }
    const info = asRecord(conn.init.agentInfo);
    return {
      ok: true,
      modelCount: models?.models.length ?? 0,
      agentName: typeof info.name === 'string' ? info.name : undefined,
      agentVersion: typeof info.version === 'string' ? info.version : undefined,
      canLoadSession: canLoad(conn) || canResume(conn),
      ms: Date.now() - started,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - started };
  } finally {
    conn?.close();
  }
}

/** One line of a session log. */
type LogRecord =
  | {
      type: 'meta';
      agentId: string;
      agentName: string;
      acpSessionId: string;
      cwd: string;
      title: string;
      createdAt: number;
      model?: string;
      /** The agent advertised `session/fork` when this session started. */
      fork?: boolean;
    }
  | { type: 'user'; ts: number; text: string }
  | { type: 'turn'; ts: number; blocks: UnifiedBlock[]; stopReason?: string; error?: string };

function readLog(file: string): LogRecord[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as LogRecord];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function appendLog(file: string, rec: LogRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
}

/** Collects one turn's streamed updates into transcript blocks. */
class TurnBuilder {
  readonly blocks: UnifiedBlock[] = [];
  private tools = new Map<string, Extract<UnifiedBlock, { type: 'tool_call' }>>();

  /** Returns what to stream to the open pane, if anything. */
  add(u: AcpUpdate): { delta?: string; block?: UnifiedBlock } {
    const content = u.content as { type?: string; text?: string } | undefined;
    const last = this.blocks[this.blocks.length - 1];
    if (u.sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && content.text) {
      if (last?.type === 'text') last.text += content.text;
      else this.blocks.push({ type: 'text', text: content.text });
      return { delta: content.text };
    }
    if (u.sessionUpdate === 'agent_thought_chunk' && content?.type === 'text' && content.text) {
      if (last?.type === 'thinking') last.text += content.text;
      else this.blocks.push({ type: 'thinking', text: content.text });
      return {};
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      const id = String(u.toolCallId ?? '');
      let block = this.tools.get(id);
      if (!block) {
        block = { type: 'tool_call', name: String(u.title ?? u.kind ?? 'tool'), status: 'pending' };
        this.tools.set(id, block);
        this.blocks.push(block);
      }
      if (typeof u.title === 'string' && u.title) block.name = u.title;
      if (typeof u.status === 'string') block.status = u.status;
      return u.sessionUpdate === 'tool_call' ? { block: { ...block } } : {};
    }
    return {};
  }
}

interface QueuedTurn {
  item: QueuedMessageItem;
  prompt: string;
  attachments?: ImageAttachment[];
}

interface LiveSession {
  conn: AcpConnection;
  acpSessionId: string;
  running: { runId: string } | null;
  /** Messages sent while a turn runs: ACP has no steering, so they run after it, in order. */
  queue: QueuedTurn[];
  /** Receives the running turn's `session/update`s. */
  onUpdate: ((u: AcpUpdate) => void) | null;
  idleTimer: NodeJS.Timeout | null;
}

export function createAcpDriver(
  opts: { agents?: () => AcpAgentConfig[]; sessionsDir?: string; modelsFile?: string; idleTimeoutMs?: number } = {}
): HarnessDriver {
  const agents = opts.agents ?? (() => loadAcpAgents());
  const sessionsDir = opts.sessionsDir ?? ACP_SESSIONS_DIR;
  const modelsFile = opts.modelsFile ?? ACP_MODELS_PATH;
  const idleTimeoutMs = opts.idleTimeoutMs ?? ACP_IDLE_TIMEOUT_MS;
  const live = new Map<string, LiveSession>();
  /** Sessions whose agent is starting, so two sends racing share one process. */
  const connecting = new Map<string, Promise<LiveSession>>();
  const logPath = (nativeId: string) => path.join(sessionsDir, `${nativeId}.jsonl`);
  const nativeIdOf = (sessionId: string) => sessionId.replace(/^acp:/, '');

  function metaOf(nativeId: string): Extract<LogRecord, { type: 'meta' }> | undefined {
    const first = readLog(logPath(nativeId))[0];
    return first?.type === 'meta' ? first : undefined;
  }

  function agentOf(meta: Extract<LogRecord, { type: 'meta' }>): AcpAgentConfig {
    const agent = agents().find((a) => a.id === meta.agentId);
    if (!agent) throw new Error(`The ACP agent "${meta.agentId}" is no longer in ${ACP_AGENTS_PATH}.`);
    return agent;
  }

  /**
   * Starts an agent for one session. The entry exists before the process does, so its updates
   * and exit find it; the caller tracks it once the session is open.
   */
  async function spawnFor(nativeId: string, agent: AcpAgentConfig, cwd: string): Promise<LiveSession> {
    const entry = { running: null, queue: [], onUpdate: null, idleTimer: null } as unknown as LiveSession;
    entry.conn = await openAgent(agent, cwd, {
      onNotification: (method, params) => {
        if (method === 'session/update' && params.sessionId === entry.acpSessionId) {
          entry.onUpdate?.(asRecord(params.update) as AcpUpdate);
        }
      },
      onExit: () => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        if (live.get(nativeId) === entry) live.delete(nativeId);
      },
    });
    return entry;
  }

  function scheduleIdleClose(entry: LiveSession): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.running && entry.queue.length === 0) entry.conn.close();
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  /** The running agent for a session, starting it and reopening the session if needed. */
  function connect(nativeId: string): Promise<LiveSession> {
    const existing = live.get(nativeId);
    if (existing?.conn.alive) return Promise.resolve(existing);
    const pending = connecting.get(nativeId);
    if (pending) return pending;
    const opening = (async () => {
      const meta = metaOf(nativeId);
      if (!meta) throw new Error('This ACP session has no log, so it cannot be resumed.');
      const agent = agentOf(meta);
      // One directory for both the process and the reopen: a deleted project folder falls back to home.
      const cwd = fs.existsSync(meta.cwd) ? meta.cwd : os.homedir();
      const entry = await spawnFor(nativeId, agent, cwd);
      try {
        const params = { sessionId: meta.acpSessionId, cwd, mcpServers: [] };
        let res: Record<string, unknown>;
        if (canResume(entry.conn)) res = await entry.conn.request('session/resume', params);
        else if (canLoad(entry.conn)) res = await entry.conn.request('session/load', params, LOAD_TIMEOUT_MS);
        else {
          throw new Error(
            `${labelOf(agent)} can’t reopen a session after its process ends (it supports neither session/resume nor session/load). Start a new session instead.`
          );
        }
        entry.acpSessionId = meta.acpSessionId;
        // Agents may not keep a session's model across restarts, so set it again.
        const models = parseAcpModels(res);
        if (meta.model && models && models.current !== meta.model) {
          await setModel(entry.conn, meta.acpSessionId, models, meta.model).catch(() => {});
        }
      } catch (err) {
        entry.conn.close();
        throw err;
      }
      live.set(nativeId, entry);
      scheduleIdleClose(entry);
      return entry;
    })();
    connecting.set(nativeId, opening);
    void opening.finally(() => connecting.delete(nativeId)).catch(() => {});
    return opening;
  }

  async function setModel(conn: AcpConnection, sessionId: string, models: AcpModels, modelId: string): Promise<void> {
    if (models.configId) await conn.request('session/set_config_option', { sessionId, configId: models.configId, value: modelId });
    else await conn.request('session/set_model', { sessionId, modelId });
  }

  /** The prompt as ACP content: images as image blocks when the agent takes them, else as paths. */
  function promptBlocks(conn: AcpConnection, prompt: string, attachments?: ImageAttachment[]): Array<Record<string, unknown>> {
    if (canSendImages(conn)) {
      const moved = moveFileAttachmentsIntoPrompt(prompt, attachments);
      return buildAcpPromptBlocks(moved.prompt, moved.attachments);
    }
    return [{ type: 'text', text: formatPromptWithImagePaths(prompt, attachments) }];
  }

  /** Runs one turn in the background, logging it and streaming it to open panes. */
  function runTurn(nativeId: string, entry: LiveSession, prompt: string, attachments: ImageAttachment[] | undefined, ctx: DispatchContext): string {
    const sessionId = `acp:${nativeId}`;
    const runId = crypto.randomBytes(6).toString('hex');
    const emit = (ev: Omit<StreamEvent, 'sessionId' | 'runId'>) => ctx.emitStream({ sessionId, runId, ...ev });
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    appendLog(logPath(nativeId), { type: 'user', ts: Date.now(), text: formatPromptWithImagePaths(prompt, attachments) });
    // Set before anything awaits, so a second send sees the turn and queues behind it.
    entry.running = { runId };
    const turn = new TurnBuilder();
    entry.onUpdate = (u) => {
      const out = turn.add(u);
      if (out.delta) emit({ kind: 'delta', text: out.delta });
      if (out.block) emit({ kind: 'block', block: out.block });
    };
    emit({ kind: 'start' });
    ctx.triggerRefresh();
    void entry.conn
      .request('session/prompt', { sessionId: entry.acpSessionId, prompt: promptBlocks(entry.conn, prompt, attachments) }, null)
      .then(
        (res) => {
          const stopReason = typeof res.stopReason === 'string' ? res.stopReason : 'end_turn';
          appendLog(logPath(nativeId), { type: 'turn', ts: Date.now(), blocks: turn.blocks, stopReason });
        },
        (err: unknown) => {
          // The error is saved with the turn, so the transcript shows it once `done` reloads it.
          // Also emitting an `error` event would show it a second time as a stream error.
          const error = err instanceof Error ? err.message : String(err);
          appendLog(logPath(nativeId), { type: 'turn', ts: Date.now(), blocks: turn.blocks, error });
        }
      )
      .finally(() => {
        if (entry.running?.runId === runId) {
          entry.running = null;
          entry.onUpdate = null;
        }
        emit({ kind: 'done' });
        const next = entry.conn.alive ? entry.queue.shift() : undefined;
        if (!entry.conn.alive) entry.queue = [];
        if (next) runTurn(nativeId, entry, next.prompt, next.attachments, ctx);
        else {
          ctx.triggerRefresh();
          if (entry.conn.alive) scheduleIdleClose(entry);
        }
      });
    return runId;
  }

  /** Runs the message now, or after the running turn when there is one. */
  async function dispatch(session: UnifiedSession, prompt: string, attachments: ImageAttachment[] | undefined, ctx: DispatchContext) {
    const nativeId = nativeIdOf(session.id);
    try {
      const entry = await connect(nativeId);
      if (entry.running) {
        const item: QueuedMessageItem = { id: crypto.randomUUID(), text: prompt, attachments, createdAt: Date.now(), source: 'native' };
        entry.queue.push({ item, prompt, attachments });
        ctx.triggerRefresh();
        return { ok: true, dispatchedVia: 'acp queued' };
      }
      const runId = runTurn(nativeId, entry, prompt, attachments, ctx);
      return { ok: true, dispatchedVia: 'acp', runId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function toSession(nativeId: string, file: string, mtimeMs: number): UnifiedSession | null {
    const log = readLog(file);
    const meta = log[0]?.type === 'meta' ? log[0] : undefined;
    if (!meta) return null;
    const lastUser = [...log].reverse().find((r): r is Extract<LogRecord, { type: 'user' }> => r.type === 'user');
    const running = Boolean(live.get(nativeId)?.running);
    const proj = projectNameFromCwd(meta.cwd);
    return {
      id: `acp:${nativeId}`,
      nativeId,
      harness: 'acp',
      harnessGroup: 'acp',
      title: meta.title,
      preview: cleanTextPreview(lastUser?.text, 140) || meta.agentName,
      lastUserText: cleanTextPreview(lastUser?.text, 140) || undefined,
      cwd: meta.cwd,
      projectName: proj,
      model: meta.agentName,
      nativeSection: meta.agentName,
      nativeSectionOrder: 10,
      status: running ? 'running' : 'idle',
      isLive: live.has(nativeId),
      isRemote: false,
      transcriptPath: file,
      createdAt: meta.createdAt,
      updatedAt: mtimeMs,
      pinned: false,
      folderId: null,
      // The agent ID stays first: Settings counts each agent's sessions by it.
      tags: meta.fork ? [meta.agentId, ACP_FORK_TAG] : [meta.agentId],
      hidden: false,
      dispatchMode: 'acp-rpc',
      liveOwner: live.has(nativeId) ? 'super-harness' : undefined,
    };
  }

  return {
    id: 'acp',
    displayName: 'ACP agents',

    async detect(_processes, maxSessions) {
      const configured = agents();
      let files: Array<{ nativeId: string; file: string; mtimeMs: number }> = [];
      try {
        files = fs
          .readdirSync(sessionsDir)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => {
            const file = path.join(sessionsDir, f);
            return { nativeId: f.slice(0, -'.jsonl'.length), file, mtimeMs: fs.statSync(file).mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, Math.max(1, maxSessions));
      } catch {
        // no ACP sessions yet
      }
      const sessions = files.flatMap((f) => toSession(f.nativeId, f.file, f.mtimeMs) ?? []);
      const detection: HarnessDetection = {
        id: 'acp',
        name: 'ACP agents',
        installed: configured.length > 0,
        binaryPath: null,
        version: null,
        runningProcesses: live.size,
        desktopAppRunning: false,
        daemonRunning: false,
        remoteControlEnabled: false,
        activeSessionCount: sessions.filter((s) => s.isLive).length,
        totalSessionCount: sessions.length,
        capabilities: { canStartNew: configured.length > 0, canResume: true, canTmuxMirror: false, canControlDaemon: false },
        notes: configured.length
          ? configured.map((a) => a.name ?? a.id).join(', ')
          : `Add agents in ${ACP_AGENTS_PATH}`,
      };
      return { detection, sessions };
    },

    async getTranscriptFingerprint(session) {
      const entry = live.get(session.nativeId);
      return `${computeFileFingerprint(session.transcriptPath)}:${entry?.running ? 'run' : ''}:${entry?.queue.length ?? 0}`;
    },

    async loadTranscript(session, limit) {
      const log = readLog(logPath(session.nativeId));
      const messages: UnifiedMessage[] = [];
      log.forEach((rec, i) => {
        if (rec.type === 'user') {
          messages.push({ id: `u${i}`, role: 'user', timestamp: rec.ts, blocks: [{ type: 'text', text: rec.text }] });
        } else if (rec.type === 'turn') {
          messages.push({
            id: `a${i}`,
            role: 'assistant',
            timestamp: rec.ts,
            blocks: rec.blocks,
            error: rec.error,
          });
        }
      });
      const entry = live.get(session.nativeId);
      const queued = entry?.queue.map((q) => q.item) ?? [];
      let mtime = 0;
      try {
        mtime = fs.statSync(logPath(session.nativeId)).mtimeMs;
      } catch {
        // deleted
      }
      return {
        sessionId: session.id,
        messages: messages.slice(-limit),
        totalCount: messages.length,
        hasMore: messages.length > limit,
        sourceMtimeMs: mtime,
        liveActivity: { isWorking: Boolean(entry?.running), queuedMessages: queued.length ? queued : undefined },
      };
    },

    getGlobalWatchDirs() {
      return [{ dir: sessionsDir, filter: (f) => f.endsWith('.jsonl') }];
    },

    getSessionWatchFiles(session) {
      return [logPath(session.nativeId)];
    },

    async sendMessage(session, prompt, attachments, ctx) {
      return dispatch(session, prompt, attachments, ctx);
    },

    async queueMessage(session, prompt, attachments, ctx) {
      return dispatch(session, prompt, attachments, ctx);
    },

    async forkSession(session, ctx) {
      const nativeId = nativeIdOf(session.id);
      const meta = metaOf(nativeId);
      if (!meta) return { ok: false, error: 'This ACP session has no log.' };
      try {
        const entry = await connect(nativeId);
        if (!canFork(entry.conn)) return { ok: false, error: `${meta.agentName} can’t fork sessions.` };
        const cwd = fs.existsSync(meta.cwd) ? meta.cwd : os.homedir();
        const res = await entry.conn.request('session/fork', { sessionId: meta.acpSessionId, cwd, mcpServers: [] }, LOAD_TIMEOUT_MS);
        const acpSessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
        if (!acpSessionId) throw new Error('the agent did not return the new session ID');
        // The fork gets its own log with the same history; its first message starts its own agent.
        const forkId = crypto.randomUUID();
        const [, ...history] = readLog(logPath(nativeId));
        for (const rec of [{ ...meta, acpSessionId, createdAt: Date.now() }, ...history]) appendLog(logPath(forkId), rec);
        ctx.triggerRefresh();
        return { ok: true, sessionId: `acp:${forkId}`, method: 'ACP session/fork' };
      } catch (err) {
        return { ok: false, error: `${meta.agentName} could not fork: ${err instanceof Error ? err.message : String(err)}` };
      }
    },

    async startSession(req: StartSessionRequest, ctx: DispatchContext) {
      const configured = agents();
      const agent = req.agent ? configured.find((a) => a.id === req.agent) : configured.length === 1 ? configured[0] : undefined;
      if (!agent) {
        return {
          ok: false,
          error: configured.length
            ? `Choose an ACP agent: ${configured.map((a) => a.id).join(', ')}.`
            : `No ACP agents configured. Add them to ${ACP_AGENTS_PATH}.`,
        };
      }
      const cwd = fs.existsSync(req.cwd) ? req.cwd : os.homedir();
      const nativeId = crypto.randomUUID();
      let entry: LiveSession | null = null;
      try {
        entry = await spawnFor(nativeId, agent, cwd);
        const res = await entry.conn.request('session/new', { cwd, mcpServers: [] });
        const acpSessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
        if (!acpSessionId) throw new Error('the agent did not return a session ID.');
        entry.acpSessionId = acpSessionId;
        const models = parseAcpModels(res);
        rememberAcpModels(agent, models, modelsFile);
        const model = req.model?.trim() || undefined;
        if (model && model !== models?.current) {
          if (!models?.models.some((m) => m.id === model)) throw new Error(`it has no model "${model}".`);
          await setModel(entry.conn, acpSessionId, models, model);
        }
        const name = labelOf(agent);
        appendLog(logPath(nativeId), {
          type: 'meta',
          agentId: agent.id,
          agentName: name,
          acpSessionId,
          cwd,
          title: req.title?.trim() || cleanTextPreview(req.prompt, 90) || `New ${name} session`,
          createdAt: Date.now(),
          model,
          ...(canFork(entry.conn) ? { fork: true } : {}),
        });
        live.set(nativeId, entry);
        const prompt = req.prompt?.trim() ?? '';
        if (prompt || req.attachments?.length) runTurn(nativeId, entry, prompt, req.attachments, ctx);
        else {
          scheduleIdleClose(entry);
          ctx.triggerRefresh();
        }
        return { ok: true, sessionId: `acp:${nativeId}` };
      } catch (err) {
        entry?.conn.close();
        return { ok: false, error: `${labelOf(agent)} could not start: ${err instanceof Error ? err.message : String(err)}` };
      }
    },

    abort(sessionId) {
      const entry = live.get(nativeIdOf(sessionId));
      const run = entry?.running;
      if (!entry || !run) return false;
      entry.conn.notify('session/cancel', { sessionId: entry.acpSessionId });
      // An agent that ignores the cancel would keep the chat working forever: close it instead,
      // which fails the turn (logged with the reason) and ends it.
      setTimeout(() => {
        if (entry.running === run) entry.conn.close();
      }, ABORT_GRACE_MS).unref?.();
      return true;
    },

    async controlDaemon() {
      return { ok: false, error: 'ACP agents have no daemon; Superharness starts them per session.' };
    },

    async archiveSession(session) {
      live.get(session.nativeId)?.conn.close();
      return null;
    },

    activeHostTurns() {
      return [...live.values()].filter((e) => e.running).length;
    },

    shutdown() {
      for (const e of [...live.values()]) e.conn.close();
    },
  };
}

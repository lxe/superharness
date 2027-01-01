import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessDetection,
  ImageAttachment,
  LiveActivityState,
  LiveStepItem,
  SendMessageResult,
  SessionStats,
  SessionTranscriptResult,
  StartSessionRequest,
  StreamEvent,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import {
  GrokAcpHost,
  describeGrokTurnError,
  summarizeGrokError,
  type GrokPermissionMode,
  type GrokTurnHooks,
} from '../services/grokAcpClient';
import { readJsonlTailLines, readProgressiveJsonlTail } from '../utils/tailReader';
import {
  cleanTextPreview,
  getBinaryVersionCached,
  isSameProcessAlive,
  projectNameFromCwd,
  whichBinary,
  type ProcessRow,
} from '../utils/system';
import { isInjectedText } from '../utils/lastUserText';
import { findTmuxPaneForPids } from './museAdapter';
import { ancestorPids, listTmuxPanes, typeIntoTmux } from './piAdapter';
import { resultsFor } from './sessionConfig';
import { toolCallFocus } from './toolFocus';
import {
  computeFileFingerprint,
  createUniqueIdGenerator,
  formatPromptWithImagePaths,
  type DispatchContext,
  type HarnessDriver,
  type HarnessWatchSpec,
} from './types';

const execFileAsync = promisify(execFile);

/**
 * Grok Build (xAI's coding agent, the `grok` CLI). Storage, per grok 1.0.96:
 *
 *   $GROK_HOME (default ~/.grok)/
 *     active_sessions.json            open TUI sessions: [{session_id, pid, pid_start, cwd, opened_at}]
 *     models_cache.json               the model catalog Grok last fetched
 *     sessions/<url-encoded cwd>/<session id>/
 *       summary.json                  title (generated_title, else session_summary), cwd, model, effort, times
 *       updates.jsonl                 the transcript: ACP `session/update` envelopes plus xAI
 *                                     extensions (`_x.ai/session/update`: turn_completed, retry_state,
 *                                     rewind_marker, ...), one per message (streamed chunks coalesced)
 *       events.jsonl                  turn lifecycle: turn_started, phase_changed, permission_requested,
 *                                     permission_resolved, tool_started/completed, turn_ended
 *       usage.json                    per-turn tokens and cost (`costUsdTicks`, 1e-10 USD)
 *       signals.json                  context window fill
 *
 * Sessions Superharness drives run in its own `grok agent stdio` host (see grokAcpClient).
 * A session open in a Grok TUI (listed in active_sessions.json) is driven by typing into its
 * tmux pane, never by opening it a second time, which would fork the conversation.
 */

export function grokHome(): string {
  return process.env.GROK_HOME?.trim() || path.join(os.homedir(), '.grok');
}

export function grokSessionsDir(): string {
  return path.join(grokHome(), 'sessions');
}

/** The official CLI (`~/.grok/bin/grok`), else `grok` on PATH. `SUPER_HARNESS_GROK_BIN` overrides. */
export async function resolveGrokBinary(): Promise<string | null> {
  const override = process.env.SUPER_HARNESS_GROK_BIN?.trim();
  if (override && fs.existsSync(override)) return override;
  const own = path.join(grokHome(), 'bin', 'grok');
  if (fs.existsSync(own)) return own;
  return whichBinary('grok');
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function isoToMs(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Discovery metadata
// ---------------------------------------------------------------------------

export interface GrokSessionMeta {
  nativeId: string;
  dir: string;
  updatesPath: string;
  cwd: string;
  title?: string;
  firstUserText?: string;
  model?: string;
  effort?: string;
  createdAt: number;
  updatedAt: number;
  kind?: string;
  hidden: boolean;
  parentSessionId?: string;
  forkedAt?: number;
}

/** Folds a session's summary.json into discovery metadata. */
export function parseGrokSummary(raw: unknown, dir: string, mtimeMs: number): GrokSessionMeta {
  const s = asRecord(raw);
  const info = asRecord(s.info);
  const kind = typeof s.session_kind === 'string' ? s.session_kind : undefined;
  const generated = typeof s.generated_title === 'string' ? s.generated_title.trim() : '';
  const summary = typeof s.session_summary === 'string' ? s.session_summary.trim() : '';
  // Subagent sessions are hidden by default, the way Grok's own session list hides them.
  const hidden = typeof s.hidden === 'boolean' ? s.hidden : Boolean(kind && kind.startsWith('subagent'));
  return {
    nativeId: typeof info.id === 'string' ? info.id : path.basename(dir),
    dir,
    updatesPath: path.join(dir, 'updates.jsonl'),
    cwd: typeof info.cwd === 'string' ? info.cwd : '',
    title: generated || summary || undefined,
    model: typeof s.current_model_id === 'string' ? s.current_model_id : undefined,
    effort: typeof s.reasoning_effort === 'string' ? s.reasoning_effort : undefined,
    createdAt: isoToMs(s.created_at, mtimeMs),
    updatedAt: Math.max(isoToMs(s.last_active_at, 0), isoToMs(s.updated_at, 0), 0) || mtimeMs,
    kind,
    hidden,
    parentSessionId: typeof s.parent_session_id === 'string' ? s.parent_session_id : undefined,
    forkedAt: typeof s.forked_at === 'string' ? isoToMs(s.forked_at, mtimeMs) : undefined,
  };
}

const summaryCache = new Map<string, { mtimeMs: number; meta: GrokSessionMeta }>();

function readGrokSessionMeta(dir: string): GrokSessionMeta | null {
  const file = path.join(dir, 'summary.json');
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = summaryCache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.meta;
  try {
    const meta = parseGrokSummary(JSON.parse(fs.readFileSync(file, 'utf8')), dir, st.mtimeMs);
    summaryCache.set(dir, { mtimeMs: st.mtimeMs, meta });
    return meta;
  } catch {
    return hit?.meta ?? null;
  }
}

const firstPromptCache = new Map<string, string | null>();

/**
 * The first typed prompt, from the head of updates.jsonl: the list title until Grok writes
 * one into summary.json (the same text Grok itself uses as the first title).
 */
export function readGrokFirstPrompt(updatesPath: string): string | undefined {
  const hit = firstPromptCache.get(updatesPath);
  if (hit !== undefined) return hit ?? undefined;
  let found: string | null = null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(updatesPath, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    if (n === buf.length) lines.pop(); // partial last line
    for (const e of parseGrokUpdateLines(lines, 0)) {
      const u = userChunkInfo(e);
      const content = asRecord(e.update.content);
      if (!u || u.hostTurn || typeof content.text !== 'string') continue;
      const text = u.interjection ? unwrapGrokInterjection(content.text) : content.text;
      if (text.trim() && !isInjectedText(text)) {
        found = text;
        break;
      }
    }
  } catch {
    // unreadable: no fallback title
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  // Remember a hit for good; a miss only until the file grows.
  if (found !== null) firstPromptCache.set(updatesPath, found);
  return found ?? undefined;
}

/** Metadata of a session by id (its folder is found through the per-cwd folders). */
function readGrokSessionMetaById(nativeId: string): GrokSessionMeta | undefined {
  const root = grokSessionsDir();
  try {
    for (const c of fs.readdirSync(root, { withFileTypes: true })) {
      if (!c.isDirectory()) continue;
      const dir = path.join(root, c.name, nativeId);
      if (fs.existsSync(path.join(dir, 'summary.json'))) return readGrokSessionMeta(dir) ?? undefined;
    }
  } catch {
    // no sessions
  }
  return undefined;
}

/** Session directories that have a transcript, newest first. */
export function listGrokSessionDirs(root = grokSessionsDir()): Array<{ dir: string; updatesPath: string; mtimeMs: number }> {
  const out: Array<{ dir: string; updatesPath: string; mtimeMs: number }> = [];
  let cwdDirs: fs.Dirent[] = [];
  try {
    cwdDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const c of cwdDirs) {
    if (!c.isDirectory()) continue;
    const cwdDir = path.join(root, c.name);
    let sessions: fs.Dirent[] = [];
    try {
      sessions = fs.readdirSync(cwdDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const dir = path.join(cwdDir, s.name);
      const updatesPath = path.join(dir, 'updates.jsonl');
      try {
        const st = fs.statSync(updatesPath);
        if (st.size > 0) out.push({ dir, updatesPath, mtimeMs: st.mtimeMs });
      } catch {
        // no prompt yet (an opened-and-closed TUI)
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export interface GrokActiveSession {
  sessionId: string;
  pid: number;
  pidStart?: string;
  cwd: string;
}

/** Live entries of active_sessions.json (Grok TUIs that have a session open). */
export function readGrokActiveSessions(file = path.join(grokHome(), 'active_sessions.json')): GrokActiveSession[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .map(asRecord)
      .filter((e) => typeof e.session_id === 'string' && typeof e.pid === 'number')
      .map((e) => ({
        sessionId: String(e.session_id),
        pid: Number(e.pid),
        pidStart: e.pid_start === undefined || e.pid_start === null ? undefined : String(e.pid_start),
        cwd: typeof e.cwd === 'string' ? e.cwd : '',
      }))
      .filter((e) => isSameProcessAlive(e.pid, e.pidStart));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Turn state (events.jsonl)
// ---------------------------------------------------------------------------

export interface GrokTurnState {
  /** A turn_started has no turn_ended after it. */
  open: boolean;
  /** The open turn waits on a permission prompt. */
  awaitingPermission: boolean;
  lastEventAt: number;
  activeTool?: string;
}

export function grokTurnState(lines: string[], fallbackTs: number): GrokTurnState {
  const state: GrokTurnState = { open: false, awaitingPermission: false, lastEventAt: fallbackTs };
  let pendingPermissions = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    state.lastEventAt = isoToMs(o.ts, state.lastEventAt);
    switch (o.type) {
      case 'turn_started':
        state.open = true;
        pendingPermissions = 0;
        state.activeTool = undefined;
        break;
      case 'turn_ended':
        state.open = false;
        pendingPermissions = 0;
        state.activeTool = undefined;
        break;
      case 'permission_requested':
        pendingPermissions++;
        break;
      case 'permission_resolved':
        pendingPermissions = Math.max(0, pendingPermissions - 1);
        break;
      case 'tool_started':
        if (typeof o.tool_name === 'string') state.activeTool = o.tool_name;
        break;
      case 'tool_completed':
        state.activeTool = undefined;
        break;
      default:
        break;
    }
  }
  state.awaitingPermission = state.open && pendingPermissions > 0;
  return state;
}

function readGrokTurnState(dir: string, fallbackTs: number): GrokTurnState {
  const tail = readJsonlTailLines(path.join(dir, 'events.jsonl'), 64 * 1024);
  return grokTurnState(tail?.lines ?? [], fallbackTs);
}

// ---------------------------------------------------------------------------
// Transcript (updates.jsonl)
// ---------------------------------------------------------------------------

const MAX_TOOL_OUTPUT_CHARS = 60_000;

export interface GrokUpdateEntry {
  method: string;
  update: Record<string, unknown>;
  ts: number;
}

/** Parses updates.jsonl lines into envelopes (method without its leading underscore). */
export function parseGrokUpdateLines(lines: string[], fallbackTs: number): GrokUpdateEntry[] {
  const out: GrokUpdateEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // partial first line of a tail window
    }
    const params = asRecord(o.params);
    const update = asRecord(params.update);
    if (typeof update.sessionUpdate !== 'string') continue;
    const meta = asRecord(params._meta);
    const ts =
      typeof o.timestamp_us === 'number'
        ? o.timestamp_us / 1000
        : typeof meta.agentTimestampMs === 'number'
          ? meta.agentTimestampMs
          : typeof o.timestamp === 'number'
            ? o.timestamp * 1000
            : fallbackTs;
    out.push({ method: String(o.method ?? '').replace(/^_/, ''), update, ts });
  }
  return out;
}

const isXai = (e: GrokUpdateEntry) => e.method.startsWith('x.ai/');

function userChunkInfo(e: GrokUpdateEntry): { promptIndex?: number; hostTurn: boolean; interjection: boolean } | null {
  if (isXai(e) || e.update.sessionUpdate !== 'user_message_chunk') return null;
  const meta = asRecord(e.update._meta);
  return {
    promptIndex: typeof meta.promptIndex === 'number' ? meta.promptIndex : undefined,
    hostTurn: meta.hostTurn === true,
    interjection: meta.interjection === true,
  };
}

/**
 * Drops the turns a `/rewind` abandoned, the way Grok does on resume: each counted prompt
 * (a run of user chunks; `promptIndex` when present) starts a turn, and a rewind marker
 * truncates back to the start of turn `target_prompt_index`.
 */
export function filterGrokRewinds(entries: GrokUpdateEntry[]): GrokUpdateEntry[] {
  if (!entries.some((e) => isXai(e) && e.update.sessionUpdate === 'rewind_marker')) return entries;
  const result: GrokUpdateEntry[] = [];
  const starts: Array<{ at: number; index: number }> = [];
  let seenMarker = false;
  let inUser = false;
  let runIndex: number | undefined;
  let counted = 0;
  for (const e of entries) {
    if (isXai(e) && e.update.sessionUpdate === 'rewind_marker') {
      const target = typeof e.update.target_prompt_index === 'number' ? e.update.target_prompt_index : -1;
      const k = starts.findIndex((s) => s.index >= target);
      if (target >= 0 && k >= 0) {
        result.length = starts[k].at;
        starts.length = k;
        counted = starts.length ? starts[starts.length - 1].index + 1 : target;
      }
      inUser = false;
      runIndex = undefined;
      continue;
    }
    const u = userChunkInfo(e);
    if (u && !u.hostTurn) {
      if (u.promptIndex !== undefined) seenMarker = true;
      const counts = seenMarker ? u.promptIndex !== undefined : true;
      const newRun = !inUser ? true : seenMarker || u.promptIndex !== undefined ? u.promptIndex !== runIndex : false;
      if (newRun) {
        runIndex = u.promptIndex;
        if (counts) {
          const index = u.promptIndex ?? counted;
          starts.push({ at: result.length, index });
          counted = index + 1;
        }
      }
      inUser = true;
    } else {
      inUser = false;
      runIndex = undefined;
    }
    result.push(e);
  }
  return result;
}

/** The text a person typed, without Grok's wrapper around a mid-turn message. */
export function unwrapGrokInterjection(text: string): string {
  const m = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  return m ? m[1] : text;
}

function contentTexts(content: unknown): string {
  return (Array.isArray(content) ? content : [])
    .map(asRecord)
    .map((c) => {
      if (c.type === 'content') {
        const inner = asRecord(c.content);
        return typeof inner.text === 'string' ? inner.text : '';
      }
      return typeof c.text === 'string' ? c.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** A unified-style diff from Grok's diff content (`_meta.details` hunks, else old/new text). */
export function grokDiffText(content: unknown): { path?: string; diff?: string } {
  const diffs = (Array.isArray(content) ? content : []).map(asRecord).filter((c) => c.type === 'diff');
  if (diffs.length === 0) return {};
  const lines = (prefix: string, t: unknown) =>
    typeof t === 'string' && t.length
      ? t
          .replace(/\n$/, '')
          .split('\n')
          .map((l) => `${prefix}${l}`)
      : [];
  const parts: string[] = [];
  for (const d of diffs) {
    const details = (Array.isArray(asRecord(d._meta).details) ? (asRecord(d._meta).details as unknown[]) : []).map(asRecord);
    if (details.length) {
      for (const h of details) {
        parts.push(`@@ -${Number(h.old_line ?? 0)} +${Number(h.new_line ?? 0)} @@`);
        parts.push(...lines('-', h.old_string), ...lines('+', h.new_string));
      }
    } else {
      parts.push(...lines('-', d.oldText), ...lines('+', d.newText));
    }
  }
  return { path: typeof diffs[0].path === 'string' ? diffs[0].path : undefined, diff: parts.join('\n').slice(0, 8000) };
}

type ToolBlock = Extract<UnifiedBlock, { type: 'command' | 'tool_call' | 'file_change' | 'web_search' }>;

interface ToolState {
  name: string;
  kind: string;
  title?: string;
  input: Record<string, unknown>;
  content: unknown;
  rawOutput: Record<string, unknown>;
  status?: string;
  block: ToolBlock;
}

/** Re-derives a tool call's block from everything Grok has said about it so far. */
function renderGrokTool(t: ToolState): ToolBlock {
  const status = t.status === 'completed' ? 'completed' : t.status === 'failed' ? 'failed' : 'running';
  const out = contentTexts(t.content);
  if (t.kind === 'execute' || t.name === 'run_terminal_command') {
    const command = typeof t.input.command === 'string' ? t.input.command : typeof t.rawOutput.command === 'string' ? t.rawOutput.command : t.title || t.name;
    const exit = t.rawOutput.exit_code;
    const description = typeof t.input.description === 'string' ? t.input.description : '';
    // Before the command runs, Grok puts its description in the content; that is not output.
    const output = out && out !== description ? out : t.status === 'completed' || t.status === 'failed' ? '' : undefined;
    return {
      type: 'command',
      command,
      cwd: typeof t.rawOutput.current_dir === 'string' ? t.rawOutput.current_dir : undefined,
      output: output?.slice(0, MAX_TOOL_OUTPUT_CHARS),
      exitCode: typeof exit === 'number' ? exit : status === 'failed' ? 1 : null,
      status,
    };
  }
  if (t.kind === 'edit' || t.name === 'write' || t.name === 'search_replace') {
    const { path: diffPath, diff } = grokDiffText(t.content);
    const file =
      diffPath ||
      (typeof t.input.file_path === 'string' ? t.input.file_path : typeof t.input.path === 'string' ? t.input.path : t.title || t.name);
    return { type: 'file_change', changes: [{ path: file, kind: t.name === 'write' ? 'write' : 'edit', diff }], status };
  }
  if (t.name === 'web_search' && typeof t.input.query === 'string') {
    return { type: 'web_search', query: t.input.query };
  }
  return {
    type: 'tool_call',
    name: t.name,
    args: Object.keys(t.input).length ? JSON.stringify(t.input, null, 2).slice(0, 4000) : undefined,
    output: out ? out.slice(0, MAX_TOOL_OUTPUT_CHARS) : undefined,
    status,
  };
}

export interface GrokTurnStats {
  stats?: SessionStats;
}

/** Session totals from usage.json and the context fill from signals.json. */
export function readGrokSessionStats(dir: string): SessionStats | undefined {
  try {
    const usage = asRecord(JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')));
    const s = asRecord(usage.session);
    const n = (k: string) => (typeof s[k] === 'number' ? (s[k] as number) : 0);
    let contextUsed = 0;
    let contextWindow: number | undefined;
    try {
      const sig = asRecord(JSON.parse(fs.readFileSync(path.join(dir, 'signals.json'), 'utf8')));
      if (typeof sig.contextTokensUsed === 'number') contextUsed = sig.contextTokensUsed;
      if (typeof sig.contextWindowTokens === 'number') contextWindow = sig.contextWindowTokens;
    } catch {
      // no signals yet
    }
    return {
      inputTokens: n('inputTokens'),
      outputTokens: n('outputTokens'),
      cacheReadTokens: n('cachedReadTokens'),
      cacheWriteTokens: n('cacheCreationTokens'),
      totalTokens: n('totalTokens'),
      contextUsedTokens: contextUsed,
      contextWindowTokens: contextWindow,
      estimatedCostUsd: Math.round((n('costUsdTicks') / 1e10) * 10000) / 10000,
      turnCount: n('turnCount'),
    };
  } catch {
    return undefined;
  }
}

/**
 * Parses updates.jsonl envelopes into unified messages, mirroring the Grok TUI: typed
 * prompts (with images), mid-turn messages (unwrapped), reasoning, replies, tool calls
 * (terminal commands, file edits with Grok's diff, other tools), failed turns and
 * cancellations as notices, and compactions.
 */
export function parseGrokUpdates(
  lines: string[],
  sessionId: string,
  sourceMtimeMs: number,
  limit = 120,
  opts?: { truncated?: boolean; model?: string }
): SessionTranscriptResult & { lastFocus?: string; steps?: LiveStepItem[]; retry?: string } {
  const entries = filterGrokRewinds(parseGrokUpdateLines(lines, sourceMtimeMs));
  const messages: UnifiedMessage[] = [];
  const uniqueId = createUniqueIdGenerator();
  const tools = new Map<string, ToolState>();
  let current: UnifiedMessage | null = null;
  let lastUser: { msg: UnifiedMessage; promptIndex?: number } | null = null;
  let lastFocus: string | undefined;
  let steps: LiveStepItem[] | undefined;
  let retry: string | undefined;
  let model = opts?.model;
  let seq = 0;

  const ensureAssistant = (ts: number): UnifiedMessage => {
    if (!current) {
      current = {
        id: uniqueId(`grok-a-${seq}`),
        role: 'assistant',
        timestamp: ts,
        blocks: [],
        harnessMeta: { sourceKind: 'agent', model },
      };
      messages.push(current);
    }
    current.timestamp = ts;
    return current;
  };
  const pushNotice = (ts: number, title: string, detail?: string) => {
    current = null;
    lastUser = null;
    messages.push({
      id: uniqueId(`grok-n-${seq}`),
      role: 'system',
      timestamp: ts,
      blocks: [{ type: 'notice', title, detail }],
      harnessMeta: { sourceKind: 'system_meta' },
    });
  };
  const appendText = (msg: UnifiedMessage, type: 'text' | 'thinking', text: string) => {
    const last = msg.blocks[msg.blocks.length - 1];
    if (last && last.type === type) last.text += text;
    else msg.blocks.push({ type, text });
  };

  for (const e of entries) {
    seq++;
    const u = e.update;
    const tag = String(u.sessionUpdate);
    if (!isXai(e)) {
      if (tag === 'user_message_chunk') {
        const info = userChunkInfo(e)!;
        const content = asRecord(u.content);
        let text = typeof content.text === 'string' ? content.text : '';
        if (info.interjection) text = unwrapGrokInterjection(text);
        const image =
          content.type === 'image' && typeof content.data === 'string'
            ? ({
                type: 'image',
                path: `grok-image-${seq}`,
                name: 'image',
                dataUrl: `data:${typeof content.mimeType === 'string' ? content.mimeType : 'image/png'};base64,${content.data}`,
              } as const)
            : null;
        if (!text.trim() && !image) continue;
        if (text && isInjectedText(text) && !image) continue;
        // Chunks of one prompt (same promptIndex, no reply between them) form one message.
        const sameRun = lastUser && !current && !info.interjection && info.promptIndex === lastUser.promptIndex;
        if (sameRun && lastUser) {
          if (image) lastUser.msg.blocks.unshift(image);
          if (text.trim()) appendText(lastUser.msg, 'text', text);
          continue;
        }
        current = null;
        const blocks: UnifiedBlock[] = [];
        if (image) blocks.push(image);
        if (text.trim()) blocks.push({ type: 'text', text });
        const msg: UnifiedMessage = {
          id: uniqueId(`grok-u-${seq}`),
          role: 'user',
          timestamp: e.ts,
          blocks,
          harnessMeta: { sourceKind: info.hostTurn ? 'task' : 'human' },
        };
        messages.push(msg);
        lastUser = { msg, promptIndex: info.promptIndex };
        continue;
      }
      if (tag === 'agent_message_chunk' || tag === 'agent_thought_chunk') {
        const content = asRecord(u.content);
        const text = typeof content.text === 'string' ? content.text : '';
        if (!text) continue;
        lastUser = null;
        appendText(ensureAssistant(e.ts), tag === 'agent_message_chunk' ? 'text' : 'thinking', text);
        continue;
      }
      if (tag === 'tool_call' || tag === 'tool_call_update') {
        const id = typeof u.toolCallId === 'string' ? u.toolCallId : '';
        if (!id) continue;
        lastUser = null;
        const meta = asRecord(asRecord(u._meta)['x.ai/tool']);
        let t = tools.get(id);
        if (!t) {
          const name = typeof meta.name === 'string' ? meta.name : typeof u.title === 'string' ? u.title : 'tool';
          t = {
            name,
            kind: typeof u.kind === 'string' ? u.kind : typeof meta.kind === 'string' ? meta.kind : '',
            input: {},
            content: [],
            rawOutput: {},
            block: { type: 'tool_call', name, status: 'running' },
          };
          tools.set(id, t);
          const a = ensureAssistant(e.ts);
          a.blocks.push(t.block);
        }
        if (typeof u.kind === 'string') t.kind = u.kind;
        if (typeof u.title === 'string') t.title = u.title;
        if (u.rawInput && typeof u.rawInput === 'object') {
          const input = { ...asRecord(u.rawInput) };
          delete input.variant;
          t.input = { ...t.input, ...input };
        }
        if (Array.isArray(u.content) && u.content.length) t.content = u.content;
        if (u.rawOutput && typeof u.rawOutput === 'object') t.rawOutput = asRecord(u.rawOutput);
        if (typeof u.status === 'string') t.status = u.status;
        const next = renderGrokTool(t);
        // Replace the block in place so its position in the turn stays put.
        for (const m of messages) {
          const i = m.blocks.indexOf(t.block);
          if (i >= 0) {
            m.blocks[i] = next;
            break;
          }
        }
        t.block = next;
        lastFocus = toolCallFocus(t.name, t.input);
        continue;
      }
      if (tag === 'plan') {
        const items = (Array.isArray(u.entries) ? u.entries : []).map(asRecord);
        steps = items
          .filter((p) => typeof p.content === 'string')
          .map((p) => ({
            title: String(p.content),
            status: p.status === 'completed' ? 'done' : p.status === 'in_progress' ? 'in_progress' : 'pending',
          }));
        continue;
      }
      continue;
    }
    // xAI extensions
    if (tag === 'turn_completed') {
      retry = undefined;
      const err = asRecord(u.error);
      if (Object.keys(err).length > 0) {
        const turnErr = {
          code: typeof err.code === 'number' ? err.code : undefined,
          message: typeof err.message === 'string' ? err.message : undefined,
          data: typeof err.data === 'string' ? err.data : undefined,
          model,
        };
        pushNotice(e.ts, describeGrokTurnError(turnErr), (turnErr.data || turnErr.message || '').slice(0, 1500) || undefined);
      } else if (u.stop_reason === 'cancelled') {
        const a: UnifiedMessage | null = current;
        if (a) (a as UnifiedMessage).blocks.push({ type: 'notice', title: 'Stopped' });
        else pushNotice(e.ts, 'Stopped');
      }
      // Tools still "running" when the turn ended never finished.
      for (const t of tools.values()) {
        if (t.block.type !== 'web_search' && t.block.status === 'running') {
          t.status = 'failed';
          const next = renderGrokTool(t);
          for (const m of messages) {
            const i = m.blocks.indexOf(t.block);
            if (i >= 0) m.blocks[i] = next;
          }
          t.block = next;
        }
      }
      tools.clear();
      current = null;
      lastUser = null;
      continue;
    }
    if (tag === 'retry_state') {
      retry =
        u.type === 'retrying'
          ? `Retrying: ${summarizeGrokError({ data: typeof u.reason === 'string' ? u.reason : undefined })}${
              typeof u.attempt === 'number' && typeof u.max_retries === 'number' ? ` (attempt ${u.attempt} of ${u.max_retries})` : ''
            }`
          : undefined;
      continue;
    }
    if (tag === 'model_changed' || tag === 'served_model') {
      if (typeof u.model_id === 'string') model = u.model_id;
      continue;
    }
    if (tag === 'auto_compact_completed' || tag === 'compaction_checkpoint') {
      const tokens = typeof u.tokens_before === 'number' ? ` (${Math.round(u.tokens_before / 1000)}k tokens)` : '';
      current = null;
      lastUser = null;
      messages.push({
        id: uniqueId(`grok-c-${seq}`),
        role: 'system',
        timestamp: e.ts,
        blocks: [{ type: 'notice', title: `Context compacted${tokens}` }],
        harnessMeta: { sourceKind: 'compaction' },
      });
      continue;
    }
    if (tag === 'auto_compact_failed' || tag === 'auto_recovery_exhausted') {
      const why = typeof u.error === 'string' ? u.error : typeof u.reason === 'string' ? u.reason : undefined;
      pushNotice(e.ts, tag === 'auto_compact_failed' ? 'Context compaction failed' : 'Grok gave up recovering the turn', why?.slice(0, 1500));
      continue;
    }
  }

  const totalCount = messages.length;
  const sliced = totalCount > limit ? messages.slice(totalCount - limit) : messages;
  return {
    sessionId,
    messages: sliced,
    totalCount,
    hasMore: Boolean(opts?.truncated) || totalCount > limit,
    sourceMtimeMs,
    lastFocus,
    steps,
    retry,
  };
}

export function loadGrokTranscript(sessionId: string, updatesPath: string | undefined, limit = 120, model?: string) {
  const empty = { sessionId, messages: [], totalCount: 0, hasMore: false, sourceMtimeMs: Date.now() };
  if (!updatesPath || !fs.existsSync(updatesPath)) return empty as ReturnType<typeof parseGrokUpdates>;
  const outcome = readProgressiveJsonlTail(
    updatesPath,
    (lines, chunk) => parseGrokUpdates(lines, sessionId, chunk.mtimeMs, limit, { truncated: chunk.truncated, model }),
    (parsed) => parsed.messages.length >= limit,
    { initialBytes: Math.max(1024 * 1024, limit * 24 * 1024) }
  );
  return outcome?.parsed ?? (empty as ReturnType<typeof parseGrokUpdates>);
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/** New threads Superharness started that Grok has not written a transcript for yet. */
const pendingGrokStarts = new Map<string, { session: UnifiedSession; expiresAt: number }>();
/** Titles of threads Superharness started, kept until Grok writes its own (so the row does not flicker). */
const pendingTitles = new Map<string, string>();

export function registerPendingGrokStart(p: { nativeId: string; cwd: string; title: string; model?: string; effort?: string }): void {
  const now = Date.now();
  pendingTitles.set(p.nativeId, p.title);
  if (pendingTitles.size > 50) pendingTitles.delete(pendingTitles.keys().next().value as string);
  const hasProject = p.cwd !== os.homedir();
  pendingGrokStarts.set(p.nativeId, {
    expiresAt: now + 60_000,
    session: {
      id: `grok:${p.nativeId}`,
      nativeId: p.nativeId,
      harness: 'grok',
      harnessGroup: 'grok',
      title: p.title,
      preview: p.title,
      cwd: p.cwd,
      projectName: projectNameFromCwd(p.cwd),
      nativeSection: hasProject ? projectNameFromCwd(p.cwd) : 'Ungrouped',
      nativeSectionOrder: hasProject ? 10 : 9999,
      model: p.model,
      reasoningEffort: p.effort,
      status: 'running',
      isLive: true,
      isRemote: false,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      folderId: null,
      tags: [],
      hidden: false,
      dispatchMode: 'grok-acp',
      liveOwner: 'super-harness',
    },
  });
}

export function takePendingGrokStarts(found: Set<string>): UnifiedSession[] {
  const now = Date.now();
  const out: UnifiedSession[] = [];
  for (const [id, p] of pendingGrokStarts) {
    if (found.has(id) || now > p.expiresAt) pendingGrokStarts.delete(id);
    else out.push(p.session);
  }
  return out;
}

/** Explains why a message to a terminal-held Grok session cannot be delivered. */
export function buildGrokUndeliverableError(title: string): string {
  return (
    `Your message was not sent to "${title}": the session is open in a Grok Build terminal that is not inside tmux, ` +
    `so Superharness cannot type into it, and opening it a second time would fork the conversation. Type it in that ` +
    `terminal, or quit Grok there and press Retry (Superharness will then drive the session itself).`
  );
}

/** Waits until the prompt shows up in updates.jsonl or in the pane (Grok lists queued prompts as `#1 …`). */
async function confirmGrokTmuxDelivery(updatesPath: string | undefined, target: string, prompt: string, timeoutMs = 4000): Promise<boolean> {
  const needle = JSON.stringify(prompt.trim().slice(0, 60)).slice(1, -1);
  const paneNeedle = prompt.trim().split('\n')[0].slice(0, 40);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    if (updatesPath && needle.length >= 3) {
      const tail = readJsonlTailLines(updatesPath, 128 * 1024);
      if (tail?.lines.some((l) => l.includes('"user_message_chunk"') && l.includes(needle))) return true;
    }
    try {
      const { stdout } = await execFileAsync('tmux', ['capture-pane', '-p', '-t', target, '-S', '-60'], { timeout: 2000 });
      // The typed text left the input box: it is in the transcript area or the queue.
      const lines = stdout.split('\n');
      const inInput = lines.some((l) => l.includes('│ ❯') && l.includes(paneNeedle));
      if (!inInput && lines.some((l) => l.includes(paneNeedle))) return true;
    } catch {
      // pane went away
    }
  }
  return false;
}

export const GROK_PERMISSION_MODES = ['ask', 'auto', 'always-approve'] as const;

const GROK_PERMISSION_ALIASES: Record<string, GrokPermissionMode> = {
  ask: 'ask',
  default: 'ask',
  manual: 'ask',
  normal: 'ask',
  auto: 'auto',
  autoreview: 'auto',
  acceptedits: 'auto',
  alwaysapprove: 'always-approve',
  yolo: 'always-approve',
  bypass: 'always-approve',
  bypasspermissions: 'always-approve',
  fullaccess: 'always-approve',
  dontask: 'always-approve',
};

/** Grok's permission mode for a requested value (Grok's own names, and Claude's and Codex's). */
export function normalizeGrokPermissionMode(v: string | undefined): GrokPermissionMode | undefined {
  if (!v) return undefined;
  return GROK_PERMISSION_ALIASES[v.trim().toLowerCase().replace(/[\s_-]+/g, '')];
}

/** A `[section] key = "value"` (or boolean) from a small TOML file; no full parser needed here. */
function readTomlValue(file: string, section: string, key: string): string | undefined {
  try {
    let inSection = false;
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (line.startsWith('[')) {
        inSection = line === `[${section}]`;
        continue;
      }
      if (!inSection) continue;
      const m = line.match(new RegExp(`^${key}\\s*=\\s*(?:["']([^"']*)["']|(true|false))`));
      if (m) return m[1] ?? m[2];
    }
  } catch {
    // no config
  }
  return undefined;
}

/**
 * The permission mode for a Superharness-managed Grok ACP session: honors explicit
 * `[ui] permission_mode` (or legacy `approval_mode` / `yolo = true`) in `~/.grok/config.toml`,
 * otherwise defaults to `'always-approve'` (YOLO mode) so headless turns never stall on
 * permission prompts or `autoMode` safety-classifier delays.
 */
export function readGrokDefaultPermissionMode(file = path.join(grokHome(), 'config.toml')): GrokPermissionMode {
  const mode = readTomlValue(file, 'ui', 'permission_mode') ?? readTomlValue(file, 'ui', 'approval_mode');
  if (mode) return normalizeGrokPermissionMode(mode) ?? 'always-approve';
  if (readTomlValue(file, 'ui', 'yolo') === 'true') return 'always-approve';
  return 'always-approve';
}

/** `[ui] follow_up_behavior` from ~/.grok/config.toml: what Enter does in the TUI while a turn runs. */
export function readGrokFollowUpBehavior(file = path.join(grokHome(), 'config.toml')): 'queue' | 'steer' {
  try {
    const text = fs.readFileSync(file, 'utf8');
    let inUi = false;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('[')) {
        inUi = line === '[ui]';
        continue;
      }
      const m = inUi ? line.match(/^follow_up_behavior\s*=\s*["']([a-z_-]+)["']/) : null;
      if (m) return m[1] === 'steer' ? 'steer' : 'queue';
    }
  } catch {
    // no config
  }
  return 'queue';
}

/**
 * Sets `[ui] follow_up_behavior = "steer"` in Grok's config so Enter in a Grok terminal steers
 * the running turn. Grok has no keystroke for that otherwise: Enter queues behind the turn and
 * the send-now chord cancels it. Only that one line changes; a copy of the old file is kept.
 */
export function enableGrokTerminalSteer(file = path.join(grokHome(), 'config.toml')): void {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // no config yet
  }
  if (text) fs.writeFileSync(`${file}.bak-superharness`, text);
  const lines = text.split('\n');
  let uiStart = -1;
  let uiEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t.startsWith('[')) continue;
    if (uiStart >= 0) {
      uiEnd = i;
      break;
    }
    if (t === '[ui]') uiStart = i;
  }
  const setting = 'follow_up_behavior = "steer"';
  if (uiStart < 0) {
    const body = text.replace(/\n*$/, '');
    text = `${body}${body ? '\n\n' : ''}[ui]\n${setting}\n`;
  } else {
    const at = lines.slice(uiStart + 1, uiEnd).findIndex((l) => /^\s*follow_up_behavior\s*=/.test(l));
    if (at >= 0) lines[uiStart + 1 + at] = setting;
    else lines.splice(uiStart + 1, 0, setting);
    text = lines.join('\n');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Resolves the freshest Grok model cache (`~/.grok/agent-host/models_cache.json` for 2.0 unified, else `~/.grok/models_cache.json`). */
export function resolveGrokModelsCachePath(home = grokHome()): string {
  const unified = path.join(home, 'agent-host', 'models_cache.json');
  const legacy = path.join(home, 'models_cache.json');
  const mtime = (p: string): number => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return -1;
    }
  };
  const unifiedMtime = mtime(unified);
  const legacyMtime = mtime(legacy);
  if (unifiedMtime >= 0 && unifiedMtime >= legacyMtime) return unified;
  if (legacyMtime >= 0) return legacy;
  return unified;
}

const GROK_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const GROK_EFFORT_PARAM_IDS = new Set(['reasoning_effort', 'effort', 'reasoning']);

function sortGrokEfforts(efforts: string[]): string[] {
  const rank = (e: string) => {
    const i = GROK_EFFORT_ORDER.indexOf(e.toLowerCase());
    return i < 0 ? 99 : i;
  };
  return Array.from(new Set(efforts.filter(Boolean))).sort((a, b) => rank(a) - rank(b));
}

/** Model ids and effort levels from Grok's model cache (supports both 2.0 unified agent-host and 1.0 legacy schemas). */
export function readGrokModelsCache(file?: string): Array<{
  id: string;
  name: string;
  contextWindow?: number;
  efforts: string[];
  defaultEffort?: string;
  hidden: boolean;
}> {
  const target = file ?? resolveGrokModelsCachePath();
  try {
    const raw = asRecord(JSON.parse(fs.readFileSync(target, 'utf8')));
    const models = asRecord(raw.models);
    return Object.entries(models).map(([key, v]) => {
      const rec = asRecord(v);
      const info = asRecord(rec.info);
      const isLegacy = Object.keys(info).length > 0;
      if (isLegacy) {
        const rawEfforts = (Array.isArray(info.reasoning_efforts) ? info.reasoning_efforts : [])
          .map((e) => (typeof e === 'string' ? e : String(asRecord(e).value ?? asRecord(e).id ?? '')))
          .filter(Boolean);
        // Ascending, as the model pickers expect (Grok lists them highest first).
        const efforts = sortGrokEfforts(rawEfforts);
        const def = (Array.isArray(info.reasoning_efforts) ? info.reasoning_efforts : []).map(asRecord).find((e) => e.default === true);
        return {
          id: typeof info.id === 'string' ? info.id : key,
          name: typeof info.name === 'string' ? info.name : key,
          contextWindow: typeof info.context_window === 'number' ? info.context_window : undefined,
          efforts: info.supports_reasoning_effort === false ? [] : efforts,
          defaultEffort:
            typeof def?.value === 'string' ? def.value : typeof info.reasoning_effort === 'string' ? info.reasoning_effort : undefined,
          hidden: info.hidden === true,
        };
      }

      // Grok 2.0 unified (agent-host/models_cache.json) schema
      const id =
        (typeof rec.name === 'string' && rec.name.trim()) ||
        (typeof rec.serverModelName === 'string' && rec.serverModelName.trim()) ||
        key;
      const name =
        (typeof rec.clientDisplayName === 'string' && rec.clientDisplayName.trim()) ||
        (typeof rec.inputboxShortModelName === 'string' && rec.inputboxShortModelName.trim()) ||
        id;
      const contextWindow =
        typeof rec.contextTokenLimit === 'number' && rec.contextTokenLimit > 0 ? rec.contextTokenLimit : undefined;
      const paramDefs = Array.isArray(rec.parameterDefinitions) ? rec.parameterDefinitions.map(asRecord) : [];
      const effortDef = paramDefs.find((p) => {
        const pid = typeof p.id === 'string' ? p.id : '';
        if (!GROK_EFFORT_PARAM_IDS.has(pid)) return false;
        const enumVals = asRecord(asRecord(p.parameterType).enumParameter).values;
        return Array.isArray(enumVals) && enumVals.length > 0;
      });
      const effortParamId = typeof effortDef?.id === 'string' ? effortDef.id : undefined;
      const enumVals = effortDef ? asRecord(asRecord(effortDef.parameterType).enumParameter).values : undefined;
      const efforts = Array.isArray(enumVals)
        ? sortGrokEfforts(enumVals.map((val) => String(asRecord(val).value ?? '')).filter(Boolean))
        : [];
      let defaultEffort: string | undefined;
      if (effortParamId && efforts.length > 0) {
        const variants = Array.isArray(rec.variants) ? rec.variants.map(asRecord) : [];
        const defVariant =
          variants.find((variant) => variant.isDefaultNonMaxConfig === true) ??
          variants.find((variant) => variant.isDefaultMaxConfig === true);
        if (defVariant && Array.isArray(defVariant.parameterValues)) {
          const match = defVariant.parameterValues
            .map(asRecord)
            .find((pv) => pv.id === effortParamId && typeof pv.value === 'string');
          if (typeof match?.value === 'string' && efforts.includes(match.value)) {
            defaultEffort = match.value;
          }
        }
      }
      return {
        id,
        name,
        contextWindow,
        efforts,
        defaultEffort,
        hidden: rec.hidden === true,
      };
    });
  } catch {
    return [];
  }
}

export function createGrokDriver(): HarnessDriver {
  const host = new GrokAcpHost();
  let cachedVersion: string | null | undefined;
  /** From the last discovery pass: sessions open in a Grok TUI (nativeId → holder). */
  let lastHolders = new Map<string, GrokActiveSession>();
  const runIds = new Map<string, string>();

  const resolveTmuxTarget = async (holder: GrokActiveSession | undefined): Promise<string | null> => {
    if (!holder) return null;
    return findTmuxPaneForPids(await listTmuxPanes(), ancestorPids(holder.pid));
  };

  const runHooks = (session: UnifiedSession, runId: string, ctx: DispatchContext): GrokTurnHooks => ({
    shSessionId: session.id,
    runId,
    onEvent: ctx.emitStream,
    onPersisted: () => ctx.triggerRefresh(150),
    onSettled: () => {
      ctx.triggerRefresh(300);
      ctx.triggerRefresh(1500);
    },
  });

  const sendViaHost = async (
    session: UnifiedSession,
    prompt: string,
    attachments: ImageAttachment[] | undefined,
    ctx: DispatchContext,
    queue: boolean
  ): Promise<SendMessageResult> => {
    const bin = await resolveGrokBinary();
    if (!bin) return { ok: false, error: 'grok CLI not found (install Grok Build: curl -fsSL https://x.ai/cli/install.sh | bash)' };
    const runId = crypto.randomBytes(6).toString('hex');
    try {
      // Someone else wrote the session while it sat idle in our host: reopen it from disk.
      if (host.has(session.nativeId) && !host.isBusy(session.nativeId) && !host.isFileOurs(session.nativeId)) {
        host.closeSession(session.nativeId);
      }
      await host.ensureSession(bin, {
        nativeId: session.nativeId,
        cwd: session.cwd,
        updatesPath: session.transcriptPath,
        model: host.has(session.nativeId) ? undefined : session.model,
        effort: host.has(session.nativeId) ? undefined : session.reasoningEffort,
        permission: normalizeGrokPermissionMode(session.permissionMode) ?? readGrokDefaultPermissionMode(),
      });
      const busy = host.isBusy(session.nativeId);
      if (!busy) {
        // Superharness overrides apply before the turn starts.
        const now = host.currentModel(session.nativeId);
        if (session.model?.trim() && session.model.trim() !== now.model) await host.setModel(session.nativeId, session.model.trim());
        if (session.reasoningEffort?.trim() && session.reasoningEffort.trim() !== now.effort) {
          await host.setEffort(session.nativeId, session.reasoningEffort.trim());
        }
        const mode = normalizeGrokPermissionMode(session.permissionMode);
        if (mode && mode !== now.permission) await host.setPermission(session.nativeId, mode);
      }
      const disposition = await host.prompt(session.nativeId, prompt, attachments, runHooks(session, runId, ctx), { queue });
      if (disposition === 'started') runIds.set(session.id, runId);
      ctx.triggerRefresh(400);
      return {
        ok: true,
        runId: disposition === 'started' ? runId : runIds.get(session.id),
        dispatchedVia:
          disposition === 'steered'
            ? 'Grok ACP interject (joins the running turn at its next step)'
            : disposition === 'queued'
              ? 'Grok ACP prompt queue (runs when this turn finishes)'
              : 'Grok ACP prompt',
      };
    } catch (err) {
      return { ok: false, error: `Grok did not accept the message: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  const dispatch = async (
    session: UnifiedSession,
    prompt: string,
    attachments: ImageAttachment[] | undefined,
    ctx: DispatchContext,
    queue: boolean
  ): Promise<SendMessageResult> => {
    const holder = lastHolders.get(session.nativeId) ?? readGrokActiveSessions().find((a) => a.sessionId === session.nativeId && a.pid !== host.pid());
    if (holder && !host.has(session.nativeId)) {
      const target = await resolveTmuxTarget(holder);
      if (!target) return { ok: false, error: buildGrokUndeliverableError(session.title) };
      const body = formatPromptWithImagePaths(prompt, attachments);
      const busy = session.transcriptPath ? readGrokTurnState(path.dirname(session.transcriptPath), 0).open : false;
      try {
        await typeIntoTmux(target, body, 'Enter');
      } catch (err) {
        return { ok: false, error: `tmux typing into the Grok terminal failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      const delivered = await confirmGrokTmuxDelivery(session.transcriptPath, target, prompt);
      ctx.triggerRefresh(800);
      ctx.triggerRefresh(2500);
      if (!delivered) {
        return {
          ok: false,
          error:
            'Superharness typed your message into the Grok terminal (tmux) but could not confirm Grok took it within 4 seconds. Check that terminal before resending, to avoid a duplicate.',
        };
      }
      // In the Grok TUI, Enter while a turn runs queues the message, or steers when
      // `[ui] follow_up_behavior = "steer"`; Superharness reports which one happened.
      const how = !busy ? 'sent' : readGrokFollowUpBehavior() === 'steer' ? 'steers the running turn' : 'queued behind the running turn: Enter queues in the Grok TUI';
      void queue;
      return { ok: true, dispatchedVia: `Grok terminal typing via tmux → ${target} (${how})` };
    }
    return sendViaHost(session, prompt, attachments, ctx, queue);
  };

  return {
    id: 'grok',
    displayName: 'Grok Build',

    async detect(processes: ProcessRow[], maxSessions: number) {
      const bin = await resolveGrokBinary();
      cachedVersion = await getBinaryVersionCached(bin);
      const ownPid = host.pid();
      const active = readGrokActiveSessions().filter((a) => a.pid !== ownPid);
      lastHolders = new Map(active.map((a) => [a.sessionId, a]));
      // A Grok TUI took over a session our host holds idle: let it go.
      for (const id of lastHolders.keys()) if (host.has(id) && !host.isBusy(id)) host.closeSession(id);

      const grokProcs = processes.filter((p) => p.pid !== ownPid && (p.comm === 'grok' || /(^|\/)grok(-[\w.-]+)?(\s|$)/.test(p.args)));
      const now = Date.now();
      const sessions: UnifiedSession[] = [];
      for (const d of listGrokSessionDirs()) {
        if (sessions.length >= Math.max(1, maxSessions)) break;
        const meta = readGrokSessionMeta(d.dir);
        if (!meta || meta.hidden) continue;
        const id = `grok:${meta.nativeId}`;
        const holder = lastHolders.get(meta.nativeId);
        const ours = host.has(meta.nativeId);
        const tmuxTarget = holder && !ours ? await resolveTmuxTarget(holder) : null;
        let status: UnifiedSession['status'] = 'idle';
        if (ours) status = host.isBusy(meta.nativeId) ? 'running' : 'idle';
        else {
          const turn = readGrokTurnState(d.dir, d.mtimeMs);
          // An open turn counts only while something can run it (a TUI, or a recent headless run).
          const runner = Boolean(holder) || (grokProcs.length > 0 && now - Math.max(turn.lastEventAt, d.mtimeMs) < 10 * 60_000);
          if (turn.open && runner) status = turn.awaitingPermission ? 'waiting_input' : 'running';
        }
        const cwd = meta.cwd || os.homedir();
        const hasProject = cwd !== os.homedir();
        const proj = projectNameFromCwd(cwd);
        const parent = meta.parentSessionId ? readGrokSessionMetaById(meta.parentSessionId) : undefined;
        const rawTitle = meta.title || pendingTitles.get(meta.nativeId) || readGrokFirstPrompt(d.updatesPath);
        const title = rawTitle ? cleanTextPreview(rawTitle, 90) : `Grok ${meta.nativeId.slice(0, 8)}`;
        sessions.push({
          id,
          nativeId: meta.nativeId,
          harness: 'grok',
          harnessGroup: 'grok',
          title,
          preview: title,
          cwd,
          projectName: proj,
          model: meta.model,
          reasoningEffort: meta.effort,
          nativeSection: hasProject ? proj : 'Ungrouped',
          nativeSectionOrder: hasProject ? 10 : 9999,
          status,
          isLive: ours || Boolean(holder),
          isRemote: false,
          transcriptPath: d.updatesPath,
          createdAt: meta.createdAt,
          updatedAt: Math.max(meta.updatedAt, d.mtimeMs),
          pinned: false,
          folderId: null,
          tags: meta.parentSessionId ? ['fork'] : [],
          forkedFrom: meta.parentSessionId
            ? { sessionId: `grok:${meta.parentSessionId}`, title: parent?.title ?? '', at: meta.forkedAt ?? meta.createdAt }
            : undefined,
          hidden: false,
          dispatchMode: tmuxTarget ? 'tmux-send' : 'grok-acp',
          tmuxTarget: tmuxTarget || undefined,
          liveOwner: ours ? 'super-harness' : holder ? (tmuxTarget ? 'tmux' : 'desktop') : undefined,
          isTerminalHeld: holder && !ours && !tmuxTarget ? true : undefined,
          pid: holder?.pid,
        });
        if (ours) host.setUpdatesPath(meta.nativeId, d.updatesPath);
      }
      const found = new Set(sessions.map((s) => s.nativeId));
      sessions.unshift(...takePendingGrokStarts(found));

      const detection: HarnessDetection = {
        id: 'grok',
        name: 'Grok Build',
        installed: Boolean(bin),
        binaryPath: bin,
        version: cachedVersion,
        runningProcesses: grokProcs.length,
        desktopAppRunning: false,
        daemonRunning: false,
        remoteControlEnabled: false,
        activeSessionCount: sessions.filter((s) => s.isLive).length,
        totalSessionCount: sessions.length,
        capabilities: { canStartNew: Boolean(bin), canResume: Boolean(bin), canTmuxMirror: true, canControlDaemon: false },
        notes: `${sessions.length} sessions (${active.length} open in a terminal)`,
        setup: {
          done: readGrokFollowUpBehavior() === 'steer',
          title: 'Let Superharness steer Grok terminals',
          description:
            'When a Grok session is open in a terminal, Superharness sends your message by typing it there. While Grok is working, Enter only queues the message until the turn ends, and Grok\'s send-now key (Ctrl+Enter) stops the turn first. Grok has no key that steers a running turn. This setting makes Enter steer: the message joins the running turn at its next safe point. It also changes what Enter does when you type in a Grok terminal yourself. Sessions Superharness runs itself already steer without it.',
          file: path.join(grokHome(), 'config.toml'),
          change: '[ui]\nfollow_up_behavior = "steer"',
        },
      };
      return { detection, sessions };
    },

    async getTranscriptFingerprint(session) {
      const dir = session.transcriptPath ? path.dirname(session.transcriptPath) : '';
      const events = dir ? computeFileFingerprint(path.join(dir, 'events.jsonl')) : '';
      return `${computeFileFingerprint(session.transcriptPath)}:${events}:${host.isBusy(session.nativeId) ? 'run' : ''}:${host.queuedMessages(session.nativeId).length}`;
    },

    async loadTranscript(session, limit) {
      const parsed = loadGrokTranscript(session.id, session.transcriptPath, limit, session.model);
      const { lastFocus, steps, retry, ...out } = parsed;
      const dir = session.transcriptPath ? path.dirname(session.transcriptPath) : '';
      const ours = host.has(session.nativeId);
      const turn = dir ? readGrokTurnState(dir, out.sourceMtimeMs) : { open: false, awaitingPermission: false, lastEventAt: out.sourceMtimeMs };
      const runner = ours || lastHolders.has(session.nativeId) || Date.now() - turn.lastEventAt < 10 * 60_000;
      const isWorking = ours ? host.isBusy(session.nativeId) : turn.open && runner;
      const hostRetry = host.retryState(session.nativeId);
      const focus = !isWorking
        ? undefined
        : hostRetry
          ? `Retrying: ${summarizeGrokError({ data: hostRetry.reason })} (attempt ${hostRetry.attempt} of ${hostRetry.maxRetries})`
          : retry || (!ours && turn.awaitingPermission ? 'Waiting for permission in the Grok terminal' : undefined) || host.focus(session.nativeId) || (turn.activeTool ? toolCallFocus(turn.activeTool, {}) : lastFocus);
      const queued = host.queuedMessages(session.nativeId);
      const liveActivity: LiveActivityState = {
        isWorking,
        focus,
        steps,
        queuedMessages: queued.length ? queued : undefined,
        lastEventAt: Math.max(turn.lastEventAt, out.sourceMtimeMs),
      };
      return { ...out, liveActivity, stats: dir ? readGrokSessionStats(dir) : undefined };
    },

    getGlobalWatchDirs(): HarnessWatchSpec[] {
      const root = grokSessionsDir();
      const specs: HarnessWatchSpec[] = [
        { dir: grokHome(), filter: (fn) => fn === 'active_sessions.json' },
        { dir: root },
      ];
      // New sessions appear as directories under the per-folder directories; active sessions
      // append to their own updates.jsonl / events.jsonl.
      try {
        const cwdDirs = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => {
            const p = path.join(root, d.name);
            return { p, m: fs.statSync(p).mtimeMs };
          })
          .sort((a, b) => b.m - a.m)
          .slice(0, 12);
        for (const c of cwdDirs) specs.push({ dir: c.p });
        for (const s of listGrokSessionDirs(root).slice(0, 12)) {
          specs.push({ dir: s.dir, filter: (fn) => fn === 'updates.jsonl' || fn === 'events.jsonl' || fn === 'summary.json' });
        }
      } catch {
        // no sessions yet
      }
      return specs;
    },

    getSessionWatchFiles(session) {
      if (!session.transcriptPath) return [];
      const dir = path.dirname(session.transcriptPath);
      return [session.transcriptPath, path.join(dir, 'events.jsonl'), path.join(dir, 'summary.json')];
    },

    async sendMessage(session, prompt, attachments, ctx) {
      // Default: steer into a running turn (Grok picks it up at its next step).
      return dispatch(session, prompt, attachments, ctx, false);
    },

    async queueMessage(session, prompt, attachments, ctx) {
      // Explicit queue: Grok's own prompt queue (runs after the current turn).
      return dispatch(session, prompt, attachments, ctx, true);
    },

    async forkSession(session, ctx) {
      const bin = await resolveGrokBinary();
      if (!bin) return { ok: false, error: 'grok CLI not found' };
      try {
        const nativeId = await host.fork(bin, { sourceSessionId: session.nativeId, cwd: session.cwd || os.homedir() });
        ctx.triggerRefresh(300);
        ctx.triggerRefresh(1500);
        return { ok: true, sessionId: `grok:${nativeId}`, method: 'Grok x.ai/session/fork' };
      } catch (err) {
        return { ok: false, error: `Grok could not fork: ${err instanceof Error ? err.message : String(err)}` };
      }
    },

    async startSession(req: StartSessionRequest, ctx: DispatchContext) {
      const bin = await resolveGrokBinary();
      if (!bin) return { ok: false, error: 'grok CLI not found (install Grok Build: curl -fsSL https://x.ai/cli/install.sh | bash)' };
      const cwd = fs.existsSync(req.cwd) ? req.cwd : os.homedir();
      const title = req.title?.trim() || cleanTextPreview(req.prompt, 90) || 'New Grok session';
      let nativeId: string;
      try {
        nativeId = await host.ensureSession(bin, {
          cwd,
          model: req.model?.trim() || undefined,
          effort: req.reasoningEffort?.trim() || undefined,
          permission: readGrokDefaultPermissionMode(),
        });
      } catch (err) {
        return { ok: false, error: `Grok could not start the session: ${err instanceof Error ? err.message : String(err)}` };
      }
      const now = host.currentModel(nativeId);
      registerPendingGrokStart({ nativeId, cwd, title, model: now.model, effort: now.effort });
      const sessionId = `grok:${nativeId}`;
      ctx.triggerRefresh();
      const promptText = req.prompt?.trim() || (req.attachments?.length ? 'Inspect the attached image(s).' : '');
      if (promptText) {
        const shell: UnifiedSession = { ...(pendingGrokStarts.get(nativeId)?.session as UnifiedSession) };
        const runId = crypto.randomBytes(6).toString('hex');
        try {
          await host.prompt(nativeId, promptText, req.attachments, runHooks(shell, runId, ctx));
          runIds.set(sessionId, runId);
        } catch (err) {
          pendingGrokStarts.delete(nativeId);
          host.closeSession(nativeId);
          ctx.triggerRefresh();
          return { ok: false, error: `Grok could not start the session: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      ctx.triggerRefresh(800);
      ctx.triggerRefresh(2500);
      return { ok: true, sessionId };
    },

    async applySessionConfig(session, change) {
      const terminal = !host.has(session.nativeId) && lastHolders.has(session.nativeId);
      const live = host.has(session.nativeId);
      const known = readGrokModelsCache();
      const results = resultsFor(change, (field, requested) => {
        if (terminal) {
          return {
            status: 'unsupported',
            detail: 'This Grok session is open in a terminal; change it there (/model, /effort, Shift+Tab for the permission mode).',
          };
        }
        const v = requested.trim();
        if (!v) return { status: 'next_message', value: '', detail: 'Override cleared; Grok keeps the session’s current setting.' };
        if (field === 'permissionMode') {
          const mode = normalizeGrokPermissionMode(v);
          if (!mode) return { status: 'invalid', detail: `Valid values: ${GROK_PERMISSION_MODES.join(', ')} (empty string clears the override).` };
          return {
            status: live ? 'applied' : 'next_message',
            value: mode,
            detail:
              mode === 'ask'
                ? 'Superharness has no approval prompt, so it allows once each tool call Grok asks about.'
                : undefined,
          };
        }
        if (field === 'model') {
          if (known.length && !known.some((m) => m.id === v)) {
            return { status: 'invalid', detail: `Grok does not list "${v}". Known models: ${known.map((m) => m.id).join(', ')}.` };
          }
          return { status: live ? 'applied' : 'next_message', value: v };
        }
        const model = known.find((m) => m.id === (session.model || ''));
        const levels = model?.efforts.length ? model.efforts : ['low', 'medium', 'high'];
        const level = levels.find((l) => l === v.toLowerCase());
        if (!level) return { status: 'invalid', detail: `Valid values: ${levels.join(', ')} (empty string clears the override).` };
        return { status: live ? 'applied' : 'next_message', value: level };
      });
      if (!live) return results;
      for (const r of results) {
        if (r.status !== 'applied' || !r.value) continue;
        try {
          if (r.field === 'model') await host.setModel(session.nativeId, r.value);
          else if (r.field === 'permissionMode') await host.setPermission(session.nativeId, r.value as GrokPermissionMode);
          else if (r.field === 'reasoningEffort') {
            const set = await host.setEffort(session.nativeId, r.value);
            if (set && set !== r.value) {
              r.detail = `This model does not support "${r.value}"; Grok set "${set}".`;
              r.value = set;
            }
          }
        } catch (err) {
          r.status = 'failed';
          r.detail = err instanceof Error ? err.message : String(err);
        }
      }
      return results;
    },

    abort(sessionId: string, emitStream: (ev: StreamEvent) => void, session?: UnifiedSession) {
      if (!sessionId.startsWith('grok:')) return false;
      const nativeId = session?.nativeId ?? sessionId.slice('grok:'.length);
      if (!host.cancel(nativeId)) return false;
      emitStream({ sessionId, runId: 'abort', kind: 'done' });
      return true;
    },

    async controlDaemon(action) {
      if (action === 'apply_setup') {
        try {
          enableGrokTerminalSteer();
          return { ok: true, output: 'Grok terminals now steer: Enter joins the running turn. Grok terminals that are already open may need a restart to pick it up.' };
        } catch (err) {
          return { ok: false, error: `Could not update Grok's config: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      return { ok: false, error: 'Grok Build has no daemon to start or stop; Superharness runs Grok sessions itself.' };
    },

    async archiveSession() {
      // `grok sessions delete` erases a session for good; Superharness only hides it.
      return null;
    },

    shutdown() {
      host.shutdown();
    },

    activeHostTurns() {
      return host.activeTurnCount();
    },

    async restartHosts() {
      return host.closeIdle() > 0 ? ['the Grok host'] : [];
    },
  };
}

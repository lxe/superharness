import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HarnessDetection,
  HarnessModelOption,
  ImageAttachment,
  SendMessageResult,
  SessionConfigFieldResult,
  SessionStats,
  SessionTranscriptResult,
  StartSessionRequest,
  StreamEvent,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import {
  OPENCODE_DATA_DIR,
  OPENCODE_DB,
  OpencodeServerClient,
  resolveOpencodeBinary,
  type OpencodeEvent,
} from '../services/opencodeClient';
import { querySqliteReadOnly } from '../utils/sqlite';
import { cleanTextPreview, getBinaryVersionCached, projectNameFromCwd, type ProcessRow } from '../utils/system';
import { cleanUserPreview, isInjectedText } from '../utils/lastUserText';
import { resultsFor } from './sessionConfig';
import { createUniqueIdGenerator, type DispatchContext, type HarnessDriver, type HarnessWatchSpec } from './types';

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Super Harness presets for OpenCode's per-session permission ruleset (see applyOpencodePermissionPreset). */
export const OPENCODE_PERMISSION_MODES = ['default', 'ask', 'auto'] as const;

export interface OpencodeModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** `providerID/modelId` (model ids may contain slashes). */
export function opencodeModelString(ref: OpencodeModelRef | undefined): string | undefined {
  return ref?.id && ref.providerID ? `${ref.providerID}/${ref.id}` : undefined;
}

export function parseOpencodeModelString(s: string): { providerID: string; id: string } | null {
  const t = s.trim();
  const i = t.indexOf('/');
  if (i <= 0 || i === t.length - 1) return null;
  return { providerID: t.slice(0, i), id: t.slice(i + 1) };
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

const MAX_OUTPUT = 60_000;

function toolText(content: unknown): string {
  return (Array.isArray(content) ? content : [])
    .map(asRecord)
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => String(c.text))
    .join('\n');
}

function errorText(err: unknown): string | undefined {
  const e = asRecord(err);
  if (typeof e.message === 'string') return e.message;
  if (typeof err === 'string') return err;
  return Object.keys(e).length ? JSON.stringify(e).slice(0, 600) : undefined;
}

/** Maps one OpenCode tool part (`{ name, state: { status, input, content, metadata, error } }`). */
export function opencodeToolBlock(part: Record<string, unknown>): UnifiedBlock {
  const name = typeof part.name === 'string' ? part.name : 'tool';
  const state = asRecord(part.state);
  const input = asRecord(state.input);
  const meta = asRecord(state.metadata);
  const status = typeof state.status === 'string' ? state.status : 'running';
  const failed = status === 'error';
  const out = failed ? errorText(state.error) || toolText(state.content) : toolText(state.content);
  const unifiedStatus = failed ? 'failed' : status === 'completed' ? 'completed' : 'running';
  const time = asRecord(part.time);
  const durationMs = num(time.completed) && num(time.ran) ? num(time.completed) - num(time.ran) : undefined;

  if ((name === 'shell' || name === 'bash') && typeof input.command === 'string') {
    return {
      type: 'command',
      command: input.command,
      cwd: typeof input.workdir === 'string' ? input.workdir : undefined,
      output: out ? out.slice(0, MAX_OUTPUT) : undefined,
      exitCode: typeof meta.exit === 'number' ? meta.exit : failed ? 1 : null,
      durationMs,
      status: meta.status === 'running' ? 'running' : unifiedStatus,
    };
  }
  if ((name === 'edit' || name === 'write' || name === 'patch' || name === 'multiedit') && typeof input.path === 'string') {
    const files = (Array.isArray(meta.files) ? meta.files : []).map(asRecord);
    let diff = typeof files[0]?.patch === 'string' ? String(files[0].patch) : undefined;
    if (!diff && typeof input.oldString === 'string') {
      diff = `- ${input.oldString.slice(0, 600)}\n+ ${String(input.newString ?? '').slice(0, 600)}`;
    } else if (!diff && typeof input.content === 'string') {
      diff = `+ ${input.content.slice(0, 800)}`;
    }
    return {
      type: 'file_change',
      changes: [{ path: input.path, kind: name, diff: diff?.slice(0, 8000) }],
      status: unifiedStatus,
    };
  }
  if (name === 'webfetch' && typeof input.url === 'string') {
    return { type: 'web_search', query: input.url, url: input.url };
  }
  return {
    type: 'tool_call',
    name,
    args: JSON.stringify(input, null, 2).slice(0, 4000),
    output: out ? out.slice(0, MAX_OUTPUT) : undefined,
    status: unifiedStatus,
    durationMs,
  };
}

function userImages(files: unknown): Array<Extract<UnifiedBlock, { type: 'image' }>> {
  const out: Array<Extract<UnifiedBlock, { type: 'image' }>> = [];
  for (const raw of Array.isArray(files) ? files : []) {
    const f = asRecord(raw);
    const mime = typeof f.mime === 'string' ? f.mime : typeof f.mimeType === 'string' ? f.mimeType : '';
    const uri = typeof f.uri === 'string' ? f.uri : '';
    const name = typeof f.name === 'string' ? f.name : undefined;
    const looksImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(uri || name || '');
    if (!looksImage) continue;
    if (typeof f.data === 'string' && f.data) {
      out.push({ type: 'image', path: name || 'image', name, dataUrl: `data:${mime || 'image/png'};base64,${f.data}` });
    } else if (uri.startsWith('file://')) {
      const p = decodeURIComponent(uri.slice('file://'.length));
      out.push({ type: 'image', path: p, name: name || path.basename(p) });
    }
  }
  return out;
}

/**
 * Converts OpenCode session messages (oldest first; the API's and the database's shape)
 * into unified messages. Consecutive assistant steps between two prompts merge into one
 * turn; reasoning → thinking, text → text, tool parts → command / file change / tool call.
 * Synthetic notices (finished background shells, reminders) and compactions render as
 * notices; system catalogs, idle markers and model/agent switches are bookkeeping.
 */
export function parseOpencodeMessages(raw: Array<Record<string, unknown>>): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  const uniqueId = createUniqueIdGenerator();
  let current: UnifiedMessage | null = null;
  let lastErrorNotice: UnifiedMessage | null = null;
  for (const m of raw) {
    const id = typeof m.id === 'string' ? m.id : crypto.randomUUID();
    const time = asRecord(m.time);
    const ts = num(time.completed) || num(time.created) || Date.now();
    switch (m.type) {
      case 'user': {
        current = null;
        const text = typeof m.text === 'string' ? m.text : '';
        const images = userImages(m.files);
        if (!text.trim() && images.length === 0) break;
        const blocks: UnifiedBlock[] = [...images];
        if (text.trim()) blocks.push({ type: 'text', text });
        out.push({
          id: uniqueId(`oc-u-${id}`),
          role: 'user',
          timestamp: num(time.created) || ts,
          blocks,
          harnessMeta: { sourceKind: isInjectedText(text) ? 'system_meta' : 'human' },
        });
        break;
      }
      case 'assistant': {
        const model = opencodeModelString(asRecord(m.model) as unknown as OpencodeModelRef);
        if (!current) {
          current = { id: uniqueId(`oc-a-${id}`), role: 'assistant', timestamp: ts, blocks: [], harnessMeta: { sourceKind: 'agent', model } };
          out.push(current);
        }
        current.timestamp = ts;
        for (const p of (Array.isArray(m.content) ? m.content : []).map(asRecord)) {
          if (p.type === 'reasoning' && typeof p.text === 'string' && p.text.trim()) current.blocks.push({ type: 'thinking', text: p.text.trim() });
          else if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) current.blocks.push({ type: 'text', text: p.text });
          else if (p.type === 'tool') current.blocks.push(opencodeToolBlock(p));
        }
        if (m.finish === 'error' || m.error) {
          // Shown in the thread as a notice (both apps render notices), like Pi's model errors.
          const model = opencodeModelString(asRecord(m.model) as unknown as OpencodeModelRef);
          const why = errorText(m.error) || 'The model call failed.';
          if (current.blocks.length === 0 && out[out.length - 1] === current) out.pop();
          current = null;
          out.push({
            id: uniqueId(`oc-e-${id}`),
            role: 'system',
            timestamp: ts,
            blocks: [{ type: 'notice', title: `${model ?? 'Model'}: ${why.split('\n')[0].slice(0, 300)}`, detail: why.slice(0, 1500) }],
            harnessMeta: { sourceKind: 'system_meta' },
          });
          lastErrorNotice = out[out.length - 1];
        }
        break;
      }
      case 'synthetic': {
        current = null;
        const text = typeof m.text === 'string' ? m.text : '';
        if (!text.trim()) break;
        out.push({
          id: uniqueId(`oc-s-${id}`),
          role: 'system',
          timestamp: ts,
          blocks: [{ type: 'notice', title: typeof m.description === 'string' && m.description ? m.description.slice(0, 120) : 'Notification', detail: text.slice(0, 4000) }],
          harnessMeta: { sourceKind: 'system_meta' },
        });
        break;
      }
      case 'compaction': {
        current = null;
        if (m.status !== 'completed') break;
        out.push({
          id: uniqueId(`oc-c-${id}`),
          role: 'system',
          timestamp: ts,
          blocks: [{ type: 'notice', title: m.reason === 'auto' ? 'Context compacted automatically' : 'Context compacted', detail: typeof m.summary === 'string' ? m.summary.slice(0, 4000) : undefined }],
          harnessMeta: { sourceKind: 'compaction' },
        });
        break;
      }
      case 'shell': {
        current = null;
        const output = asRecord(m.output);
        out.push({
          id: uniqueId(`oc-sh-${id}`),
          role: 'user',
          timestamp: ts,
          blocks: [
            {
              type: 'command',
              command: typeof m.command === 'string' ? m.command : '',
              output: typeof output.output === 'string' ? output.output.slice(0, MAX_OUTPUT) : undefined,
              exitCode: typeof m.exit === 'number' ? m.exit : null,
              status: m.status === 'running' ? 'running' : 'completed',
            },
          ],
          harnessMeta: { sourceKind: 'human' },
        });
        break;
      }
      case 'idle': {
        current = null;
        // A failed run whose error is already shown needs no second "Run failed" line.
        const errorShown = lastErrorNotice !== null && out[out.length - 1] === lastErrorNotice;
        if ((m.outcome === 'failed' && !errorShown) || m.outcome === 'interrupted') {
          const why = m.outcome === 'failed' ? errorText(m.error) : undefined;
          out.push({
            id: uniqueId(`oc-i-${id}`),
            role: 'system',
            timestamp: ts,
            blocks: [
              m.outcome === 'failed'
                ? { type: 'notice', title: why ? `Run failed: ${why.split('\n')[0].slice(0, 300)}` : 'Run failed', detail: why?.slice(0, 1500) }
                : { type: 'notice', title: 'Stopped' },
            ],
            harnessMeta: { sourceKind: 'system_meta' },
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** Focus line for a running session: the newest tool that has not finished. */
export function opencodeFocus(messages: UnifiedMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].blocks;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j];
      if (b.type === 'command' && b.status === 'running') return 'Running command';
      if (b.type === 'tool_call' && b.status === 'running') return `Running ${b.name}`;
    }
    if (messages[i].role === 'user') break;
  }
  return undefined;
}

export function opencodeSessionStats(session: Record<string, unknown>, rawMessages: Array<Record<string, unknown>>): SessionStats {
  const tokens = asRecord(session.tokens);
  const cache = asRecord(tokens.cache);
  let contextUsed = 0;
  let turns = 0;
  for (const m of rawMessages) {
    if (m.type !== 'assistant') continue;
    turns++;
    const t = asRecord(m.tokens);
    const c = asRecord(t.cache);
    contextUsed = num(t.input) + num(c.read) + num(c.write) + num(t.output);
  }
  const input = num(tokens.input);
  const output = num(tokens.output) + num(tokens.reasoning);
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: num(cache.read),
    cacheWriteTokens: num(cache.write),
    totalTokens: input + output + num(cache.read) + num(cache.write),
    contextUsedTokens: contextUsed,
    estimatedCostUsd: Math.round(num(session.cost) * 10000) / 10000,
    turnCount: turns,
  };
}

// ---------------------------------------------------------------------------
// Permission presets
// ---------------------------------------------------------------------------

type Rule = { action: string; resource: string; effect: string };

/**
 * Applies a preset by changing only the session's catch-all rule (`*` on `*`) and keeping
 * every specific rule as it is (OpenCode honours explicit denies over a wildcard allow):
 * - `auto`: catch-all `allow`: tools run without asking
 * - `ask`: catch-all `ask`: OpenCode asks before each tool (answer in OpenCode itself)
 * - `default`: no catch-all; OpenCode's configured defaults apply
 */
export function applyOpencodePermissionPreset(rules: unknown, mode: string): Rule[] {
  const kept = (Array.isArray(rules) ? rules : [])
    .map(asRecord)
    .filter((r) => typeof r.action === 'string' && typeof r.resource === 'string' && typeof r.effect === 'string')
    .map((r) => ({ action: String(r.action), resource: String(r.resource), effect: String(r.effect) }))
    .filter((r) => !(r.action === '*' && r.resource === '*'));
  if (mode === 'auto') return [{ action: '*', resource: '*', effect: 'allow' }, ...kept];
  if (mode === 'ask') return [{ action: '*', resource: '*', effect: 'ask' }, ...kept];
  return kept;
}

/** The preset a ruleset currently corresponds to (from its catch-all rule). */
export function opencodePermissionPresetOf(rules: unknown): string {
  const all = (Array.isArray(rules) ? rules : []).map(asRecord).find((r) => r.action === '*' && r.resource === '*');
  if (!all) return 'default';
  return all.effect === 'allow' ? 'auto' : all.effect === 'ask' ? 'ask' : 'default';
}

export function normalizeOpencodePermissionMode(v: string): string | undefined {
  const k = v.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const map: Record<string, string> = {
    default: 'default',
    normal: 'default',
    ask: 'ask',
    manual: 'ask',
    auto: 'auto',
    'full-auto': 'auto',
    'full-access': 'auto',
    bypass: 'auto',
    bypasspermissions: 'auto',
    'bypass-permissions': 'auto',
    yolo: 'auto',
    'allow-all': 'auto',
  };
  return map[k];
}

/** Picker options from `/api/model` (credentials in `settings` are never copied). */
export function parseOpencodeModels(models: unknown, defaultRef?: string): HarnessModelOption[] {
  const out: HarnessModelOption[] = [];
  for (const raw of Array.isArray(models) ? models : []) {
    const m = asRecord(raw);
    if (typeof m.id !== 'string' || typeof m.providerID !== 'string') continue;
    const id = `${m.providerID}/${m.id}`;
    const variants = (Array.isArray(m.variants) ? m.variants : [])
      .map((v) => asRecord(v).id)
      .filter((v): v is string => typeof v === 'string');
    out.push({
      id,
      label: typeof m.name === 'string' && m.name ? m.name : m.id,
      description: id,
      group: m.providerID,
      isDefault: id === defaultRef,
      reasoningLevels: variants.length ? variants : undefined,
    });
  }
  out.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return out;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

interface TrackedRun {
  runId: string;
  emit: (ev: StreamEvent) => void;
  onDone: () => void;
}

/** Session ids that changed on the server since we last looked (bumped by events). */
const COARSE_EVENTS = new Set([
  'session.created',
  'session.renamed',
  'session.model.selected',
  'session.agent.selected',
  'session.archived',
  'session.unarchived',
  'session.deleted',
  'session.permissions',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.ended',
  'session.step.failed',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'session.synthetic',
  'session.compaction.ended',
  'session.shell.ended',
  'session.status',
  'session.idle',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
]);

function eventSessionId(ev: OpencodeEvent): string | undefined {
  const d = ev.data ?? {};
  if (typeof d.sessionID === 'string') return d.sessionID;
  const form = asRecord(d.form);
  if (typeof form.sessionID === 'string') return form.sessionID;
  const info = asRecord(d.info ?? d.session);
  return typeof info.id === 'string' ? info.id : undefined;
}

interface DbSessionRow {
  id: string;
  directory: string | null;
  title: string | null;
  model: string | null;
  cost: number | null;
  time_created: number | null;
  time_updated: number | null;
}

export function createOpencodeDriver(client = new OpencodeServerClient()): HarnessDriver {
  let cachedVersion: string | null | undefined;
  let activitySink: ((sessionId: string) => void) | null = null;
  const running = new Set<string>();
  /** Running sessions blocked on a permission request or form, with what they wait for. */
  const waiting = new Map<string, string>();
  const changeSeq = new Map<string, number>();
  const tracked = new Map<string, TrackedRun>();
  const sessionCache = new Map<string, Record<string, unknown>>();
  /** Tool names by call id: `session.tool.called` carries only the id and input. */
  const toolNames = new Map<string, string>();
  let modelVariants: { at: number; byRef: Map<string, string[]> } | null = null;

  const onEvent = (ev: OpencodeEvent) => {
    const sid = eventSessionId(ev);
    if (!sid) return;
    if (ev.type === 'session.execution.started') running.add(sid);
    if (ev.type === 'session.execution.succeeded' || ev.type === 'session.execution.failed' || ev.type === 'session.execution.interrupted') running.delete(sid);
    const shId = `opencode:${sid}`;
    const run = tracked.get(sid);
    if (run) {
      const emit = (e: Omit<StreamEvent, 'sessionId' | 'runId'>) => run.emit({ sessionId: shId, runId: run.runId, ...e });
      const d = ev.data ?? {};
      if (ev.type === 'session.step.started') emit({ kind: 'start' });
      else if (ev.type === 'session.text.delta' && typeof d.delta === 'string') {
        // One text part per (message, ordinal): a new one starts a new paragraph.
        const itemId = typeof d.assistantMessageID === 'string' ? `${d.assistantMessageID}:${d.ordinal ?? 0}` : undefined;
        emit({ kind: 'delta', text: d.delta, ...(itemId ? { itemId } : {}) });
      } else if (ev.type === 'session.tool.input.started' && typeof d.id === 'string' && typeof d.name === 'string') {
        toolNames.set(d.id, d.name);
      } else if (ev.type === 'session.tool.called') {
        const name = (typeof d.id === 'string' ? toolNames.get(d.id) : undefined) ?? 'tool';
        if (typeof d.id === 'string') toolNames.delete(d.id);
        emit({ kind: 'block', block: opencodeToolBlock({ name, state: { status: 'running', input: d.input } }) });
      }
      else if (ev.type === 'session.execution.failed') {
        emit({ kind: 'error', error: errorText(d.error) || 'OpenCode run failed' });
        emit({ kind: 'done' });
        tracked.delete(sid);
        run.onDone();
      } else if (ev.type === 'session.execution.succeeded' || ev.type === 'session.execution.interrupted') {
        emit({ kind: 'done' });
        tracked.delete(sid);
        run.onDone();
      }
    }
    if (COARSE_EVENTS.has(ev.type)) {
      changeSeq.set(sid, (changeSeq.get(sid) ?? 0) + 1);
      activitySink?.(shId);
    }
  };
  client.setEventListener(onEvent);

  const ensureServer = async (): Promise<string | null> => {
    if (await client.isUp()) {
      client.connectEvents();
      return null;
    }
    if (await client.startService()) return null;
    return 'The OpenCode server is not running and Super Harness could not start it (`opencode service start`). Start OpenCode once, then press Retry.';
  };

  const variantsFor = async (modelRef: string): Promise<string[] | null> => {
    if (!modelVariants || Date.now() - modelVariants.at > 10 * 60_000) {
      try {
        const models = await client.get<unknown[]>('/api/model', 15_000);
        const byRef = new Map<string, string[]>();
        for (const raw of models ?? []) {
          const m = asRecord(raw);
          if (typeof m.id !== 'string' || typeof m.providerID !== 'string') continue;
          byRef.set(
            `${m.providerID}/${m.id}`,
            (Array.isArray(m.variants) ? m.variants : []).map((v) => asRecord(v).id).filter((v): v is string => typeof v === 'string')
          );
        }
        modelVariants = { at: Date.now(), byRef };
      } catch {
        return null;
      }
    }
    return modelVariants.byRef.get(modelRef) ?? null;
  };

  const toSession = (s: Record<string, unknown>, status: UnifiedSession['status'], lastUserText?: string): UnifiedSession => {
    const id = String(s.id);
    const loc = asRecord(s.location);
    const cwd = typeof loc.directory === 'string' && loc.directory ? loc.directory : os.homedir();
    const time = asRecord(s.time);
    const model = asRecord(s.model) as unknown as OpencodeModelRef;
    const updatedAt = num(time.updated) || num(time.created) || Date.now();
    const hasProject = cwd !== os.homedir();
    const proj = projectNameFromCwd(cwd);
    const title = typeof s.title === 'string' && s.title.trim() ? cleanTextPreview(s.title, 90) : lastUserText || `OpenCode ${id.slice(4, 12)}`;
    return {
      id: `opencode:${id}`,
      nativeId: id,
      harness: 'opencode',
      harnessGroup: 'opencode',
      title,
      preview: lastUserText || title,
      cwd,
      projectName: proj,
      model: opencodeModelString(model),
      reasoningEffort: model?.variant && model.variant !== 'default' ? model.variant : undefined,
      permissionMode: opencodePermissionPresetOf(s.permissions),
      nativeSection: hasProject ? proj : 'Ungrouped',
      nativeSectionOrder: hasProject ? 10 : 9999,
      status,
      isLive: status !== 'idle' || Date.now() - updatedAt < 10 * 60_000,
      isRemote: false,
      lastUserText,
      createdAt: num(time.created) || updatedAt,
      updatedAt,
      tokenCount: num(asRecord(s.tokens).input) + num(asRecord(s.tokens).output),
      pinned: false,
      folderId: null,
      tags: typeof s.agent === 'string' && s.agent !== 'build' ? [`@${s.agent}`] : [],
      hidden: false,
      dispatchMode: 'opencode-api',
      liveOwner: 'daemon',
    };
  };

  /** Latest typed prompt per session, straight from OpenCode's database (read-only). */
  const lastUserTexts = async (ids: string[]): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const rows = await querySqliteReadOnly<{ session_id: string; data: string }>(
      OPENCODE_DB,
      `SELECT m.session_id, m.data FROM session_message m
       WHERE m.type = 'user' AND m.session_id IN (${ids.map(() => '?').join(',')})
         AND m.seq = (SELECT MAX(seq) FROM session_message x WHERE x.session_id = m.session_id AND x.type = 'user')`,
      ids
    );
    for (const r of rows) {
      try {
        const text = String(asRecord(JSON.parse(r.data)).text ?? '');
        const clean = !isInjectedText(text) ? cleanUserPreview(text) : undefined;
        if (clean) out.set(r.session_id, clean);
      } catch {
        // malformed row
      }
    }
    return out;
  };

  const readMessagesFromDb = async (nativeId: string, limit: number): Promise<Array<Record<string, unknown>>> => {
    const rows = await querySqliteReadOnly<{ id: string; type: string; data: string }>(
      OPENCODE_DB,
      'SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
      [nativeId, limit]
    );
    return rows
      .reverse()
      .map((r) => {
        try {
          return { ...asRecord(JSON.parse(r.data)), id: r.id, type: r.type };
        } catch {
          return { id: r.id, type: r.type };
        }
      });
  };

  return {
    id: 'opencode',
    displayName: 'OpenCode',

    setActivitySink(sink) {
      activitySink = sink;
    },

    async detect(processes: ProcessRow[], maxSessions: number, showArchived: boolean) {
      const bin = await resolveOpencodeBinary();
      cachedVersion = await getBinaryVersionCached(bin);
      const procs = processes.filter((p) => p.comm === 'opencode' || /(?:^|\/)opencode(?:\s|$)/.test(p.args));
      let up = true;
      let sessions: UnifiedSession[] = [];
      try {
        const q = new URLSearchParams({ limit: String(Math.max(1, maxSessions)), parentID: 'null' });
        if (!showArchived) q.set('archived', 'false');
        const [list, active] = await Promise.all([
          client.get<Array<Record<string, unknown>>>(`/api/session?${q.toString()}`),
          client.get<Record<string, Record<string, unknown>>>('/api/session/active').catch(() => ({})),
        ]);
        client.connectEvents();
        running.clear();
        for (const [sid, st] of Object.entries(active ?? {})) if (asRecord(st).type !== 'idle') running.add(sid);
        // Pending permission requests and forms are listed per session (the global lists only
        // cover the server's own folder), so ask each running session.
        waiting.clear();
        await Promise.all(
          [...running].map(async (sid) => {
            const enc = encodeURIComponent(sid);
            const [perms, forms] = await Promise.all([
              client.get<Array<Record<string, unknown>>>(`/api/session/${enc}/permission`).catch(() => []),
              client.get<Array<Record<string, unknown>>>(`/api/session/${enc}/form`).catch(() => []),
            ]);
            const perm = asRecord((perms ?? [])[0]);
            if (Object.keys(perm).length) {
              const what = Array.isArray(perm.resources) ? perm.resources.filter((r) => typeof r === 'string').join(', ') : '';
              waiting.set(sid, cleanTextPreview(`Waiting for approval: ${String(perm.action ?? 'tool')}${what ? ` ${what}` : ''}`, 120));
            } else if ((forms ?? []).length) {
              waiting.set(sid, 'Waiting for your answer in OpenCode');
            }
          })
        );
        const lastTexts = await lastUserTexts((list ?? []).map((s) => String(s.id)));
        for (const s of list ?? []) {
          const sid = String(s.id);
          sessionCache.set(sid, s);
          const status = waiting.has(sid) ? 'waiting_input' : running.has(sid) ? 'running' : 'idle';
          sessions.push(toSession(s, status, lastTexts.get(sid)));
        }
      } catch {
        up = false;
        // Server down: list sessions from OpenCode's own database so nothing disappears.
        const rows = await querySqliteReadOnly<DbSessionRow>(
          OPENCODE_DB,
          `SELECT id, directory, title, model, cost, time_created, time_updated FROM session_v2
           WHERE parent_id IS NULL ${showArchived ? '' : 'AND time_archived IS NULL'}
           ORDER BY time_updated DESC LIMIT ?`,
          [Math.max(1, maxSessions)]
        );
        const lastTexts = await lastUserTexts(rows.map((r) => r.id));
        sessions = rows.map((r) => {
          let model: unknown;
          try {
            model = r.model ? JSON.parse(r.model) : undefined;
          } catch {
            model = undefined;
          }
          const s = {
            id: r.id,
            title: r.title,
            location: { directory: r.directory },
            model,
            cost: r.cost,
            time: { created: r.time_created, updated: r.time_updated },
          };
          sessionCache.set(r.id, s);
          return toSession(s, 'idle', lastTexts.get(r.id));
        });
        running.clear();
        waiting.clear();
      }
      const detection: HarnessDetection = {
        id: 'opencode',
        name: 'OpenCode',
        installed: Boolean(bin) || fs.existsSync(OPENCODE_DATA_DIR),
        binaryPath: bin,
        version: cachedVersion,
        runningProcesses: procs.length,
        desktopAppRunning: false,
        daemonRunning: up,
        remoteControlEnabled: false,
        activeSessionCount: sessions.filter((s) => s.isLive).length,
        totalSessionCount: sessions.length,
        capabilities: { canStartNew: Boolean(bin), canResume: Boolean(bin), canTmuxMirror: false, canControlDaemon: Boolean(bin) },
        notes: up
          ? `${sessions.length} sessions via the OpenCode server (${running.size} running)`
          : `OpenCode server not running: ${sessions.length} sessions read from its database; sending a message starts the server`,
      };
      return { detection, sessions };
    },

    async getTranscriptFingerprint(session) {
      return `${session.updatedAt}:${running.has(session.nativeId) ? 'run' : ''}${waiting.has(session.nativeId) ? 'wait' : ''}:${changeSeq.get(session.nativeId) ?? 0}:${client.streaming ? 'live' : 'db'}`;
    },

    async loadTranscript(session, limit): Promise<SessionTranscriptResult> {
      let raw: Array<Record<string, unknown>> = [];
      let hasMore = false;
      let info = sessionCache.get(session.nativeId) ?? {};
      try {
        const res = await client.request<{ data: Array<Record<string, unknown>>; cursor?: Record<string, unknown> }>(
          'GET',
          `/api/session/${encodeURIComponent(session.nativeId)}/message?order=desc&limit=${Math.max(1, limit * 3)}`
        );
        raw = (res?.data ?? []).slice().reverse();
        hasMore = Boolean(res?.cursor && res.cursor.next);
        try {
          info = (await client.get<Record<string, unknown>>(`/api/session/${encodeURIComponent(session.nativeId)}`)) ?? info;
          sessionCache.set(session.nativeId, info);
        } catch {
          // keep the cached copy
        }
      } catch {
        raw = await readMessagesFromDb(session.nativeId, limit * 3);
        hasMore = raw.length >= limit * 3;
      }
      const messages = parseOpencodeMessages(raw);
      const totalCount = messages.length;
      const sliced = totalCount > limit ? messages.slice(totalCount - limit) : messages;
      const isWaiting = waiting.has(session.nativeId);
      const isWorking = running.has(session.nativeId) && !isWaiting;
      return {
        sessionId: session.id,
        messages: sliced,
        totalCount,
        hasMore: hasMore || totalCount > limit,
        sourceMtimeMs: session.updatedAt,
        liveActivity: {
          isWorking,
          focus: isWorking ? opencodeFocus(sliced) : undefined,
          lastEventAt: session.updatedAt,
        },
        stats: opencodeSessionStats(info, raw),
      };
    },

    getGlobalWatchDirs(): HarnessWatchSpec[] {
      // Live updates come from the server's event stream; the database WAL catches changes
      // made while the stream is down (e.g. `opencode --standalone`).
      return fs.existsSync(OPENCODE_DATA_DIR) ? [{ dir: OPENCODE_DATA_DIR, filter: (fn) => fn === 'opencode.db-wal' }] : [];
    },

    getSessionWatchFiles() {
      return [];
    },

    async sendMessage(session, prompt, attachments, ctx) {
      return sendPrompt(session, prompt, attachments, ctx, 'steer');
    },

    async queueMessage(session, prompt, attachments, ctx) {
      return sendPrompt(session, prompt, attachments, ctx, 'queue');
    },

    async startSession(req: StartSessionRequest, ctx: DispatchContext) {
      const down = await ensureServer();
      if (down) return { ok: false, error: down };
      const cwd = fs.existsSync(req.cwd) ? req.cwd : os.homedir();
      const parsed = req.model ? parseOpencodeModelString(req.model) : null;
      const body: Record<string, unknown> = { location: { directory: cwd } };
      if (req.title?.trim()) body.title = req.title.trim();
      if (parsed) body.model = { ...parsed, ...(req.reasoningEffort ? { variant: req.reasoningEffort } : {}) };
      try {
        const res = await client.request<{ data: Record<string, unknown> }>('POST', '/api/session', body);
        const nativeId = String(res.data.id);
        sessionCache.set(nativeId, res.data);
        const shell = toSession(res.data, 'running');
        const text = req.prompt?.trim() || (req.attachments?.length ? 'Inspect the attached image(s).' : '');
        if (text) {
          const sent = await sendPrompt(shell, text, req.attachments, ctx, 'steer');
          if (!sent.ok) return { ok: false, error: sent.error };
        }
        ctx.triggerRefresh();
        ctx.triggerRefresh(1500);
        return { ok: true, sessionId: shell.id };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async applySessionConfig(session, change) {
      const info = sessionCache.get(session.nativeId) ?? {};
      const current = asRecord(info.model) as unknown as OpencodeModelRef;
      const results: SessionConfigFieldResult[] = resultsFor(change, (field, requested) => {
        const v = requested.trim();
        if (field === 'permissionMode') {
          const mode = v ? normalizeOpencodePermissionMode(v) : 'default';
          return mode
            ? { status: 'applied', value: mode }
            : { status: 'invalid', detail: 'Valid values: default (OpenCode config decides), ask (OpenCode asks before tools; answer in OpenCode), auto (tools run without asking).' };
        }
        if (field === 'model') {
          if (!v) return { status: 'unsupported', detail: 'OpenCode sessions always have a model; pick one instead of clearing it.' };
          return parseOpencodeModelString(v) ? { status: 'applied', value: v } : { status: 'invalid', detail: 'Use providerID/modelId, for example opencode/seaglass-alpha-free.' };
        }
        return { status: 'applied', value: v || 'default' };
      });
      // Validate effort against the target model's variants, then apply over the API.
      let modelRes = results.find((r) => r.field === 'model' && r.status === 'applied');
      const effortRes = results.find((r) => r.field === 'reasoningEffort' && r.status === 'applied');
      if (modelRes?.value) {
        // Unknown models are accepted by the server and only fail on the next prompt.
        await variantsFor(modelRes.value);
        if (modelVariants && !modelVariants.byRef.has(modelRes.value)) {
          Object.assign(modelRes, { status: 'invalid', detail: `OpenCode has no model ${modelRes.value}; pick one from its model list.` });
          modelRes = undefined;
        }
      }
      const target = modelRes?.value ? parseOpencodeModelString(modelRes.value)! : current?.id ? { id: current.id, providerID: current.providerID } : null;
      if (effortRes && target) {
        const variants = await variantsFor(`${target.providerID}/${target.id}`);
        if (variants && effortRes.value !== 'default' && !variants.includes(effortRes.value!)) {
          effortRes.status = 'invalid';
          effortRes.detail = variants.length
            ? `This model's variants are: ${variants.join(', ')} (or default).`
            : 'This model has no reasoning variants.';
        }
      } else if (effortRes && !target) {
        effortRes.status = 'failed';
        effortRes.detail = 'Could not read the session’s current model.';
      }
      const down = await ensureServer();
      if (down) {
        for (const r of results) if (r.status === 'applied') Object.assign(r, { status: 'failed', detail: down });
        return results;
      }
      const sid = encodeURIComponent(session.nativeId);
      try {
        if ((modelRes || effortRes?.status === 'applied') && target) {
          const variant = effortRes?.status === 'applied' ? effortRes.value : current?.variant;
          await client.request('POST', `/api/session/${sid}/model`, {
            model: { id: target.id, providerID: target.providerID, ...(variant && variant !== 'default' ? { variant } : {}) },
          });
        }
      } catch (err) {
        for (const r of results) if ((r.field === 'model' || r.field === 'reasoningEffort') && r.status === 'applied') Object.assign(r, { status: 'failed', detail: err instanceof Error ? err.message : String(err) });
      }
      const permRes = results.find((r) => r.field === 'permissionMode' && r.status === 'applied');
      if (permRes) {
        try {
          const fresh = await client.get<Record<string, unknown>>(`/api/session/${sid}`);
          const rules = applyOpencodePermissionPreset(fresh?.permissions, permRes.value!);
          await client.request('PATCH', `/api/session/${sid}`, { permissions: rules });
          if (permRes.value === 'ask') permRes.detail = 'OpenCode will ask before running tools. Super Harness shows the session as waiting; answer in OpenCode (TUI or web).';
        } catch (err) {
          Object.assign(permRes, { status: 'failed', detail: err instanceof Error ? err.message : String(err) });
        }
      }
      return results;
    },

    abort(sessionId: string, emitStream: (ev: StreamEvent) => void) {
      if (!sessionId.startsWith('opencode:')) return false;
      const nativeId = sessionId.slice('opencode:'.length);
      if (!running.has(nativeId) && !tracked.has(nativeId)) return false;
      void client.request('POST', `/api/session/${encodeURIComponent(nativeId)}/interrupt`, {}).catch(() => undefined);
      emitStream({ sessionId, runId: 'abort', kind: 'done' });
      return true;
    },

    async controlDaemon(action) {
      if (action === 'open_desktop') return { ok: false, error: 'OpenCode has no desktop app; open its web UI with `opencode pair` or run `opencode` in a terminal.' };
      const bin = await resolveOpencodeBinary();
      if (!bin) return { ok: false, error: 'opencode CLI not found' };
      if (action === 'start_remote') {
        const ok = await client.startService();
        return ok ? { ok: true, output: 'OpenCode server running' } : { ok: false, error: 'Could not start the OpenCode server' };
      }
      return { ok: false, error: 'Super Harness does not stop the OpenCode server: the OpenCode TUI and web app use it too. Run `opencode service stop` yourself if you mean it.' };
    },

    async forkSession(session, ctx) {
      const down = await ensureServer();
      if (down) return { ok: false, error: down };
      try {
        const res = await client.request<{ data: Record<string, unknown> }>(
          'POST',
          `/api/session/${encodeURIComponent(session.nativeId)}/fork`,
          { before: null }
        );
        const nativeId = String(res.data.id);
        sessionCache.set(nativeId, res.data);
        ctx.triggerRefresh(300);
        ctx.triggerRefresh(1500);
        return { ok: true, sessionId: `opencode:${nativeId}`, method: 'OpenCode session fork' };
      } catch (err) {
        return { ok: false, error: `OpenCode could not fork: ${err instanceof Error ? err.message : String(err)}` };
      }
    },

    async archiveSession(session) {
      try {
        await client.request('PATCH', `/api/session/${encodeURIComponent(session.nativeId)}`, { archived: true });
        return { ok: true, method: 'OpenCode archive' };
      } catch {
        return null;
      }
    },

    activeHostTurns() {
      return running.size;
    },

    async restartHosts() {
      if (running.size > 0) return [];
      if (!(await client.isUp())) return [];
      const ok = await client.restartService();
      return ok ? ['the OpenCode server'] : [];
    },

    shutdown() {
      client.close();
    },
  };

  async function sendPrompt(
    session: UnifiedSession,
    prompt: string,
    attachments: ImageAttachment[] | undefined,
    ctx: DispatchContext,
    delivery: 'steer' | 'queue'
  ): Promise<SendMessageResult> {
    const down = await ensureServer();
    if (down) return { ok: false, error: down };
    const runId = crypto.randomBytes(6).toString('hex');
    const files = (attachments ?? []).map((a) => ({ uri: `file://${a.path}`, name: a.name || path.basename(a.path) }));
    const body: Record<string, unknown> = { text: prompt, delivery };
    if (files.length) body.files = files;
    const wasRunning = running.has(session.nativeId);
    if (!tracked.has(session.nativeId)) {
      tracked.set(session.nativeId, {
        runId,
        emit: ctx.emitStream,
        onDone: () => {
          ctx.triggerRefresh(300);
          ctx.triggerRefresh(1500);
        },
      });
      if (!wasRunning) ctx.emitStream({ sessionId: session.id, runId, kind: 'start' });
    }
    try {
      await client.request('POST', `/api/session/${encodeURIComponent(session.nativeId)}/prompt`, body, 20_000);
      ctx.triggerRefresh(300);
      return {
        ok: true,
        runId,
        dispatchedVia: wasRunning
          ? delivery === 'queue'
            ? 'OpenCode inbox: queued until this run finishes'
            : 'OpenCode inbox: steer into the running turn'
          : 'OpenCode server prompt',
      };
    } catch (err) {
      const run = tracked.get(session.nativeId);
      if (run && run.runId === runId) {
        tracked.delete(session.nativeId);
        ctx.emitStream({ sessionId: session.id, runId, kind: 'done' });
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

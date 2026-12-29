import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AbortRunResult,
  HarnessDetection,
  ImageAttachment,
  LiveActivityState,
  QueuedMessageItem,
  SendMessageResult,
  SessionTranscriptResult,
  StartSessionRequest,
  StreamEvent,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { parseCodexDirectiveBlocks } from '../../shared/codexDirectives';
import {
  CodexAppServerClient,
  isCodexTurnInProgressStatus,
} from '../services/codexAppServerClient';
import { getMediaSnapshotCache } from '../services/mediaSnapshotCache';
import { RemoteCodexHosts } from '../services/remoteCodex';
import { querySqliteReadOnly } from '../utils/sqlite';
import {
  CODEX_EFFORTS,
  CODEX_PERMISSION_MODES,
  invalid,
  normalizeCodexPermissionMode,
  normalizeEffort,
  resultsFor,
} from './sessionConfig';
import { readProgressiveJsonlTail } from '../utils/tailReader';
import { computeCodexSessionStats } from '../utils/sessionStats';
import {
  cleanTextPreview,
  getBinaryVersionCached,
  normalizeTimestamp,
  projectNameFromCwd,
  resolveCodexBinary,
  type ProcessRow,
} from '../utils/system';
import {
  createUniqueIdGenerator,
  extractAttachedImagesFromText,
  type DaemonControlAction,
  type DispatchContext,
  type HarnessDriver,
  type HarnessWatchSpec,
} from './types';
import { readJsonFileCached } from '../utils/jsonFileCache';

const execFileAsync = promisify(execFile);

const CODEX_DIR = path.join(os.homedir(), '.codex');
const STATE_DB = path.join(CODEX_DIR, 'state_5.sqlite');
const HISTORY_DB = path.join(CODEX_DIR, 'thread_history_1.sqlite');
const QUEUE_DB = path.join(CODEX_DIR, 'queue_1.sqlite');
const CODEX_DAEMON_SOCK = path.join(CODEX_DIR, 'app-server-control', 'app-server-control.sock');

function hasCodexDaemonSocket(): boolean {
  try {
    return fs.existsSync(CODEX_DAEMON_SOCK);
  } catch {
    return false;
  }
}

interface CodexThreadRow {
  id: string;
  rollout_path: string | null;
  created_at: number | null;
  updated_at: number | null;
  created_at_ms: number | null;
  updated_at_ms: number | null;
  source: string | null;
  originator: string | null;
  cwd: string | null;
  title: string | null;
  name: string | null;
  preview: string | null;
  first_user_message: string | null;
  model: string | null;
  reasoning_effort: string | null;
  git_branch: string | null;
  archived: number | null;
  is_pinned: number | null;
  tokens_used: number | null;
  project_id: string | null;
  thread_section_id: string | null;
}

interface CodexProjectRow {
  id: string;
  name: string | null;
}

interface CodexSectionRow {
  id: string;
  name: string | null;
}

interface CodexRemoteRow {
  server_name: string | null;
  remote_control_enabled: number | null;
}

interface CodexItemRow {
  turn_id: string;
  item_id: string;
  item_type: string;
  item_json: string;
  raw_len?: number;
  created_at_ms: number | null;
  rollout_ordinal: number;
}

let cachedCodexVersion: string | null | undefined;

export interface CodexRolloutActivity {
  working: boolean;
  mtimeMs: number;
  /** Timestamp (ms) of the newest real conversational/turn event in the rollout, or 0 if none found. */
  lastMessageMs?: number;
  activeTurnId?: string;
  sawTerminalEvent: boolean;
}

const ROLLOUT_SCAN_WINDOWS = [65_536, 262_144, 1_048_576, 4_194_304];
const CODEX_LAST_MSG_WINDOWS = [32_768, 262_144, 1_048_576, 4_194_304];
const codexLastMsgTsCache = new Map<string, { size: number; mtimeMs: number; lastMessageMs: number }>();

export function isRealCodexConversationEvent(parsed: Record<string, unknown>): boolean {
  const outerType = typeof parsed.type === 'string' ? parsed.type : '';
  const payload =
    parsed.payload && typeof parsed.payload === 'object'
      ? (parsed.payload as Record<string, unknown>)
      : null;
  const payloadType = typeof payload?.type === 'string' ? payload.type : '';

  if (outerType === 'response_item') {
    if (payloadType === 'message') {
      const role = typeof payload?.role === 'string' ? payload.role : '';
      return role === 'user' || role === 'assistant';
    }
    return (
      payloadType === 'function_call' ||
      payloadType === 'custom_tool_call' ||
      payloadType === 'function_call_output' ||
      payloadType === 'custom_tool_call_output'
    );
  }
  if (outerType === 'event_msg') {
    return (
      payloadType === 'user_message' ||
      payloadType === 'agent_message' ||
      payloadType === 'task_started' ||
      payloadType === 'task_complete' ||
      payloadType === 'turn_aborted'
    );
  }
  return false;
}

/**
 * Finds the timestamp (ms) of the newest real conversational or turn event in a Codex
 * rollout `.jsonl`, ignoring file-mtime touches and non-conversational metadata lines
 * (`session_meta`, `thread_settings_applied`, `token_count`, etc.) so idle threads do not
 * falsely jump to Recent/Active/Unread when their rollout file is touched or migrated.
 */
export function readLastCodexMessageMs(rolloutPath: string, preStat?: fs.Stats): number {
  let st: fs.Stats;
  try {
    st = preStat ?? fs.statSync(rolloutPath);
  } catch {
    return 0;
  }
  const cached = codexLastMsgTsCache.get(rolloutPath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.lastMessageMs;
  }

  let found = 0;
  let fd: number | null = null;
  try {
    fd = fs.openSync(rolloutPath, 'r');
    for (const win of CODEX_LAST_MSG_WINDOWS) {
      const readLen = Math.min(st.size, win);
      if (readLen <= 0) break;
      const offset = st.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
      const startIdx = offset > 0 ? 1 : 0;
      for (let i = lines.length - 1; i >= startIdx; i--) {
        const line = lines[i];
        if (!line || (!line.includes('"response_item"') && !line.includes('"event_msg"'))) {
          continue;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!isRealCodexConversationEvent(parsed)) continue;
        const ts = normalizeTimestamp(parsed.timestamp as string | number | undefined);
        if (ts > 0) {
          found = ts;
          break;
        }
      }
      if (found > 0 || readLen >= st.size) break;
    }
  } catch {
    // ignore unreadable rollout
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  if (codexLastMsgTsCache.size > 400) codexLastMsgTsCache.clear();
  codexLastMsgTsCache.set(rolloutPath, { size: st.size, mtimeMs: st.mtimeMs, lastMessageMs: found });
  return found;
}

/**
 * Resolves a Codex thread's true activity timestamp: prefers the last real conversational/turn
 * event recorded in its rollout over raw file mtime (which Codex can bump on migration/fsync)
 * and over metadata-only DB `updated_at` writes.
 */
export function resolveCodexUpdatedAt(dbUpdatedAt: number, rolloutLastMessageMs: number): number {
  if (rolloutLastMessageMs > 0) return rolloutLastMessageMs;
  return dbUpdatedAt;
}

export function inspectCodexRolloutActivity(
  rolloutPath: string | undefined,
  codexAlive: boolean,
  now = Date.now()
): CodexRolloutActivity {
  if (!rolloutPath) return { working: false, mtimeMs: 0, lastMessageMs: 0, sawTerminalEvent: false };
  let st: fs.Stats;
  try {
    st = fs.statSync(rolloutPath);
  } catch {
    return { working: false, mtimeMs: 0, lastMessageMs: 0, sawTerminalEvent: false };
  }

  const lastMessageMs = readLastCodexMessageMs(rolloutPath, st);
  const ageMs = now - st.mtimeMs;
  if (ageMs > 30 * 60 * 1000) {
    return { working: false, mtimeMs: st.mtimeMs, lastMessageMs, sawTerminalEvent: false };
  }

  try {
    const fd = fs.openSync(rolloutPath, 'r');
    try {
      let started = false;
      let activeTurnId: string | undefined;
      let sawBoundaryEvent = false;
      let sawTerminalEvent = false;
      let pendingCalls = 0;
      let scannedEntireRollout = false;

      for (const windowBytes of ROLLOUT_SCAN_WINDOWS) {
        const readLen = Math.min(st.size, windowBytes);
        scannedEntireRollout = readLen >= st.size;
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
        const tail = buf.subarray(0, bytesRead).toString('utf8');
        const lines = tail.split('\n');
        const startIdx = st.size > readLen ? 1 : 0;

        started = false;
        activeTurnId = undefined;
        sawBoundaryEvent = false;
        sawTerminalEvent = false;
        pendingCalls = 0;
        const openCallIds = new Set<string>();

        for (let i = startIdx; i < lines.length; i++) {
          const line = lines[i];
          if (!line.trim()) continue;
          const maybeRelevant =
            line.includes('"task_started"') ||
            line.includes('"task_complete"') ||
            line.includes('"turn_aborted"') ||
            line.includes('"function_call"') ||
            line.includes('"custom_tool_call"') ||
            line.includes('"function_call_output"') ||
            line.includes('"custom_tool_call_output"');
          if (!maybeRelevant) continue;

          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const outerType = typeof parsed.type === 'string' ? parsed.type : '';
          const payload =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as Record<string, unknown>)
              : null;
          const payloadType = typeof payload?.type === 'string' ? payload.type : '';

          if (outerType === 'event_msg' && payloadType === 'task_started') {
            started = true;
            sawBoundaryEvent = true;
            sawTerminalEvent = false;
            activeTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id : undefined;
            openCallIds.clear();
            pendingCalls = 0;
          } else if (
            outerType === 'event_msg' &&
            (payloadType === 'task_complete' || payloadType === 'turn_aborted')
          ) {
            started = false;
            activeTurnId = undefined;
            sawBoundaryEvent = true;
            sawTerminalEvent = true;
            openCallIds.clear();
            pendingCalls = 0;
          } else if (
            outerType === 'response_item' &&
            (payloadType === 'function_call' || payloadType === 'custom_tool_call')
          ) {
            const cid = typeof payload?.call_id === 'string' ? payload.call_id : '';
            if (cid) openCallIds.add(cid);
            else pendingCalls++;
          } else if (
            outerType === 'response_item' &&
            (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output')
          ) {
            const cid = typeof payload?.call_id === 'string' ? payload.call_id : '';
            if (cid) openCallIds.delete(cid);
            else pendingCalls = Math.max(0, pendingCalls - 1);
          }
        }

        pendingCalls += openCallIds.size;
        if (sawBoundaryEvent || readLen >= st.size) {
          break;
        }
      }

      const maxActiveAge = codexAlive ? 20 * 60 * 1000 : 2 * 60 * 1000;
      const working = sawTerminalEvent
        ? false
        : ((started || pendingCalls > 0) && ageMs < maxActiveAge) ||
          // A fresh file is not itself a turn. A metadata-only rollout (e.g. thread/start
          // or thread_settings_applied) is idle. Only use the recency fallback if the turn
          // boundary could plausibly have been outside our bounded tail window.
          (!sawBoundaryEvent && !scannedEntireRollout && codexAlive && ageMs < 90_000);

      return { working, mtimeMs: st.mtimeMs, lastMessageMs, activeTurnId, sawTerminalEvent };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { working: false, mtimeMs: st.mtimeMs, lastMessageMs, sawTerminalEvent: false };
  }
}

/**
 * Unifies Codex working state across the managed app-server daemon and the
 * on-disk rollout file.
 *
 * Crucially, when Codex Desktop owns a thread in its private stdio app-server,
 * the shared managed daemon sees `notLoaded` and projects an in-flight turn as
 * `status: "interrupted"` in `thread/turns/list`. Checking the rollout's latest
 * boundary event prevents `isWorking` from thrashing to `false` mid-turn.
 */
export function resolveCodexWorkingState(input: {
  ownActiveTurn: boolean;
  foreignActiveTurn: boolean;
  daemonTurns: Array<Record<string, unknown>>;
  rolloutActivity: CodexRolloutActivity;
}): boolean {
  if (input.ownActiveTurn || input.foreignActiveTurn) return true;
  if (input.daemonTurns.some((t) => isCodexTurnInProgressStatus(t.status))) {
    return true;
  }
  if (!input.rolloutActivity.working) return false;

  const rolloutTurnId = input.rolloutActivity.activeTurnId;
  if (rolloutTurnId) {
    const matched = input.daemonTurns.find((t) => t.id === rolloutTurnId);
    const status = String(matched?.status ?? '').toLowerCase();
    if (status === 'completed' || status === 'failed') {
      return false;
    }
  }
  return true;
}

export interface StartedCodexEffort {
  effort: string;
  startedAt: number;
}

const STARTED_EFFORT_GRACE_MS = 5_000;

function codexThreadVisibility(columns: { name: string }[], showArchived: boolean, keepEmptyIds: readonly string[]) {
  const clauses: string[] = [];
  if (!showArchived) clauses.push('COALESCE(archived, 0) = 0');
  // A modern Codex state DB explicitly records whether any user event occurred. Don't let
  // unused thread/start records consume real conversation slots. Keep named/pinned/child
  // threads, attachment-only interactions, archived history, and explicitly launched drafts.
  if (columns.some((c) => c.name === 'has_user_event')) {
    const visible = [
      'COALESCE(has_user_event, 0) <> 0',
      ...['name', 'title', 'preview', 'first_user_message'].map((c) => `TRIM(COALESCE(${c}, '')) <> ''`),
      'COALESCE(is_pinned, 0) <> 0',
      "source LIKE '%subagent%'",
    ];
    if (showArchived) visible.push('COALESCE(archived, 0) <> 0');
    if (keepEmptyIds.length) visible.push(`id IN (${keepEmptyIds.map(() => '?').join(',')})`);
    clauses.push(`(${visible.join(' OR ')})`);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params: columns.some((c) => c.name === 'has_user_event') ? [...keepEmptyIds] : [],
  };
}

export async function queryCodexThreadRows(
  stateDb: string,
  maxSessions: number,
  showArchived: boolean,
  keepEmptyIds: readonly string[] = []
): Promise<CodexThreadRow[]> {
  const cols = await querySqliteReadOnly<{ name: string }>(
    stateDb,
    'PRAGMA table_info(threads)'
  );
  const hasReasoningEffort = cols.some((c) => c.name === 'reasoning_effort');
  const effortCol = hasReasoningEffort ? 'reasoning_effort' : 'NULL AS reasoning_effort';
  const visibility = codexThreadVisibility(cols, showArchived, keepEmptyIds);
  return querySqliteReadOnly<CodexThreadRow>(
    stateDb,
    `SELECT id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms,
            source, originator, cwd, title, name, preview, first_user_message,
            model, ${effortCol}, git_branch, archived, is_pinned, tokens_used, project_id, thread_section_id
     FROM threads
     ${visibility.where}
     ORDER BY COALESCE(updated_at_ms, updated_at * 1000, created_at * 1000) DESC
     LIMIT ?`,
    [...visibility.params, maxSessions]
  );
}

export function resolveCodexThreadEffort(
  threadId: string,
  dbEffortRaw: string | null | undefined,
  startedEfforts?: Map<string, StartedCodexEffort>,
  now = Date.now()
): string | undefined {
  const dbEffort = dbEffortRaw?.trim().toLowerCase() || undefined;
  const started = startedEfforts?.get(threadId);
  if (started) {
    if (dbEffort === started.effort) {
      startedEfforts?.delete(threadId);
      return dbEffort;
    }
    if (now - started.startedAt <= STARTED_EFFORT_GRACE_MS) {
      return started.effort;
    }
    startedEfforts?.delete(threadId);
  }
  return dbEffort;
}

export async function detectCodex(
  processes: ProcessRow[],
  maxSessions: number,
  showArchived: boolean,
  startedEfforts?: Map<string, StartedCodexEffort>,
  explicitlyStartedThreads?: ReadonlySet<string>
): Promise<{ detection: HarnessDetection; sessions: UnifiedSession[] }> {
  const binPath = await resolveCodexBinary();
  cachedCodexVersion = await getBinaryVersionCached(binPath);

  const codexProcs = processes.filter(
    (p) =>
      p.args.includes('/codex') ||
      p.args.includes('codex-desktop') ||
      p.comm === 'codex'
  );
  const desktopRunning = codexProcs.some((p) => p.args.includes('codex-desktop'));
  const daemonRunning = codexProcs.some(
    (p) => p.args.includes('app-server') || p.args.includes('remote-control')
  );

  const remoteRows = await querySqliteReadOnly<CodexRemoteRow>(
    STATE_DB,
    'SELECT server_name, remote_control_enabled FROM remote_control_enrollments'
  );
  const remoteControlEnabled = remoteRows.some((r) => Boolean(r.remote_control_enabled));

  const projectRows = await querySqliteReadOnly<{
    id: string;
    name: string | null;
    position: number | null;
  }>(STATE_DB, 'SELECT id, name, position FROM projects');
  const projectMap = new Map<string, { name: string; order: number }>();
  for (const p of projectRows) {
    if (p.id && p.name) {
      projectMap.set(p.id, { name: p.name, order: 20 + Number(p.position ?? 50) });
    }
  }

  const projectRootRows = await querySqliteReadOnly<{
    project_id: string;
    path: string;
  }>(STATE_DB, 'SELECT project_id, path FROM project_roots');
  const rootToProject = projectRootRows
    .filter((r) => r.path && projectMap.has(r.project_id))
    .sort((a, b) => b.path.length - a.path.length);

  const sectionRows = await querySqliteReadOnly<CodexSectionRow>(
    STATE_DB,
    'SELECT id, name FROM thread_sections'
  );
  const sectionMap = new Map<string, { name: string; order: number }>();
  sectionRows.forEach((sec, idx) => {
    if (sec.id && sec.name) {
      sectionMap.set(sec.id, {
        name: sec.name,
        order: sec.name === 'Pinned' ? 0 : 1 + idx,
      });
    }
  });

  // Also check ~/.codex/.codex-global-state.json for thread-project-assignments ({ projectKind, projectId })
  const globalProjAssignments = new Map<string, { name: string; order: number }>();
  const globalPinnedIds = new Set<string>();
  try {
    const gsPath = path.join(CODEX_DIR, '.codex-global-state.json');
    if (fs.existsSync(gsPath)) {
      // 4.8 MB and rarely changes; parsed once per file version (read-only below).
      const gs = readJsonFileCached<Record<string, unknown>>(gsPath);
      const pinnedArr = gs['pinned-thread-ids'];
      if (Array.isArray(pinnedArr)) {
        for (const id of pinnedArr) if (typeof id === 'string') globalPinnedIds.add(id);
      }
      const localProjs = (gs['local-projects'] ?? {}) as Record<string, { name?: string }>;
      const legacyByHost = (gs['app-server-project-id-by-legacy-project-id-by-host'] ?? {}) as Record<
        string,
        Record<string, string>
      >;
      const legacyMap = new Map<string, string>();
      for (const m of Object.values(legacyByHost)) {
        for (const [oldId, newId] of Object.entries(m || {})) {
          legacyMap.set(oldId, newId);
        }
      }
      const assigns = (gs['thread-project-assignments'] ?? {}) as Record<
        string,
        string | { projectId?: string }
      >;
      for (const [tid, rawVal] of Object.entries(assigns)) {
        const pid = typeof rawVal === 'string' ? rawVal : rawVal?.projectId;
        if (!pid) continue;
        const mappedId = legacyMap.get(pid) || pid;
        const fromSql = projectMap.get(mappedId);
        if (fromSql) {
          globalProjAssignments.set(tid, fromSql);
        } else if (localProjs[pid]?.name) {
          globalProjAssignments.set(tid, { name: localProjs[pid].name!, order: 60 });
        }
      }
    }
  } catch {
    // ignore
  }

  // Detect Codex spawned child subagent threads from thread_spawn_edges
  const edgeRows = await querySqliteReadOnly<{
    parent_thread_id: string;
    child_thread_id: string;
  }>(STATE_DB, 'SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges');
  const childToParent = new Map<string, string>();
  const subCountByParent = new Map<string, number>();
  for (const e of edgeRows) {
    if (e.child_thread_id && e.parent_thread_id) {
      childToParent.set(e.child_thread_id, e.parent_thread_id);
      subCountByParent.set(
        e.parent_thread_id,
        (subCountByParent.get(e.parent_thread_id) ?? 0) + 1
      );
    }
  }

  const queuedThreadRows = await querySqliteReadOnly<{ thread_id: string }>(QUEUE_DB, 'SELECT DISTINCT thread_id FROM queued_items');
  const keepEmptyIds = [...new Set([...(explicitlyStartedThreads ?? []), ...childToParent.keys(), ...queuedThreadRows.map((row) => row.thread_id)])];
  const cols = await querySqliteReadOnly<{ name: string }>(STATE_DB, 'PRAGMA table_info(threads)');
  const visibility = codexThreadVisibility(cols, false, keepEmptyIds);
  const countRows = await querySqliteReadOnly<{ cnt: number }>(
    STATE_DB,
    `SELECT count(*) as cnt FROM threads ${visibility.where}`,
    visibility.params
  );
  const totalCount = Number(countRows[0]?.cnt ?? 0);

  const rows = await queryCodexThreadRows(STATE_DB, maxSessions, showArchived, keepEmptyIds);

  const sessions: UnifiedSession[] = rows.map((row) => {
    const cwd = row.cwd || os.homedir();
    const updatedAt = normalizeTimestamp(row.updated_at_ms ?? row.updated_at ?? row.created_at);
    const createdAt = normalizeTimestamp(row.created_at_ms ?? row.created_at ?? updatedAt);
    const rawTitle = row.name || row.title || row.first_user_message || 'Codex Session';
    const title = cleanTextPreview(rawTitle, 90) || 'Codex Session';
    const preview = cleanTextPreview(row.preview || row.first_user_message || title, 140);
    const secInfo = row.thread_section_id ? sectionMap.get(row.thread_section_id) : undefined;
    const assignedProj =
      (row.project_id && projectMap.get(row.project_id)) ||
      globalProjAssignments.get(row.id) ||
      (() => {
        const homeDir = os.homedir();
        const match = rootToProject.find((r) =>
          r.path === homeDir
            ? false
            : cwd === r.path || cwd.startsWith(`${r.path}/`)
        );
        return match ? projectMap.get(match.project_id) : undefined;
      })();

    const projectName = assignedProj?.name || projectNameFromCwd(cwd);
    const chosenGroup = secInfo || assignedProj;
    const nativeSection = chosenGroup ? chosenGroup.name : 'Ungrouped';
    const nativeSectionOrder = chosenGroup ? chosenGroup.order : 9999;
    const codexAlive = desktopRunning || daemonRunning || codexProcs.length > 0;
    const rolloutActivity = inspectCodexRolloutActivity(row.rollout_path || undefined, codexAlive);
    const effectiveUpdatedAt = resolveCodexUpdatedAt(updatedAt, rolloutActivity.lastMessageMs ?? 0);
    const isWorking = !row.archived && rolloutActivity.working;
    const isLive =
      isWorking ||
      (codexAlive && Date.now() - effectiveUpdatedAt < 30 * 60 * 1000);

    const parentId = childToParent.get(row.id);
    const isSubagent = Boolean(parentId);
    const forkedFromId = isSubagent ? undefined : readCodexForkedFromId(row.rollout_path || undefined);
    const subCount = subCountByParent.get(row.id);

    return {
      id: `codex:${row.id}`,
      nativeId: row.id,
      harness: 'codex',
      harnessGroup: 'codex',
      title,
      preview,
      cwd,
      projectName,
      nativeSection,
      nativeSectionOrder,
      gitBranch: row.git_branch || undefined,
      model: row.model || undefined,
      reasoningEffort: resolveCodexThreadEffort(row.id, row.reasoning_effort, startedEfforts),
      status: row.archived ? 'archived' : isWorking ? 'running' : 'idle',
      isLive,
      isRemote: remoteControlEnabled,
      transcriptPath: row.rollout_path || undefined,
      createdAt,
      updatedAt: effectiveUpdatedAt,
      tokenCount: typeof row.tokens_used === 'number' ? row.tokens_used : undefined,
      pinned: Boolean(row.is_pinned) || globalPinnedIds.has(row.id) || secInfo?.name === 'Pinned',
      folderId: null,
      tags: isSubagent ? ['subagent'] : row.source ? [row.source] : [],
      hidden: false,
      dispatchMode: 'codex-resume',
      liveOwner: daemonRunning ? 'daemon' : undefined,
      isSubagent,
      parentSessionId: parentId ? `codex:${parentId}` : undefined,
      subagentCount: subCount,
      forkedFrom: forkedFromId ? { sessionId: `codex:${forkedFromId}`, title: '', at: createdAt } : undefined,
    };
  });

  const detection: HarnessDetection = {
    id: 'codex',
    name: 'OpenAI Codex',
    installed: Boolean(binPath) || fs.existsSync(STATE_DB),
    binaryPath: binPath,
    version: cachedCodexVersion,
    runningProcesses: codexProcs.length,
    desktopAppRunning: desktopRunning,
    daemonRunning,
    remoteControlEnabled,
    activeSessionCount: sessions.filter((s) => s.isLive).length,
    totalSessionCount: totalCount || sessions.length,
    capabilities: {
      canStartNew: Boolean(binPath),
      canResume: Boolean(binPath),
      canTmuxMirror: false,
      canControlDaemon: Boolean(binPath),
    },
    notes: desktopRunning
      ? 'Codex Desktop app + SQLite thread store detected'
      : 'Codex CLI & local SQLite thread store detected',
  };

  return { detection, sessions };
}

function parseCodexImageContentItem(
  obj: Record<string, unknown>
): Extract<UnifiedBlock, { type: 'image' }> | null {
  const t = String(obj.type || '');
  if (
    t !== 'localImage' &&
    t !== 'local_image' &&
    t !== 'image' &&
    t !== 'input_image'
  ) {
    return null;
  }

  const rawPath =
    typeof obj.path === 'string'
      ? obj.path
      : typeof obj.image_path === 'string'
        ? obj.image_path
        : '';
  const rawUrl =
    typeof obj.image_url === 'string'
      ? obj.image_url
      : typeof obj.url === 'string'
        ? obj.url
        : typeof obj.image_url === 'object' && obj.image_url !== null && typeof (obj.image_url as Record<string, unknown>).url === 'string'
          ? String((obj.image_url as Record<string, unknown>).url)
          : '';

  if (rawPath && rawPath.trim()) {
    const clean = rawPath.trim();
    return {
      type: 'image',
      path: clean,
      name: path.basename(clean),
    };
  }
  if (rawUrl && (rawUrl.startsWith('data:image/') || rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))) {
    if (rawUrl.length > 10_000_000) return null;
    return {
      type: 'image',
      path: '',
      dataUrl: rawUrl,
      name: 'Attached image',
    };
  }
  return null;
}

function extractCodexContentBlocks(content: unknown, fallbackText?: string): UnifiedBlock[] {
  const images: Array<Extract<UnifiedBlock, { type: 'image' }>> = [];
  const seenImages = new Set<string>();
  const textParts: string[] = [];

  const pushImage = (img: Extract<UnifiedBlock, { type: 'image' }>) => {
    const key = img.path || img.dataUrl || '';
    if (!key || seenImages.has(key)) return;
    seenImages.add(key);
    images.push(img);
  };

  if (Array.isArray(content)) {
    for (const c of content) {
      if (typeof c === 'string') {
        textParts.push(c);
        continue;
      }
      if (!c || typeof c !== 'object') continue;
      const obj = c as Record<string, unknown>;
      const img = parseCodexImageContentItem(obj);
      if (img) {
        pushImage(img);
        continue;
      }
      if (typeof obj.text === 'string') {
        textParts.push(obj.text);
      }
    }
  } else if (typeof content === 'string') {
    textParts.push(content);
  } else if (typeof fallbackText === 'string') {
    textParts.push(fallbackText);
  }

  const rawJoined = textParts.filter(Boolean).join('\n');
  const extracted = extractAttachedImagesFromText(rawJoined);
  for (const img of extracted.images) {
    pushImage(img);
  }

  // Strip Codex Desktop's redundant "# Files mentioned by the user" image-attachment preamble
  // when matching localImage entries were already extracted into visual thumbnails.
  let cleanText = extracted.text;
  if (images.length > 0 && cleanText.includes('Image attachment: true')) {
    cleanText = cleanText
      .replace(/^# Files mentioned by the user:\s*/gm, '')
      .replace(/^## [^\n]+?:\s*[^\n]+\nImage attachment: true\s*/gm, '')
      .trim();
  }

  const blocks: UnifiedBlock[] = [...images, ...extracted.videos];
  if (cleanText.trim()) {
    blocks.push({ type: 'text', text: cleanText });
  }
  return blocks;
}

function parseCodexItemToBlocks(itemType: string, raw: Record<string, unknown>): {
  role: 'user' | 'assistant' | 'system';
  blocks: UnifiedBlock[];
} {
  if (itemType === 'userMessage') {
    const blocks = extractCodexContentBlocks(
      raw.content,
      typeof raw.text === 'string' ? raw.text : undefined
    );
    return { role: 'user', blocks };
  }

  if (itemType === 'agentMessage') {
    const text = typeof raw.text === 'string' ? raw.text : '';
    if (!text.trim()) return { role: 'assistant', blocks: [] };
    return { role: 'assistant', blocks: parseCodexDirectiveBlocks(text) };
  }

  if (itemType === 'imageView') {
    const imgPath = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!imgPath) return { role: 'assistant', blocks: [] };
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'image',
          path: imgPath,
          name: path.basename(imgPath),
        },
      ],
    };
  }

  if (itemType === 'imageGeneration') {
    const savedPath = typeof raw.savedPath === 'string' ? raw.savedPath.trim() : '';
    const result = typeof raw.result === 'string' ? raw.result : '';
    if (savedPath && (fs.existsSync(savedPath) || !result)) {
      return {
        role: 'assistant',
        blocks: [
          {
            type: 'image',
            path: savedPath,
            name: path.basename(savedPath),
          },
        ],
      };
    }
    if (result && result.length <= 10_000_000) {
      return {
        role: 'assistant',
        blocks: [
          {
            type: 'image',
            path: savedPath,
            dataUrl: result.startsWith('data:') ? result : `data:image/png;base64,${result}`,
            name: savedPath ? path.basename(savedPath) : 'Generated image',
          },
        ],
      };
    }
    return { role: 'assistant', blocks: [] };
  }

  if (itemType === 'reasoning') {
    const summaryArr = Array.isArray(raw.summary) ? raw.summary : [];
    const contentArr = Array.isArray(raw.content) ? raw.content : [];
    const summary = summaryArr
      .map((s) => (typeof s === 'string' ? s : (s as Record<string, unknown>)?.text || ''))
      .filter(Boolean)
      .join('\n');
    const content = contentArr
      .map((s) => (typeof s === 'string' ? s : (s as Record<string, unknown>)?.text || ''))
      .filter(Boolean)
      .join('\n');
    const body = content || summary;
    if (!body.trim()) return { role: 'assistant', blocks: [] };
    return {
      role: 'assistant',
      blocks: [{ type: 'thinking', text: body, summary: summary || undefined }],
    };
  }

  if (itemType === 'commandExecution') {
    const command = typeof raw.command === 'string' ? raw.command : '(command)';
    const output =
      typeof raw.aggregatedOutput === 'string'
        ? raw.aggregatedOutput.slice(0, 6000)
        : undefined;
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'command',
          command,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
          output,
          exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : null,
          durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
          status: typeof raw.status === 'string' ? raw.status : undefined,
        },
      ],
    };
  }

  if (itemType === 'fileChange') {
    const rawChanges = Array.isArray(raw.changes) ? raw.changes : [];
    const changes = rawChanges.map((ch) => {
      const obj = (ch ?? {}) as Record<string, unknown>;
      const kindObj = obj.kind as Record<string, unknown> | string | undefined;
      const kind =
        typeof kindObj === 'string'
          ? kindObj
          : typeof kindObj?.type === 'string'
            ? kindObj.type
            : 'update';
      let diff: string | undefined;
      if (typeof obj.diff === 'string') {
        const rawDiff = obj.diff;
        if (
          rawDiff.length > 1024 &&
          !rawDiff.slice(0, 512).includes('\n') &&
          /^[A-Za-z0-9+/=\r\n]+$/.test(rawDiff.slice(0, 256))
        ) {
          diff = `[binary/base64 payload omitted (${Math.round(rawDiff.length / 1024)} KB)]`;
        } else {
          diff = rawDiff.slice(0, 4000);
        }
      }
      return {
        path: String(obj.path ?? 'unknown'),
        kind,
        diff,
      };
    });
    if (changes.length === 0) return { role: 'assistant', blocks: [] };
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'file_change',
          changes,
          status: typeof raw.status === 'string' ? raw.status : undefined,
        },
      ],
    };
  }

  if (itemType === 'mcpToolCall' || itemType === 'dynamicToolCall' || itemType === 'collabAgentToolCall') {
    const name = String(raw.tool || raw.name || itemType);
    const server = typeof raw.server === 'string' ? raw.server : undefined;
    const args =
      raw.arguments !== undefined
        ? typeof raw.arguments === 'string'
          ? raw.arguments.slice(0, 2000)
          : JSON.stringify(raw.arguments, null, 2).slice(0, 2000)
        : undefined;
    let output: string | undefined;
    if (raw.error) {
      output = typeof raw.error === 'string' ? raw.error.slice(0, 4000) : JSON.stringify(raw.error, null, 2).slice(0, 4000);
    } else if (raw.result !== undefined) {
      output =
        typeof raw.result === 'string'
          ? raw.result.slice(0, 4000)
          : JSON.stringify(raw.result, null, 2).slice(0, 4000);
    }
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'tool_call',
          name,
          server,
          args,
          output,
          status: typeof raw.status === 'string' ? raw.status : undefined,
          durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
        },
      ],
    };
  }

  if (itemType === 'webSearch') {
    const query = typeof raw.query === 'string' ? raw.query : '';
    const action = raw.action as Record<string, unknown> | undefined;
    const url = typeof action?.url === 'string' ? action.url : undefined;
    if (!query && !url) return { role: 'assistant', blocks: [] };
    return {
      role: 'assistant',
      blocks: [{ type: 'web_search', query: query || url || 'Web search', url }],
    };
  }

  if (itemType === 'contextCompaction') {
    return {
      role: 'system',
      blocks: [{ type: 'notice', title: 'Context compacted' }],
    };
  }

  if (itemType === 'subAgentActivity') {
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'notice',
          title: 'Subagent activity',
          detail: JSON.stringify(raw).slice(0, 300),
        },
      ],
    };
  }

  return { role: 'assistant', blocks: [] };
}

export interface CodexTranscriptDbPaths {
  historyDb: string;
  queueDb: string;
}

export async function getCodexTranscriptFingerprint(
  nativeId: string,
  rolloutPath: string | undefined,
  dbs: CodexTranscriptDbPaths = { historyDb: HISTORY_DB, queueDb: QUEUE_DB }
): Promise<string> {
  let rolloutPart = '0:0';
  if (rolloutPath) {
    try {
      const st = fs.statSync(rolloutPath);
      rolloutPart = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {
      // ignore
    }
  }

  let itemsPart = '0:0';
  if (fs.existsSync(dbs.historyDb)) {
    const statRows = await querySqliteReadOnly<{ cnt: number; maxOrd: number | null }>(
      dbs.historyDb,
      'SELECT COUNT(*) as cnt, MAX(rollout_ordinal) as maxOrd FROM thread_items WHERE thread_id = ?',
      [nativeId]
    );
    if (statRows[0]) {
      itemsPart = `${Number(statRows[0].cnt ?? 0)}:${Number(statRows[0].maxOrd ?? 0)}`;
    }
  }

  let queuePart = '0';
  if (fs.existsSync(dbs.queueDb)) {
    const qStat = await querySqliteReadOnly<{
      cnt: number;
      maxTs: number | null;
      maxUpdated: number | null;
    }>(
      dbs.queueDb,
      'SELECT COUNT(*) as cnt, MAX(created_at_ms) as maxTs, MAX(updated_at_ms) as maxUpdated FROM queued_items WHERE thread_id = ?',
      [nativeId]
    );
    if (qStat[0]) {
      queuePart = `${Number(qStat[0].cnt ?? 0)}:${Number(qStat[0].maxTs ?? 0)}:${Number(qStat[0].maxUpdated ?? 0)}`;
    }
  }

  return `codex:${itemsPart}|${rolloutPart}|${queuePart}`;
}

interface ParsedCodexItem {
  turnId: string;
  itemId: string;
  itemType: string;
  rolloutOrdinal: number;
  role: 'user' | 'assistant' | 'system';
  timestamp: number;
  blocks: UnifiedBlock[];
}

const MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE = 160;
const SQLITE_ITEM_TRUNCATE_BYTES = 16_384;
const SQLITE_ITEM_PREFIX_CHARS = 1_536;
const HEAVY_CODEX_TAIL_BYTES_THRESHOLD = 1_500_000; // 1.5 MB across tail 200 items
const HEAVY_CODEX_MIN_ITEMS_THRESHOLD = 800;

/**
 * Extracts key fields from a truncated SQLite `substr(item_json, 1, 1536)` prefix when an
 * oversized `thread_items` row (>16 KB, e.g. a 1.8 MB base64 `fileChange` blob) was clipped
 * inside SQLite without walking hundreds of overflow pages or running `json_extract()`.
 */
function extractJsonStringField(prefix: string, field: string): string | undefined {
  const re = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const m = re.exec(prefix);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

export function parseTruncatedCodexItem(
  itemType: string,
  prefix: string,
  rawLen: number
): { role: 'user' | 'assistant' | 'system'; blocks: UnifiedBlock[] } {
  const kb = Math.max(1, Math.round(rawLen / 1024));
  if (itemType === 'fileChange') {
    const filePath = extractJsonStringField(prefix, 'path') || 'file';
    const kindMatch = /"kind"\s*:\s*(?:\{\s*"type"\s*:\s*"([^"]+)"|"([^"]+)")/.exec(prefix);
    const kind = kindMatch?.[1] || kindMatch?.[2] || 'update';
    const status = extractJsonStringField(prefix, 'status');
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'file_change',
          changes: [{ path: filePath, kind, diff: `[large diff omitted (${kb} KB)]` }],
          status,
        },
      ],
    };
  }
  if (itemType === 'commandExecution') {
    const command = extractJsonStringField(prefix, 'command') || '(command)';
    const cwd = extractJsonStringField(prefix, 'cwd');
    const status = extractJsonStringField(prefix, 'status');
    const exitMatch = /"exitCode"\s*:\s*(-?\d+)/.exec(prefix);
    const exitCode = exitMatch ? Number(exitMatch[1]) : null;
    const output = extractJsonStringField(prefix, 'aggregatedOutput')?.slice(0, 1200) ||
      `[large command output omitted (${kb} KB)]`;
    return {
      role: 'assistant',
      blocks: [{ type: 'command', command, cwd, output, exitCode, status }],
    };
  }
  if (
    itemType === 'mcpToolCall' ||
    itemType === 'dynamicToolCall' ||
    itemType === 'collabAgentToolCall'
  ) {
    const name =
      extractJsonStringField(prefix, 'tool') ||
      extractJsonStringField(prefix, 'name') ||
      itemType;
    const server = extractJsonStringField(prefix, 'server');
    const status = extractJsonStringField(prefix, 'status');
    return {
      role: 'assistant',
      blocks: [
        {
          type: 'tool_call',
          name,
          server,
          output: `[large tool payload omitted (${kb} KB)]`,
          status,
        },
      ],
    };
  }
  if (itemType === 'agentMessage') {
    const text = extractJsonStringField(prefix, 'text') || prefix.slice(0, 1000);
    return { role: 'assistant', blocks: [{ type: 'text', text }] };
  }
  if (itemType === 'userMessage') {
    const text = extractJsonStringField(prefix, 'text') || prefix.slice(0, 1000);
    return { role: 'user', blocks: [{ type: 'text', text }] };
  }
  return { role: 'assistant', blocks: [] };
}

function isCodexToolLikeBlock(b: UnifiedBlock): boolean {
  return (
    b.type === 'command' ||
    b.type === 'tool_call' ||
    b.type === 'file_change' ||
    b.type === 'thinking' ||
    b.type === 'web_search'
  );
}

/**
 * Caps pathological mega-turns (hundreds or thousands of tool/file/reasoning blocks inside a
 * single assistant turn) while preserving 100% of prose `text`, `image`, `video`, `question`,
 * and `notice` blocks plus the most recent `MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE` tool steps.
 */
function capMegaTurnBlocks(messages: UnifiedMessage[]): void {
  const total = messages.length;
  for (let mIdx = 0; mIdx < total; mIdx++) {
    const msg = messages[mIdx];
    if (msg.role !== 'assistant' || msg.blocks.length <= MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE) {
      continue;
    }
    let toolCount = 0;
    for (const b of msg.blocks) {
      if (isCodexToolLikeBlock(b)) toolCount++;
    }
    if (toolCount <= MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE) continue;

    const toDrop = toolCount - MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE;
    let dropped = 0;
    const kept: UnifiedBlock[] = [];
    let insertedNotice = false;
    for (const b of msg.blocks) {
      if (isCodexToolLikeBlock(b) && dropped < toDrop) {
        if (!insertedNotice) {
          kept.push({
            type: 'notice',
            title: `${toDrop} earlier tool steps omitted`,
            detail: `Showing all replies plus the latest ${MAX_TOOL_BLOCKS_PER_ASSISTANT_MESSAGE} tool/reasoning steps in this turn`,
          });
          insertedNotice = true;
        }
        dropped++;
        continue;
      }
      kept.push(b);
    }
    msg.blocks = kept;
  }

  // Also trim bulky collapsed payloads on historical messages (older than the last 2) so
  // multi-hundred-MB research threads never bloat IPC or V8 heap.
  for (let mIdx = 0; mIdx < total - 2; mIdx++) {
    const msg = messages[mIdx];
    if (msg.role !== 'assistant') continue;
    for (let i = 0; i < msg.blocks.length; i++) {
      const b = msg.blocks[i];
      if (b.type === 'command' && b.output && b.output.length > 800) {
        msg.blocks[i] = { ...b, output: `${b.output.slice(0, 800)}…` };
      } else if (b.type === 'tool_call') {
        const nextArgs = b.args && b.args.length > 600 ? `${b.args.slice(0, 600)}…` : b.args;
        const nextOut = b.output && b.output.length > 800 ? `${b.output.slice(0, 800)}…` : b.output;
        if (nextArgs !== b.args || nextOut !== b.output) {
          msg.blocks[i] = { ...b, args: nextArgs, output: nextOut };
        }
      } else if (b.type === 'file_change') {
        const hasBigDiff = b.changes.some((c) => c.diff && c.diff.length > 600);
        if (hasBigDiff) {
          msg.blocks[i] = {
            ...b,
            changes: b.changes.map((c) =>
              c.diff && c.diff.length > 600 ? { ...c, diff: `${c.diff.slice(0, 600)}…` } : c
            ),
          };
        }
      }
    }
  }
}

function coalesceParsedCodexItems(itemsAsc: ParsedCodexItem[]): UnifiedMessage[] {
  const messages: UnifiedMessage[] = [];
  const uniqueId = createUniqueIdGenerator();

  let currentAssistant: UnifiedMessage | null = null;
  let lastUserImagePaths = new Set<string>();
  for (const r of itemsAsc) {
    if (r.blocks.length === 0) continue;
    if (r.role === 'user') {
      currentAssistant = null;
      lastUserImagePaths = new Set(
        r.blocks
          .filter((b): b is Extract<UnifiedBlock, { type: 'image' }> => b.type === 'image' && Boolean(b.path))
          .map((b) => b.path)
      );
      messages.push({
        id: uniqueId(r.itemId || `u-${r.rolloutOrdinal}`),
        role: 'user',
        timestamp: r.timestamp,
        blocks: r.blocks,
        harnessMeta: { turnId: r.turnId },
      });
    } else if (r.role === 'system') {
      currentAssistant = null;
      messages.push({
        id: uniqueId(r.itemId || `s-${r.rolloutOrdinal}`),
        role: 'system',
        timestamp: r.timestamp,
        blocks: r.blocks,
      });
    } else {
      // Avoid duplicating the user's own attached image when Codex immediately calls imageView on it
      const filteredBlocks =
        r.itemType === 'imageView'
          ? r.blocks.filter(
              (b) => !(b.type === 'image' && b.path && lastUserImagePaths.has(b.path))
            )
          : r.blocks;
      if (filteredBlocks.length === 0) continue;

      if (!currentAssistant || currentAssistant.harnessMeta?.turnId !== r.turnId) {
        currentAssistant = {
          id: uniqueId(r.itemId || `a-${r.rolloutOrdinal}`),
          role: 'assistant',
          timestamp: r.timestamp,
          blocks: [...filteredBlocks],
          harnessMeta: { turnId: r.turnId },
        };
        messages.push(currentAssistant);
      } else {
        currentAssistant.blocks.push(...filteredBlocks);
        currentAssistant.timestamp = r.timestamp;
      }
    }
  }
  capMegaTurnBlocks(messages);
  return messages;
}

export function coalesceCodexItemRows(rowsAsc: CodexItemRow[]): UnifiedMessage[] {
  const parsedItems: ParsedCodexItem[] = [];
  for (const r of rowsAsc) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(r.item_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const { role, blocks } = parseCodexItemToBlocks(r.item_type, parsed);
    if (blocks.length === 0) continue;
    parsedItems.push({
      turnId: r.turn_id,
      itemId: r.item_id,
      itemType: r.item_type,
      rolloutOrdinal: r.rollout_ordinal,
      role,
      timestamp: normalizeTimestamp(r.created_at_ms),
      blocks,
    });
  }
  return coalesceParsedCodexItems(parsedItems);
}

function parseCodexRolloutLines(lines: string[]): UnifiedMessage[] {
  const messages: UnifiedMessage[] = [];
  let currentAssistant: UnifiedMessage | null = null;
  let idx = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = normalizeTimestamp(obj.timestamp);
    if (obj.type === 'response_item') {
      const pl = (obj.payload ?? {}) as Record<string, unknown>;
      if (pl.type === 'message' && (pl.role === 'user' || pl.role === 'assistant')) {
        const rawBlocks = extractCodexContentBlocks(pl.content);
        const blocks =
          pl.role === 'assistant'
            ? rawBlocks.flatMap((b) =>
                b.type === 'text' ? parseCodexDirectiveBlocks(b.text) : [b]
              )
            : rawBlocks;
        if (blocks.length === 0) continue;
        if (pl.role === 'user') {
          currentAssistant = null;
          messages.push({
            id: `jsonl-u-${idx++}`,
            role: 'user',
            timestamp: ts,
            blocks,
          });
        } else {
          if (!currentAssistant) {
            currentAssistant = {
              id: `jsonl-a-${idx++}`,
              role: 'assistant',
              timestamp: ts,
              blocks: [...blocks],
            };
            messages.push(currentAssistant);
          } else {
            currentAssistant.blocks.push(...blocks);
          }
        }
      } else if (pl.type === 'function_call' || pl.type === 'custom_tool_call') {
        const blk: UnifiedBlock = {
          type: 'tool_call',
          name: String(pl.name || pl.type),
          args: String(pl.arguments ?? pl.input ?? '').slice(0, 4000),
        };
        if (!currentAssistant) {
          currentAssistant = {
            id: `jsonl-a-${idx++}`,
            role: 'assistant',
            timestamp: ts,
            blocks: [blk],
          };
          messages.push(currentAssistant);
        } else {
          currentAssistant.blocks.push(blk);
        }
      }
    }
  }
  return messages;
}

export function parseCodexQueuedPayload(payloadJson: string): {
  text: string;
  attachments?: ImageAttachment[];
} {
  const texts: string[] = [];
  const attachments: ImageAttachment[] = [];

  const collectParts = (items: unknown[]) => {
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const t = String(item.type || '');
      if (typeof item.text === 'string' && item.text.trim()) {
        texts.push(item.text.trim());
      } else if (
        t === 'localImage' ||
        t === 'local_image' ||
        t === 'image' ||
        t === 'input_image'
      ) {
        const imgPath =
          typeof item.path === 'string'
            ? item.path
            : typeof item.image_path === 'string'
              ? item.image_path
              : '';
        if (imgPath && path.isAbsolute(imgPath)) {
          attachments.push({
            id: `codex-q-att-${attachments.length + 1}`,
            name: path.basename(imgPath),
            path: imgPath,
            mimeType: typeof item.mime_type === 'string' ? item.mime_type : 'image/png',
          });
          continue;
        }
        const rawUrl =
          typeof item.url === 'string'
            ? item.url
            : typeof item.image_url === 'string'
              ? item.image_url
              : typeof item.image_url === 'object' &&
                  item.image_url !== null &&
                  typeof (item.image_url as Record<string, unknown>).url === 'string'
                ? String((item.image_url as Record<string, unknown>).url)
                : '';
        if (rawUrl.startsWith('data:image/')) {
          const saved = getMediaSnapshotCache().saveDataUrlBlob(rawUrl);
          if (saved) {
            attachments.push({
              id: `codex-q-att-${attachments.length + 1}`,
              name: saved.name,
              path: saved.path,
              mimeType: saved.mimeType,
            });
          }
        }
      }
    }
  };

  try {
    const p = JSON.parse(payloadJson) as Record<string, unknown>;
    const userInput = (p.UserInput ?? p.user_input) as Record<string, unknown> | undefined;
    if (userInput && typeof userInput === 'object') {
      if (Array.isArray(userInput.items)) {
        collectParts(userInput.items);
      } else if (Array.isArray(userInput.content)) {
        collectParts(userInput.content);
      } else if (typeof userInput.text === 'string') {
        texts.push(userInput.text.trim());
      }
    } else if (typeof p.text === 'string') {
      texts.push(p.text.trim());
    } else if (typeof p.prompt === 'string') {
      texts.push(p.prompt.trim());
    } else if (typeof p.message === 'string') {
      texts.push(p.message.trim());
    } else if (Array.isArray(p.input)) {
      collectParts(p.input);
    } else if (Array.isArray(p.content)) {
      collectParts(p.content);
    } else {
      texts.push(payloadJson.slice(0, 300).trim());
    }
  } catch {
    texts.push(payloadJson.slice(0, 300).trim());
  }

  return {
    text: texts.filter(Boolean).join('\n').trim(),
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

export async function loadCodexTranscriptFromPaths(
  nativeId: string,
  rolloutPath: string | undefined,
  limit = 120,
  dbs: CodexTranscriptDbPaths = { historyDb: HISTORY_DB, queueDb: QUEUE_DB }
): Promise<SessionTranscriptResult> {
  const sessionId = `codex:${nativeId}`;
  let sourceMtimeMs = Date.now();
  try {
    const dbMtime = fs.existsSync(dbs.historyDb) ? fs.statSync(dbs.historyDb).mtimeMs : 0;
    const walPath = `${dbs.historyDb}-wal`;
    const walMtime = fs.existsSync(walPath) ? fs.statSync(walPath).mtimeMs : 0;
    const queueMtime = fs.existsSync(dbs.queueDb) ? fs.statSync(dbs.queueDb).mtimeMs : 0;
    const queueWalPath = `${dbs.queueDb}-wal`;
    const queueWalMtime = fs.existsSync(queueWalPath) ? fs.statSync(queueWalPath).mtimeMs : 0;
    const rolloutMtime =
      rolloutPath && fs.existsSync(rolloutPath) ? fs.statSync(rolloutPath).mtimeMs : 0;
    sourceMtimeMs = Math.max(dbMtime, walMtime, queueMtime, queueWalMtime, rolloutMtime) || Date.now();
  } catch {
    // ignore stat errors
  }

  // Check if Codex rollout has an active in-flight turn (task_started without task_complete)
  const codexTurnActive = inspectCodexRolloutActivity(rolloutPath, true).working;

  // Primary: projected thread_items in thread_history_1.sqlite using idx_thread_items_page
  // (fetches ONLY tail rows via ORDER BY rollout_ordinal DESC LIMIT ? instead of scanning 20k+ rows!)
  let messages: UnifiedMessage[] = [];
  let truncated = false;
  let totalItemCount = 0;
  let fetchedItemCount = 0;

  // Fast substr-only projection: SQLite reads only the first 1.5 KB of oversized rows (>16 KB)
  // instead of walking hundreds of overflow pages for `json_extract()` (~7ms vs ~300ms on 430 MB).
  const BOUNDED_THREAD_ITEMS_PROJECTION = `
  turn_id,
  item_id,
  item_type,
  CASE
    WHEN length(item_json) > ${SQLITE_ITEM_TRUNCATE_BYTES}
         AND item_type IN ('fileChange', 'commandExecution', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall')
    THEN substr(item_json, 1, ${SQLITE_ITEM_PREFIX_CHARS})
    ELSE item_json
  END AS item_json,
  length(item_json) AS raw_len,
  created_at_ms,
  rollout_ordinal
`;

  if (fs.existsSync(dbs.historyDb)) {
    const countRows = await querySqliteReadOnly<{ cnt: number }>(
      dbs.historyDb,
      'SELECT COUNT(*) as cnt FROM thread_items WHERE thread_id = ?',
      [nativeId]
    );
    totalItemCount = Number(countRows[0]?.cnt ?? 0);

    if (totalItemCount > 0) {
      // Page in bounded 500-row chunks using keyset pagination on rollout_ordinal DESC and
      // parse-and-discard raw JSON immediately so multi-hundred-MB threads stay <15 MB RAM.
      const pageSize = 500;
      const maxRowBudget = Math.min(totalItemCount, 25_000);
      const parsedDesc: ParsedCodexItem[] = [];
      let beforeOrdinal: number | null = null;
      let coalescedAtItems = 0;

      while (fetchedItemCount < maxRowBudget) {
        const descRows: CodexItemRow[] =
          beforeOrdinal === null
            ? await querySqliteReadOnly<CodexItemRow>(
                dbs.historyDb,
                `SELECT ${BOUNDED_THREAD_ITEMS_PROJECTION}
                 FROM thread_items
                 WHERE thread_id = ?
                 ORDER BY rollout_ordinal DESC
                 LIMIT ?`,
                [nativeId, pageSize]
              )
            : await querySqliteReadOnly<CodexItemRow>(
                dbs.historyDb,
                `SELECT ${BOUNDED_THREAD_ITEMS_PROJECTION}
                 FROM thread_items
                 WHERE thread_id = ? AND rollout_ordinal < ?
                 ORDER BY rollout_ordinal DESC
                 LIMIT ?`,
                [nativeId, beforeOrdinal, pageSize]
              );
        if (descRows.length === 0) break;
        fetchedItemCount += descRows.length;
        beforeOrdinal = descRows[descRows.length - 1].rollout_ordinal;

        for (const r of descRows) {
          let role: 'user' | 'assistant' | 'system';
          let blocks: UnifiedBlock[];
          if (typeof r.raw_len === 'number' && r.raw_len > SQLITE_ITEM_TRUNCATE_BYTES && r.item_json.length <= SQLITE_ITEM_PREFIX_CHARS) {
            ({ role, blocks } = parseTruncatedCodexItem(r.item_type, r.item_json, r.raw_len));
          } else {
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(r.item_json) as Record<string, unknown>;
            } catch {
              continue;
            }
            ({ role, blocks } = parseCodexItemToBlocks(r.item_type, parsed));
          }
          if (blocks.length === 0) continue;
          parsedDesc.push({
            turnId: r.turn_id,
            itemId: r.item_id,
            itemType: r.item_type,
            rolloutOrdinal: r.rollout_ordinal,
            role,
            timestamp: normalizeTimestamp(r.created_at_ms),
            blocks,
          });
        }

        const reachedStart = descRows.length < pageSize || fetchedItemCount >= totalItemCount;
        if (reachedStart) break;
        if (estimateCoalescedMessageCountParsedDesc(parsedDesc) > limit) {
          messages = coalesceParsedCodexItems(parsedDesc.slice().reverse());
          coalescedAtItems = parsedDesc.length;
          if (messages.length > limit) break;
        }
      }

      if (parsedDesc.length > coalescedAtItems) {
        messages = coalesceParsedCodexItems(parsedDesc.slice().reverse());
      }
      truncated = fetchedItemCount < totalItemCount;
    }
  }

  if (messages.length === 0 && rolloutPath && fs.existsSync(rolloutPath)) {
    // Fallback: progressive tail read of raw rollout JSONL (safe for 190MB+ files)
    const initialBytes = Math.max(768 * 1024, limit * 24 * 1024);
    const outcome = readProgressiveJsonlTail(
      rolloutPath,
      (lines) => parseCodexRolloutLines(lines),
      (parsed) => parsed.length >= limit,
      { initialBytes }
    );
    if (outcome) {
      messages = outcome.parsed;
      truncated = outcome.truncated;
      if (truncated && outcome.bytesRead > 0) {
        totalItemCount = Math.max(
          messages.length + 1,
          Math.round(messages.length * (outcome.fileSize / outcome.bytesRead))
        );
        fetchedItemCount = messages.length;
      }
    }
  }

  // Read any native Codex queued items from ~/.codex/queue_1.sqlite
  const nativeQueued: QueuedMessageItem[] = [];
  if (fs.existsSync(dbs.queueDb)) {
    try {
      const qRows = await querySqliteReadOnly<{
        id: string;
        payload_json: string;
        created_at_ms: number;
      }>(
        dbs.queueDb,
        `SELECT id, payload_json, created_at_ms
         FROM queued_items
         WHERE thread_id = ?
         ORDER BY queue_order ASC`,
        [nativeId]
      );
      for (const qr of qRows) {
        const parsed = parseCodexQueuedPayload(qr.payload_json);
        if (parsed.text || (parsed.attachments && parsed.attachments.length > 0)) {
          nativeQueued.push({
            id: `codex-q-${qr.id}`,
            text: parsed.text,
            attachments: parsed.attachments,
            createdAt: normalizeTimestamp(qr.created_at_ms),
            source: 'native',
          });
        }
      }
    } catch {
      // ignore queue read errors
    }
  }

  const liveActivity: LiveActivityState = {
    isWorking: codexTurnActive,
    focus: codexTurnActive ? 'Codex turn in progress' : undefined,
    queuedMessages: nativeQueued.length > 0 ? nativeQueued : undefined,
    lastEventAt: sourceMtimeMs,
  };

  const sliced = messages.length > limit ? messages.slice(messages.length - limit) : messages;
  let totalCount = messages.length;
  if (truncated) {
    const ratio = fetchedItemCount > 0 ? totalItemCount / fetchedItemCount : 2;
    totalCount = Math.max(messages.length + 1, Math.round(messages.length * ratio));
  }
  let stats = undefined;
  if (rolloutPath && fs.existsSync(rolloutPath)) {
    try {
      const st = fs.statSync(rolloutPath);
      const readBytes = Math.min(st.size, 262_144);
      if (readBytes > 0) {
        const fd = fs.openSync(rolloutPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(readBytes);
          const n = fs.readSync(fd, buf, 0, readBytes, Math.max(0, st.size - readBytes));
          stats = computeCodexSessionStats(buf.subarray(0, n).toString('utf8').split('\n'));
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // ignore rollout stats read errors
    }
  }

  return {
    sessionId,
    messages: sliced,
    totalCount,
    hasMore: truncated || messages.length > limit,
    sourceMtimeMs,
    liveActivity,
    stats,
  };
}

export async function loadCodexTranscript(
  nativeId: string,
  rolloutPath: string | undefined,
  limit = 120
): Promise<SessionTranscriptResult> {
  return loadCodexTranscriptFromPaths(nativeId, rolloutPath, limit);
}

export function isCodexActiveWriterError(text: string): boolean {
  return /already has an active (?:writer|turn)|turn already in progress|thread is busy/i.test(
    text
  );
}

export interface CodexDaemonListPage {
  data: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export interface CodexDaemonItemsFetchResult {
  messages: UnifiedMessage[];
  cursorExhausted: boolean;
  pagesFetched: number;
  itemsFetched: number;
}

/**
 * Fast upper-bound estimate of how many coalesced messages a descending list of raw
 * Codex items contains. Used to avoid re-running `JSON.parse` / `coalesceCodexItemRows`
 * on every page while still stopping as soon as we have enough complete turns.
 */
function estimateCoalescedMessageCountParsedDesc(itemsDesc: ParsedCodexItem[]): number {
  let count = 0;
  let inAssistantTurnId: string | null = null;
  for (let i = itemsDesc.length - 1; i >= 0; i--) {
    const r = itemsDesc[i];
    if (r.role === 'user' || r.role === 'system') {
      count++;
      inAssistantTurnId = null;
    } else {
      if (inAssistantTurnId === null || inAssistantTurnId !== r.turnId) {
        count++;
        inAssistantTurnId = r.turnId;
      }
    }
  }
  return count;
}

/**
 * Fetches descending pages from Codex app-server's `thread/items/list` until we have
 * at least `limit + 1` coalesced messages (so the oldest returned message is never cut
 * mid-turn), the thread beginning is reached, or safety caps are hit.
 *
 * Parses each page immediately into compact `ParsedCodexItem`s and drops raw RPC objects
 * (e.g. multi-MB base64 `fileChange` diffs) before requesting the next page so peak V8 heap
 * stays bounded even on massive research threads.
 */
export async function fetchCodexDaemonItemsForLimit(
  listItemsPage: (limit: number, cursor: string | null) => Promise<CodexDaemonListPage>,
  limit: number,
  opts?: { maxItems?: number; maxPages?: number; maxElapsedMs?: number }
): Promise<CodexDaemonItemsFetchResult> {
  const pageLimit = Math.min(2000, Math.max(400, limit * 16));
  const maxItems = Math.max(pageLimit, opts?.maxItems ?? 12_000);
  const maxPages = Math.max(4, opts?.maxPages ?? 120);
  const maxElapsedMs = opts?.maxElapsedMs ?? 4_000;
  const startedAt = Date.now();
  const parsedDesc: ParsedCodexItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let ordinal = 0;
  let itemsFetched = 0;
  let pagesFetched = 0;
  let messages: UnifiedMessage[] = [];
  let coalescedAtItems = 0;

  for (let page = 0; page < maxPages; page++) {
    const res = await listItemsPage(pageLimit, cursor);
    pagesFetched++;
    if (res.data.length === 0) {
      cursor = null;
      break;
    }
    for (const entry of res.data) {
      itemsFetched++;
      const item = (entry.item ?? {}) as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      const turnId = typeof entry.turnId === 'string' ? entry.turnId : '';
      const itemId = typeof item.id === 'string' ? item.id : `rpc-${ordinal}`;
      const rowOrd = ordinal++;
      const { role, blocks } = parseCodexItemToBlocks(itemType, item);
      if (blocks.length === 0) continue;
      parsedDesc.push({
        turnId,
        itemId,
        itemType,
        rolloutOrdinal: rowOrd,
        role,
        timestamp: normalizeTimestamp(
          typeof entry.startedAtMs === 'number' ? entry.startedAtMs : null
        ),
        blocks,
      });
    }

    const nextCursor = res.nextCursor;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      cursor = null;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;

    if (itemsFetched >= maxItems || Date.now() - startedAt >= maxElapsedMs) {
      break;
    }

    // Only coalesce to verify completion once our fast boundary scan says we may have
    // strictly more than `limit` messages (ensuring the oldest displayed turn is intact).
    if (estimateCoalescedMessageCountParsedDesc(parsedDesc) > limit) {
      messages = coalesceParsedCodexItems(parsedDesc.slice().reverse());
      coalescedAtItems = parsedDesc.length;
      if (messages.length > limit) {
        break;
      }
    }
  }

  if (parsedDesc.length > coalescedAtItems) {
    messages = coalesceParsedCodexItems(parsedDesc.slice().reverse());
  }

  return {
    messages,
    cursorExhausted: cursor === null,
    pagesFetched,
    itemsFetched,
  };
}

/**
 * Cohesive HarnessDriver encapsulating all OpenAI Codex integration
 * (SQLite state/history/queue stores, rollouts, app-server daemon, CLI).
 */
export function createCodexDriver(): HarnessDriver {
  let activitySink: ((sessionId: string) => void) | null = null;
  const startedEfforts = new Map<string, StartedCodexEffort>();
  // Intentional empty starts (e.g. a mobile client about to send an attachment) must remain
  // addressable until their first user message is recorded, even though orphan rows are hidden.
  const explicitlyStartedThreads = new Set<string>();
  const appServer = new CodexAppServerClient(
    undefined,
    (itemType, raw) => parseCodexItemToBlocks(itemType, raw),
    (threadId) => {
      activitySink?.(`codex:${threadId}`);
    }
  );

  const remote = new RemoteCodexHosts(
    (itemType, raw) => parseCodexItemToBlocks(itemType, raw),
    (threadId) => {
      activitySink?.(`codex:${threadId}`);
    }
  );

  /**
   * Makes sure the managed app-server daemon is listening, starting it when it is not. A
   * socket file left behind by a daemon that died counts as not running: `daemon start`
   * replaces it.
   */
  const ensureDaemon = async (): Promise<boolean> => {
    if (await appServer.isSocketAlive()) return true;
    const bin = await resolveCodexBinary();
    if (!bin) return false;
    try {
      await execFileAsync(bin, ['app-server', 'daemon', 'start'], { timeout: 15_000 });
    } catch {
      // fall through to socket check
    }
    for (let i = 0; i < 20; i++) {
      if (await appServer.isSocketAlive()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return appServer.isSocketAlive();
  };

  return {
    async applySessionConfig(session, change) {
      const next =
        'Applies to the next turn Superharness starts in this thread; turns started from the Codex app keep the app\'s own settings.';
      return resultsFor(change, (field, requested) => {
        if (!requested.trim()) return { status: 'next_message', value: '', detail: 'Override cleared. ' + next };
        if (field === 'model') return { status: 'next_message', value: requested.trim(), detail: next };
        if (field === 'reasoningEffort') {
          const v = normalizeEffort(requested, CODEX_EFFORTS);
          return v ? { status: 'next_message', value: v, detail: next } : invalid(CODEX_EFFORTS);
        }
        const mode = normalizeCodexPermissionMode(requested);
        if (!mode) return invalid(CODEX_PERMISSION_MODES);
        return {
          status: 'next_message',
          value: mode === 'default' ? '' : mode,
          detail:
            (mode === 'default' ? 'Back to your Codex config. ' : '') +
            next +
            ' Superharness auto-accepts Codex approvals, so escalation is off and the sandbox is the boundary.',
        };
      });
    },

    id: 'codex',
    displayName: 'OpenAI Codex',

    async detect(processes, maxSessions, showArchived) {
      const local = await detectCodex(processes, maxSessions, showArchived, startedEfforts, explicitlyStartedThreads);
      // Current managed daemons report live status over RPC. The enrollment SQLite
      // flag can be NULL even with remote control enabled in daemon settings.
      if (appServer.isSocketAvailable()) {
        const status = await appServer.readRemoteControlStatus().catch(() => undefined);
        if (status) {
          local.detection.remoteControlStatus = status;
          local.detection.remoteControlEnabled = status !== 'disabled';
          for (const session of local.sessions) session.isRemote = status === 'connected';
        }
      }
      for (const session of local.sessions) {
        if (session.status !== 'archived' && appServer.isWaitingForUserInput(session.nativeId)) {
          session.status = 'waiting_input';
          session.isLive = true;
        }
      }
      // Codex threads on this account's other remote-control machines that Superharness can
      // reach over SSH (see services/remoteCodex). Local threads win on an id clash.
      const localIds = new Set(local.sessions.map((s) => s.id));
      const remoteSessions = remote.cachedSessions().filter((s) => !localIds.has(s.id)).map((s) => {
        const rcx = s.hostAddress ? remote.clientFor(s.hostAddress) : undefined;
        if (s.status !== 'archived' && rcx?.isWaitingForUserInput(s.nativeId)) {
          return { ...s, status: 'waiting_input' as const, isLive: true };
        }
        return s;
      });
      return remoteSessions.length ? { ...local, sessions: [...local.sessions, ...remoteSessions] } : local;
    },

    async getTranscriptFingerprint(session) {
      const cx = session.hostAddress ? remote.clientFor(session.hostAddress) : appServer;
      const pendingQId = cx?.getPendingQuestion(session.nativeId)?.itemId ?? '';
      if (session.hostAddress) return `remote:${session.updatedAt}:${session.status}|q:${pendingQId}`;
      // Daemon push notifications advance the registry's activity generation, which is part of
      // the cache key, so a push is seen even before the SQLite projection catches up.
      const base = await getCodexTranscriptFingerprint(session.nativeId, session.transcriptPath);
      return pendingQId ? `${base}|q:${pendingQId}` : base;
    },

    async loadTranscript(session, limit) {
      const remoteHost = session.hostAddress;
      const cx = remoteHost ? remote.clientFor(remoteHost) : appServer;
      if (!cx) return remoteUnreachableTranscript(session);

      // For massive local threads (>= 800 items or >= 1.5 MB across the tail 200 items),
      // read via the fast substr-only bounded SQLite projection (~7ms instead of pushing
      // hundreds of MB through codex app-server's WebSocket or scanning full SUM(length)).
      let preferLocalBoundedSqlite = false;
      if (!remoteHost && fs.existsSync(HISTORY_DB)) {
        try {
          const probeRows = await querySqliteReadOnly<{ totalCount: number; tailBytes: number }>(
            HISTORY_DB,
            `SELECT
               (SELECT COUNT(*) FROM thread_items WHERE thread_id = ?) AS totalCount,
               (SELECT COALESCE(SUM(length(item_json)), 0)
                  FROM (SELECT item_json FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 200)
               ) AS tailBytes`,
            [session.nativeId, session.nativeId]
          );
          const totalCount = Number(probeRows[0]?.totalCount ?? 0);
          const tailBytes = Number(probeRows[0]?.tailBytes ?? 0);
          if (
            totalCount >= HEAVY_CODEX_MIN_ITEMS_THRESHOLD ||
            tailBytes >= HEAVY_CODEX_TAIL_BYTES_THRESHOLD
          ) {
            preferLocalBoundedSqlite = true;
          }
        } catch {
          // ignore size probe errors
        }
      }

      if (preferLocalBoundedSqlite) {
        const localRes = await loadCodexTranscript(session.nativeId, session.transcriptPath, limit);
        if (cx.isSocketAvailable()) {
          let queuedMessages = localRes.liveActivity?.queuedMessages;
          try {
            const q = await cx.queueList(session.nativeId);
            if (q.length > 0) queuedMessages = q;
          } catch {
            // keep SQLite queue
          }
          const rolloutActivity = inspectCodexRolloutActivity(session.transcriptPath, true);
          let daemonTurns: Array<Record<string, unknown>> = [];
          if (!cx.hasActiveTurn(session.nativeId)) {
            try {
              daemonTurns = await cx.listTurns(session.nativeId, 3);
            } catch {
              // keep rollout signal
            }
          }
          const pendingQ = cx.getPendingQuestion(session.nativeId);
          const isWorking = pendingQ
            ? false
            : resolveCodexWorkingState({
                ownActiveTurn: cx.hasOwnActiveTurn(session.nativeId),
                foreignActiveTurn: cx.hasForeignActiveTurn(session.nativeId),
                daemonTurns,
                rolloutActivity,
              });
          // Only subscribe via thread/resume when the thread is actively working. Resuming an
          // idle thread makes Codex app-server load it (and touch its rollout mtime), which
          // would falsely bump untouched threads to "now" on background reads/summaries/indexing.
          if (isWorking || session.status === 'running' || cx.hasActiveTurn(session.nativeId)) {
            void cx.resumeThread(session.nativeId).catch(() => {});
          }
          const messages = localRes.messages.slice();
          if (pendingQ) {
            const last = messages[messages.length - 1];
            if (last && last.role === 'assistant') {
              messages[messages.length - 1] = { ...last, blocks: [...last.blocks, pendingQ.block] };
            } else {
              messages.push({
                id: `codex-question-${pendingQ.itemId}`,
                role: 'assistant',
                timestamp: pendingQ.createdAt,
                blocks: [pendingQ.block],
              });
            }
          }
          return {
            ...localRes,
            messages,
            liveActivity: {
              isWorking,
              focus: isWorking ? 'Codex turn in progress' : undefined,
              queuedMessages,
              lastEventAt: Math.max(localRes.sourceMtimeMs, pendingQ?.createdAt ?? 0) || undefined,
            },
          };
        }
        return localRes;
      }

      // Native mirror first: thread/items/list on the shared app-server
      // daemon (the API Codex Desktop renders). SQLite/rollout below stays
      // only as the offline cold fallback when no daemon can answer.
      if (cx.isSocketAvailable()) {
        try {
          // Read without resuming first: items/list is store-backed on the
          // daemon, while resume would load (and potentially claim) a
          // thread another client owns. Subscribe afterwards, best-effort.
          const fetched = await fetchCodexDaemonItemsForLimit(
            (pageLimit, cursor) => cx.listItemsPage(session.nativeId, pageLimit, cursor),
            limit
          );
          if (fetched.itemsFetched > 0) {
            const messagesAll = fetched.messages;
            const cursorExhausted = fetched.cursorExhausted;
            let queuedMessages: QueuedMessageItem[] | undefined;
            try {
              const q = await cx.queueList(session.nativeId);
              if (q.length > 0) queuedMessages = q;
            } catch {
              // queue stays undefined; transcript is unaffected
            }
            const rolloutActivity = inspectCodexRolloutActivity(session.transcriptPath, true);
            let daemonTurns: Array<Record<string, unknown>> = [];
            if (!cx.hasActiveTurn(session.nativeId)) {
              try {
                daemonTurns = await cx.listTurns(session.nativeId, 3);
              } catch {
                // keep own/foreign/rollout signal
              }
            }
            const pendingQ = cx.getPendingQuestion(session.nativeId);
            const isWorking = pendingQ
              ? false
              : resolveCodexWorkingState({
                  ownActiveTurn: cx.hasOwnActiveTurn(session.nativeId),
                  foreignActiveTurn: cx.hasForeignActiveTurn(session.nativeId),
                  daemonTurns,
                  rolloutActivity,
                });
            // Only subscribe via thread/resume when the thread is actively working; passive
            // transcript reads (summaries, search index, viewing idle threads) must not resume
            // idle threads because Codex touches rollout mtime and boots MCP servers on resume.
            if (isWorking || session.status === 'running' || cx.hasActiveTurn(session.nativeId)) {
              void cx.resumeThread(session.nativeId).catch(() => {});
            }
            const sliced =
              messagesAll.length > limit
                ? messagesAll.slice(messagesAll.length - limit)
                : messagesAll.slice();
            if (pendingQ) {
              const last = sliced[sliced.length - 1];
              if (last && last.role === 'assistant') {
                sliced[sliced.length - 1] = {
                  ...last,
                  blocks: [...last.blocks, pendingQ.block],
                };
              } else {
                sliced.push({
                  id: `codex-question-${pendingQ.itemId}`,
                  role: 'assistant',
                  timestamp: pendingQ.createdAt,
                  blocks: [pendingQ.block],
                });
              }
            }
            const latestMsgTs = sliced[sliced.length - 1]?.timestamp ?? 0;
            const latestQueueTs = queuedMessages?.[queuedMessages.length - 1]?.createdAt ?? 0;
            const stableMtimeMs = Math.max(
              rolloutActivity.mtimeMs,
              latestMsgTs,
              latestQueueTs,
              pendingQ?.createdAt ?? 0
            );
            const hasMore = messagesAll.length > limit || !cursorExhausted;
            return {
              sessionId: session.id,
              messages: sliced,
              totalCount: !cursorExhausted
                ? Math.max(messagesAll.length + 1, sliced.length + 1)
                : messagesAll.length,
              hasMore,
              sourceMtimeMs: stableMtimeMs,
              liveActivity: {
                isWorking,
                focus: isWorking ? 'Codex turn in progress' : undefined,
                queuedMessages,
                lastEventAt: stableMtimeMs || undefined,
              },
            };
          }
        } catch {
          // Daemon refused (e.g. Desktop-private thread unknown to it):
          // cold store fallback below.
        }
      }
      if (remoteHost) return remoteUnreachableTranscript(session);
      return loadCodexTranscript(session.nativeId, session.transcriptPath, limit);
    },

    getGlobalWatchDirs(): HarnessWatchSpec[] {
      const specs: HarnessWatchSpec[] = [
        {
          dir: CODEX_DIR,
          filter: (fn) =>
            fn.startsWith('state_5.sqlite') ||
            fn.startsWith('thread_history_1.sqlite') ||
            fn.startsWith('queue_1.sqlite'),
        },
      ];
      // Watch today's Codex rollout directory so active working spinners update immediately
      const now = new Date();
      const todayDir = path.join(
        CODEX_DIR,
        'sessions',
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0')
      );
      if (fs.existsSync(todayDir)) {
        specs.push({ dir: todayDir, filter: (fn) => fn.endsWith('.jsonl') });
      }
      return specs;
    },

    getSessionWatchFiles(session: UnifiedSession): string[] {
      const files: string[] = [];
      if (session.transcriptPath) files.push(session.transcriptPath);
      files.push(
        HISTORY_DB,
        `${HISTORY_DB}-wal`,
        QUEUE_DB,
        `${QUEUE_DB}-wal`
      );
      return files;
    },

    async sendMessage(
      session: UnifiedSession,
      prompt: string,
      attachments: ImageAttachment[] | undefined,
      ctx: DispatchContext,
      opts?: { force?: boolean }
    ): Promise<SendMessageResult> {
      // A remote thread's folder is on its own machine.
      const cwd = session.hostAddress ? session.cwd : fs.existsSync(session.cwd) ? session.cwd : os.homedir();
      const runId = crypto.randomBytes(6).toString('hex');
      const hasImages = Boolean(attachments && attachments.length > 0);
      const remoteHost = session.hostAddress;
      const cx = remoteHost ? remote.clientFor(remoteHost) : appServer;
      if (!cx) {
        return { ok: false, error: `Your message was not delivered: Superharness can't reach Codex on ${session.hostLabel || remoteHost}. Check that it's on and reachable over SSH, then press Retry.` };
      }
      if (remoteHost && attachments?.length) {
        try {
          attachments = await remote.uploadAttachments(remoteHost, attachments);
        } catch (err) {
          return { ok: false, error: `Your attachments could not be copied to ${session.hostLabel || remoteHost}: ${err instanceof Error ? err.message : String(err)}` };
        }
      }

      // Sole transport: Codex's shared app-server daemon — the exact
      // JSON-RPC API Codex Desktop uses. There is deliberately no
      // `codex exec`/queue-CLI fallback: switching APIs on failure would
      // deliver through a different surface than the native UI.
      if (!remoteHost && !(await ensureDaemon())) {
        return {
          ok: false,
          error:
            'Your message was not delivered: the Codex app-server daemon is not running and could not be started. Open Codex Desktop or run `codex app-server daemon start`, then press Retry.',
        };
      }

      // If Codex is currently paused on a live `item/tool/requestUserInput` prompt, answer
      // that server request directly so the active turn resumes with the user's choice(s).
      if (cx.getPendingQuestion(session.nativeId) && cx.answerPendingQuestion(session.nativeId, prompt)) {
        ctx.triggerRefresh(250);
        ctx.triggerRefresh(1200);
        return { ok: true, runId, dispatchedVia: 'Codex requestUserInput' };
      }

      if (opts?.force) {
        const steered = await cx.steerTurn(session.nativeId, prompt, attachments);
        if (steered) {
          ctx.triggerRefresh(300);
          return { ok: true, runId, dispatchedVia: 'Codex live steer' };
        }
        // A steer never stops the running turn: when Codex can't take it live, it goes into
        // Codex's own queue and runs after the turn.
        if (cx.hasActiveTurn?.(session.nativeId)) {
          try {
            await cx.queueAdd(session.nativeId, prompt, attachments);
            ctx.triggerRefresh(150);
            return { ok: true, runId, dispatchedVia: 'Codex queue (turn still running)' };
          } catch {
            return { ok: false, holdUntilIdle: true, error: 'Codex is mid-turn; holding the message until it ends.' };
          }
        }
      }

      try {
        await cx.sendTurn({
          shSessionId: session.id,
          nativeThreadId: session.nativeId,
          cwd,
          prompt,
          attachments,
          model: session.model,
          reasoningEffort: session.reasoningEffort,
          permissionMode: session.permissionMode,
          runId,
          onEvent: ctx.emitStream,
          onComplete: () => {
            ctx.triggerRefresh(400);
            ctx.triggerRefresh(1800);
          },
        });
        return {
          ok: true,
          runId,
          dispatchedVia: hasImages
            ? `Codex app-server (${attachments!.length} image${attachments!.length === 1 ? '' : 's'})`
            : 'Codex app-server',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isCodexActiveWriterError(msg)) {
          // Another Codex client (e.g. Codex Desktop's private app-server)
          // owns the active turn. Deliver natively through the thread queue
          // so that owner runs it next — same queue Desktop renders.
          try {
            await cx.queueAdd(session.nativeId, prompt, attachments);
            ctx.emitStream({ sessionId: session.id, runId, kind: 'done' });
            ctx.triggerRefresh(200);
            ctx.triggerRefresh(1000);
            return { ok: true, runId, dispatchedVia: 'Codex queue (app-server)' };
          } catch {
            return {
              ok: false,
              error:
                'Your message was not delivered: another Codex client (for example Codex Desktop) is running this thread and the shared daemon could not queue for it. Send it from that Codex window, or wait for its turn to finish and press Retry.',
            };
          }
        }
        return { ok: false, error: msg.slice(0, 1000) };
      }
    },

    async queueMessage(
      session: UnifiedSession,
      prompt: string,
      attachments: ImageAttachment[] | undefined,
      ctx: DispatchContext
    ): Promise<SendMessageResult | null> {
      const remoteHost = session.hostAddress;
      const cx = remoteHost ? remote.clientFor(remoteHost) : appServer;
      if (!cx) return { ok: false, error: `Your message was not queued: Superharness can't reach Codex on ${session.hostLabel || remoteHost}.` };
      if (!remoteHost && !(await ensureDaemon())) {
        return {
          ok: false,
          error:
            'Your message was not queued: the Codex app-server daemon is not running and could not be started. Open Codex Desktop or run `codex app-server daemon start`, then press Retry.',
        };
      }
      try {
        await cx.queueAdd(session.nativeId, prompt, attachments);
        ctx.triggerRefresh(150);
        ctx.triggerRefresh(800);
        return { ok: true, dispatchedVia: 'Codex queue (app-server)' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg.slice(0, 1000) };
      }
    },

    async manageQueuedMessage(session, id, action, ctx) {
      if (!id.startsWith('codex-q-') || id === 'codex-q-unknown' || id === 'codex-q-') {
        return { ok: false, error: 'Invalid Codex queue entry.' };
      }
      const cx = session.hostAddress ? remote.clientFor(session.hostAddress) : appServer;
      if (!cx || (!session.hostAddress && !(await ensureDaemon()))) {
        return { ok: false, error: 'Could not reach the Codex app-server. Try again when it is connected.' };
      }
      try {
        const submissionId = id.slice('codex-q-'.length);
        if (action === 'remove') {
          if (!(await cx.queueDelete(session.nativeId, submissionId))) {
            return { ok: false, error: 'This message is no longer in the Codex queue.' };
          }
        } else {
          await cx.queueSendNow(session.nativeId, submissionId);
        }
        ctx.triggerRefresh(150);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 1000) };
      }
    },

    async startSession(
      req: StartSessionRequest,
      ctx: DispatchContext
    ): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
      const cwd = fs.existsSync(req.cwd) ? req.cwd : os.homedir();
      // Threads are born on the shared daemon so Codex Desktop sees the new
      // conversation immediately — never on a private CLI app-server.
      if (!(await ensureDaemon())) {
        return {
          ok: false,
          error:
            'Could not start the Codex session: the Codex app-server daemon is not running and could not be started. Open Codex Desktop or run `codex app-server daemon start`, then try again.',
        };
      }
      try {
        const requestedEffort = req.reasoningEffort?.trim().toLowerCase() || undefined;
        const threadId = await appServer.startThread({
          cwd,
          model: req.model,
          reasoningEffort: requestedEffort,
        });
        if (requestedEffort) {
          startedEfforts.set(threadId, { effort: requestedEffort, startedAt: Date.now() });
          if (startedEfforts.size > 64) {
            const oldest = startedEfforts.keys().next().value;
            if (oldest) startedEfforts.delete(oldest);
          }
        }
        const shId = `codex:${threadId}`;
        const prompt = req.prompt?.trim() ?? '';
        if (prompt || req.attachments?.length) {
          const runId = crypto.randomBytes(6).toString('hex');
          await appServer.sendTurn({
            shSessionId: shId,
            nativeThreadId: threadId,
            cwd,
            prompt,
            attachments: req.attachments,
            model: req.model,
            reasoningEffort: requestedEffort,
            runId,
            onEvent: ctx.emitStream,
            onComplete: () => {
              ctx.triggerRefresh(400);
              ctx.triggerRefresh(1600);
            },
          });
        }
        explicitlyStartedThreads.add(threadId);
        if (explicitlyStartedThreads.size > 256) {
          const oldest = explicitlyStartedThreads.values().next().value;
          if (oldest) explicitlyStartedThreads.delete(oldest);
        }
        ctx.triggerRefresh(400);
        ctx.triggerRefresh(1800);
        return { ok: true, sessionId: shId };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message.slice(0, 1000) : 'Codex thread/start failed',
        };
      }
    },

    async abort(
      sessionId: string,
      emitStream: (ev: StreamEvent) => void,
      session?: UnifiedSession
    ): Promise<boolean | AbortRunResult> {
      if (!sessionId.startsWith('codex:')) return false;
      const remoteHost = session?.hostAddress;
      const cx = remoteHost ? remote.clientFor(remoteHost) : appServer;
      if (!cx) return { ok: false, error: `Cannot stop this Codex turn: Superharness can't reach Codex on ${session?.hostLabel || remoteHost}.` };
      if (!cx.isSocketAvailable()) {
        return {
          ok: false,
          error: 'Cannot stop Codex turn: the Codex app-server daemon is not running.',
        };
      }
      const nativeId = sessionId.slice('codex:'.length);
      cx.dismissPendingQuestion(nativeId);
      const rolloutActivity = inspectCodexRolloutActivity(session?.transcriptPath, true);
      const res = await cx.interruptTurn(nativeId, {
        rolloutActive: rolloutActivity.working,
        rolloutTurnId: rolloutActivity.activeTurnId,
      });
      if (res.ok) {
        emitStream({ sessionId, runId: 'abort', kind: 'done' });
      }
      return res;
    },

    async moveSection(session: UnifiedSession, sectionName: string | null): Promise<boolean> {
      if (session.hostAddress) return false; // a remote machine's sections stay its own
      const cx = appServer;
      if (!cx.isSocketAvailable()) return false;
      return cx.moveThreadToSectionByName(session.nativeId, sectionName);
    },

    shutdown(): void {
      appServer.close();
      remote.shutdown();
    },

    async restartHosts(): Promise<string[]> {
      // `codex app-server daemon update` restarts the daemon itself; drop the old socket so the
      // next request connects to the new one.
      appServer.close();
      return [];
    },

    setActivitySink(sink: ((sessionId: string) => void) | null): void {
      activitySink = sink;
    },

    async controlDaemon(
      action: DaemonControlAction,
      ctx: DispatchContext
    ): Promise<{ ok: boolean; output?: string; error?: string }> {
      const bin = await resolveCodexBinary();
      if (!bin) return { ok: false, error: 'codex CLI not found' };
      if (action === 'start_remote' || action === 'stop_remote') {
        const enable = action === 'start_remote';
        const sub = enable ? 'enable-remote-control' : 'disable-remote-control';
        // Unlike `remote-control stop`, this does not stop the shared app-server
        // daemon and interrupt other clients' active threads.
        const { stdout, stderr } = await execFileAsync(bin, ['app-server', 'daemon', sub], {
          timeout: 15000,
        });
        ctx.triggerRefresh(1000);
        return {
          ok: true,
          output: (stdout || stderr).trim() || `Codex remote control ${enable ? 'enabled' : 'disabled'}`,
        };
      }
      return { ok: false, error: `Action '${action}' not supported for codex` };
    },

    async forkSession(session, ctx) {
      const cx = session.hostAddress ? remote.clientFor(session.hostAddress) : appServer;
      if (!cx) return { ok: false, error: `Superharness can't reach Codex on ${session.hostLabel || session.hostAddress}.` };
      try {
        const threadId = await cx.forkThread(session.nativeId);
        ctx.triggerRefresh(300);
        ctx.triggerRefresh(1500);
        return { ok: true, sessionId: `codex:${threadId}`, method: 'Codex thread/fork' };
      } catch (err) {
        return { ok: false, error: `Codex could not fork: ${err instanceof Error ? err.message : String(err)}` };
      }
    },

    async archiveSession(
      session: UnifiedSession
    ): Promise<{ ok: boolean; method?: string; error?: string } | null> {
      const cx = session.hostAddress ? remote.clientFor(session.hostAddress) : appServer;
      if (!cx) return null;
      if (cx.isSocketAvailable()) {
        const ok = await cx.archiveThread(session.nativeId);
        if (ok) return { ok: true, method: 'Codex app-server archive' };
      }
      // No daemon: fall back to Superharness local hide (dispatcher).
      return null;
    },
  };
}

const codexForkCache = new Map<string, string | null>();

/**
 * A Codex thread forked from another (thread/fork, the app's Fork, `codex fork`) names its
 * source in the rollout's first line (session_meta.forked_from_id). Subagent threads carry the
 * same field for their parent, so callers skip those. The header never changes: cached per file.
 */
export function readCodexForkedFromId(rolloutPath: string | undefined): string | undefined {
  if (!rolloutPath) return undefined;
  const cached = codexForkCache.get(rolloutPath);
  if (cached !== undefined) return cached ?? undefined;
  let found: string | null = null;
  try {
    const fd = fs.openSync(rolloutPath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf8');
      const firstLine = head.split('\n')[0];
      if (firstLine.includes('"session_meta"') && !/"thread_source"\s*:\s*"subagent"/.test(firstLine)) {
        found = firstLine.match(/"forked_from_id"\s*:\s*"([^"]+)"/)?.[1] ?? null;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined; // not written yet: try again next pass
  }
  codexForkCache.set(rolloutPath, found);
  return found ?? undefined;
}

/** A remote Codex thread whose machine can't be reached right now. */
function remoteUnreachableTranscript(session: UnifiedSession): SessionTranscriptResult {
  return {
    sessionId: session.id,
    messages: [
      {
        id: `remote-unreachable-${session.id}`,
        role: 'system',
        timestamp: Date.now(),
        blocks: [
          {
            type: 'notice',
            title: `Can't reach Codex on ${session.hostLabel || session.hostAddress}`,
            detail: 'Superharness reads this thread from that machine over SSH. Check that it is on and reachable.',
          },
        ],
      },
    ],
    totalCount: 1,
    hasMore: false,
    sourceMtimeMs: Date.now(),
  };
}

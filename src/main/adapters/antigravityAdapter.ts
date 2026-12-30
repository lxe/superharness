import { execFile } from 'node:child_process';
import { resultsFor } from './sessionConfig';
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
  QueuedMessageItem,
  RunningTaskItem,
  SendMessageResult,
  SessionTranscriptResult,
  StartSessionRequest,
  StreamEvent,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { AgentTurnActiveError, AgyAcpPool } from '../services/agyAcpClient';
import {
  AntigravityLsClient,
  isAntigravityExecutorBusyError,
} from '../services/antigravityLsClient';
import { RemoteAntigravityMirror } from './remoteAntigravity';
import { querySqliteReadOnly } from '../utils/sqlite';
import { readProgressiveJsonlTail } from '../utils/tailReader';
import { computeAntigravitySessionStats } from '../utils/sessionStats';
import {
  cleanTextPreview,
  getBinaryVersionCached,
  normalizeTimestamp,
  projectNameFromCwd,
  whichBinary,
  type ProcessRow,
} from '../utils/system';
import {
  computeFileFingerprint,
  createUniqueIdGenerator,
  extractAttachedImagesFromText,
  extractLocalMarkdownImageBlocks,
  type DaemonControlAction,
  type DispatchContext,
  type HarnessDriver,
  type HarnessWatchSpec,
} from './types';

const execFileAsync = promisify(execFile);

const AGY_APP_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const AGY_CLI_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');

let cachedAgyVersion: string | null | undefined;
let cachedRemoteStatus: { checkedAt: number; running: boolean } | null = null;
const REMOTE_STATUS_TTL_MS = 30_000;
interface TranscriptHeaderInfo {
  title?: string;
  preview?: string;
  isSubagent: boolean;
  parentConversationId?: string;
}

const headerInfoCache = new Map<
  string,
  { mtimeMs: number; info: TranscriptHeaderInfo }
>();
const DEFAULT_BG_TASK_LOG_MAX_QUIET_MS = 180_000;
const EXTERNAL_ENGINE_BG_TASK_LOG_MAX_QUIET_MS = 30 * 60_000;
const TAIL_INSPECT_MAX_BYTES = 524_288;

export interface AntigravityTaskLivenessOptions {
  /** Treat unresolved non-daemon background tasks as live regardless of log-file silence (e.g. active ACP run). */
  trustUnresolvedTasks?: boolean;
  /** Suppress unresolved background tasks immediately after an explicit cancel before the next turn writes a notice. */
  suppressUnresolvedTasks?: boolean;
  /** Max silence on a background task's log file before pruning as a ghost (defaults to 3m; 30m when an external engine is running). */
  taskLogMaxQuietMs?: number;
}

function extractAntigravityTaskDescription(content: string): string | undefined {
  const m = content.match(
    /Task Description:\s*([\s\S]+?)(?:\nTask logs are available at:|\nLog output:|$)/
  );
  const desc = m?.[1]?.trim();
  return desc || undefined;
}

function matchPendingBgMeta<
  T extends { command?: string; toolKind?: 'schedule' | 'run_command' },
>(pending: T[], taskDescription?: string): T | undefined {
  if (pending.length === 0) return undefined;
  const normDesc = taskDescription?.trim();
  if (normDesc) {
    const idx = pending.findIndex((item) => {
      const cmd = item.command?.trim();
      if (!cmd) return false;
      return cmd === normDesc || cmd.startsWith(normDesc) || normDesc.startsWith(cmd);
    });
    if (idx >= 0) {
      return pending.splice(idx, 1)[0];
    }
    const isScheduleDesc = /^(?:Cron|Timer):/i.test(normDesc);
    const kindIdx = pending.findIndex((item) =>
      isScheduleDesc ? item.toolKind === 'schedule' : item.toolKind !== 'schedule'
    );
    if (kindIdx >= 0) {
      return pending.splice(kindIdx, 1)[0];
    }
  }
  return pending.shift();
}

function buildSchedulePendingCommand(argsObj: Record<string, unknown>): string {
  const cronExpr =
    typeof argsObj.CronExpression === 'string'
      ? argsObj.CronExpression.replace(/^"|"$/g, '').trim()
      : '';
  return cronExpr ? `Cron: ${cronExpr}` : 'Timer:';
}

function isAntigravityTasksStoppedNotice(content: string): boolean {
  return /All your subagents and background tasks have been stopped/i.test(content);
}

interface ParsedCheckpointTask {
  id: string;
  summary?: string;
  command?: string;
  logPath?: string;
  isDaemon: boolean;
  isOneShotTimer: boolean;
}

/**
 * Parses the `# Running Background Tasks` section of an Antigravity `CHECKPOINT` step.
 * Antigravity serializes each task as a JSON object whose `description` frequently contains
 * escaped quotes (`\"`) and whose `isDaemon` field is omitted when `false` (protobuf JSON
 * default). In compact `transcript.jsonl`, long checkpoints are truncated in the middle with
 * `<truncated N bytes>`, slicing off the `# Running Background Tasks` section completely —
 * when that happens, callers must NOT wipe their already-tracked running tasks.
 */
function parseSerializedTaskObjects(section: string): ParsedCheckpointTask[] {
  const tasks: ParsedCheckpointTask[] = [];
  let i = 0;
  while (i < section.length) {
    const start = section.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < section.length; j++) {
      const ch = section[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
    }
    if (end < 0) break;
    const slice = section.slice(start, end + 1);
    i = end + 1;
    try {
      const parsed = JSON.parse(slice) as Record<string, unknown>;
      const id = typeof parsed.taskId === 'string' ? parsed.taskId.trim() : '';
      if (!id) continue;
      const summary = typeof parsed.toolSummary === 'string' ? parsed.toolSummary.trim() : undefined;
      const command = typeof parsed.description === 'string' ? parsed.description : undefined;
      const rawLogUri = typeof parsed.logUri === 'string' ? parsed.logUri.trim() : '';
      const logPath = rawLogUri ? rawLogUri.replace(/^file:\/\//, '') : undefined;
      const isDaemon = parsed.isDaemon === true;
      const isOneShotTimer = /^\s*Timer:/i.test(command || '');
      tasks.push({ id, summary, command, logPath, isDaemon, isOneShotTimer });
    } catch {
      continue;
    }
  }
  return tasks;
}

function parseCheckpointBackgroundTasks(
  content: string,
  truncatedFields?: unknown
): { truncated: boolean; tasks: ParsedCheckpointTask[] } {
  const idx = content.indexOf('# Running Background Tasks');
  const isTruncated =
    content.includes('<truncated ') ||
    (Array.isArray(truncatedFields) && truncatedFields.includes('content'));
  if (idx < 0) {
    return { truncated: isTruncated, tasks: [] };
  }
  const afterHeading = content.slice(idx + '# Running Background Tasks'.length);
  const nextHeading = afterHeading.search(/\n#\s+\S/);
  const section = nextHeading >= 0 ? afterHeading.slice(0, nextHeading) : afterHeading;
  const tasks = parseSerializedTaskObjects(section);
  return { truncated: isTruncated && tasks.length === 0, tasks };
}

/**
 * Parses `manage_task(Action="list")` tool output so live task state (including `isDaemon`)
 * stays authoritative even when earlier steps were compacted or truncated.
 */
function parseManageTaskListOutput(
  content: string,
  truncatedFields?: unknown
): { matched: boolean; truncated: boolean; tasks: ParsedCheckpointTask[] } {
  if (/(?:^|\n)No background tasks are currently running\./i.test(content)) {
    return { matched: true, truncated: false, tasks: [] };
  }
  const m = content.match(/(?:^|\n)You have (\d+) background task\(s\) currently running:\s*\n([\s\S]*)/i);
  if (!m) return { matched: false, truncated: false, tasks: [] };
  const expectedCount = Number(m[1]);
  const isTruncated =
    content.includes('<truncated ') ||
    (Array.isArray(truncatedFields) && truncatedFields.includes('content'));
  const tasks = parseSerializedTaskObjects(m[2]);
  return {
    matched: true,
    truncated: isTruncated && expectedCount > 0 && tasks.length === 0,
    tasks,
  };
}

function parseManageTaskStatusOutput(
  content: string
): { id: string; status: 'running' | 'terminal'; logPath?: string } | null {
  const m = content.match(
    /(?:^|\n)Task:\s*([a-zA-Z0-9_-]+\/task-\d+)\s*\nStatus:\s*([A-Z_]+)/
  );
  if (!m) return null;
  const id = m[1];
  const rawStatus = m[2].toUpperCase();
  const logMatch = content.match(/(?:^|\n)Log:\s*file:\/\/([^\s\n]+)/);
  if (rawStatus === 'RUNNING') {
    return { id, status: 'running', logPath: logMatch?.[1] };
  }
  if (/^(?:DONE|COMPLETED|FAILED|CANCELED|CANCELLED|STOPPED|EXITED|KILLED)$/.test(rawStatus)) {
    return { id, status: 'terminal', logPath: logMatch?.[1] };
  }
  return null;
}

const terminalTailCache = new Map<
  string,
  {
    fileMtimeMs: number;
    fileSize: number;
    lastParsedIsTerminal: boolean;
    lastStepActive: boolean;
    awaitingQuestion: boolean;
    lastModel?: string;
    unresolvedNonDaemonTasks: Array<{ logPath?: string }>;
  }
>();

function evaluateTailResult(
  entry: {
    lastParsedIsTerminal: boolean;
    lastStepActive: boolean;
    awaitingQuestion: boolean;
    lastModel?: string;
    unresolvedNonDaemonTasks: Array<{ logPath?: string }>;
  },
  mtimeMs: number,
  nowMs: number,
  liveness?: AntigravityTaskLivenessOptions
): { isTerminal: boolean; hasActiveTail: boolean; awaitingQuestion: boolean; lastModel?: string } {
  const ageMs = nowMs - mtimeMs;
  if (liveness?.suppressUnresolvedTasks) {
    return {
      isTerminal: true,
      hasActiveTail: false,
      awaitingQuestion: false,
      lastModel: entry.lastModel,
    };
  }
  if (entry.awaitingQuestion) {
    return {
      isTerminal: true,
      hasActiveTail: false,
      awaitingQuestion: true,
      lastModel: entry.lastModel,
    };
  }

  let hasActiveNonDaemonTask = false;
  if (!liveness?.suppressUnresolvedTasks && entry.unresolvedNonDaemonTasks.length > 0) {
    if (liveness?.trustUnresolvedTasks) {
      hasActiveNonDaemonTask = true;
    } else {
      const maxQuietMs = liveness?.taskLogMaxQuietMs ?? DEFAULT_BG_TASK_LOG_MAX_QUIET_MS;
      for (const task of entry.unresolvedNonDaemonTasks) {
        if (task.logPath) {
          try {
            const logMtime = fs.statSync(task.logPath).mtimeMs;
            if (nowMs - logMtime <= maxQuietMs) {
              hasActiveNonDaemonTask = true;
              break;
            }
          } catch {
            // Missing log file: fall back to transcript recency window
            if (nowMs - mtimeMs <= maxQuietMs) {
              hasActiveNonDaemonTask = true;
              break;
            }
          }
        } else if (nowMs - mtimeMs <= maxQuietMs) {
          hasActiveNonDaemonTask = true;
          break;
        }
      }
    }
  }

  if (entry.lastParsedIsTerminal && hasActiveNonDaemonTask) {
    return {
      isTerminal: false,
      hasActiveTail: true,
      awaitingQuestion: false,
      lastModel: entry.lastModel,
    };
  }

  return {
    isTerminal: ageMs > 4_000 && entry.lastParsedIsTerminal && !hasActiveNonDaemonTask,
    hasActiveTail: hasActiveNonDaemonTask || (ageMs < 35_000 && entry.lastStepActive),
    awaitingQuestion: false,
    lastModel: entry.lastModel,
  };
}

export function inspectAntigravityTail(
  trPath: string | undefined,
  mtimeMs: number,
  nowMs: number = Date.now(),
  liveness?: AntigravityTaskLivenessOptions
): { isTerminal: boolean; hasActiveTail: boolean; awaitingQuestion: boolean; lastModel?: string } {
  if (!trPath) return { isTerminal: false, hasActiveTail: false, awaitingQuestion: false };
  // Prefer `transcript_full.jsonl` so `CHECKPOINT` steps retain their untruncated
  // `# Running Background Tasks` JSON block instead of being clipped at 4 KB.
  const readablePath = resolveFullAntigravityTranscriptPath(trPath) ?? trPath;
  let lastParsedIsTerminal = false;
  let lastStepActive = false;
  let awaitingQuestion = false;
  let lastModel: string | undefined;
  const unresolvedNonDaemonTasks: Array<{ logPath?: string }> = [];
  let fileMtimeMs = mtimeMs;
  let fileSize = 0;
  try {
    const st = fs.statSync(readablePath);
    fileMtimeMs = st.mtimeMs;
    fileSize = st.size;
    const cached = terminalTailCache.get(readablePath);
    if (cached && cached.fileMtimeMs === fileMtimeMs && cached.fileSize === fileSize) {
      return evaluateTailResult(cached, mtimeMs, nowMs, liveness);
    }
    const readBytes = Math.min(st.size, TAIL_INSPECT_MAX_BYTES);
    if (readBytes > 0) {
      const fd = fs.openSync(readablePath, 'r');
      let tail = '';
      try {
        const buf = Buffer.allocUnsafe(readBytes);
        const n = fs.readSync(fd, buf, 0, readBytes, Math.max(0, st.size - readBytes));
        tail = buf.subarray(0, n).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      const lines = tail.split('\n');
      let foundLastStep = false;
      // Track non-daemon background tasks in the tail so a text-only interim reply
      // ("Waiting for results.") while a background command is actively running is NOT
      // misclassified as terminal/idle.
      const pendingBgMeta: Array<{
        command?: string;
        toolKind: 'schedule' | 'run_command';
        isDaemon: boolean;
        isOneShotTimer: boolean;
      }> = [];
      const activeTailTasks = new Map<
        string,
        { logPath?: string; isDaemon: boolean; isOneShotTimer: boolean }
      >();

      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const stepType = typeof obj.type === 'string' ? obj.type : '';
          const status = typeof obj.status === 'string' ? obj.status : '';
          if (!stepType && !status) continue;

          if (stepType === 'CHECKPOINT' && typeof obj.content === 'string') {
            const parsedCp = parseCheckpointBackgroundTasks(obj.content, obj.truncated_fields);
            if (!parsedCp.truncated) {
              activeTailTasks.clear();
              for (const task of parsedCp.tasks) {
                activeTailTasks.set(task.id, {
                  logPath: task.logPath,
                  isDaemon: task.isDaemon,
                  isOneShotTimer: task.isOneShotTimer,
                });
              }
            }
          } else if (stepType === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
            if (isAntigravityTasksStoppedNotice(obj.content)) {
              activeTailTasks.clear();
            }
            for (const m of obj.content.matchAll(
              /Task id "([^"]+)"\s+(?:finished|was canceled|canceled|cancelled|failed|stopped|completed|exited)/gi
            )) {
              activeTailTasks.delete(m[1]);
            }
            // One-shot `schedule(DurationSeconds)` timers fire with `sender=<taskId>` and no
            // separate "Task id ... finished" notice — remove them as soon as they trigger.
            for (const m of obj.content.matchAll(/sender=([a-zA-Z0-9_-]+\/task-\d+)/g)) {
              if (activeTailTasks.get(m[1])?.isOneShotTimer) {
                activeTailTasks.delete(m[1]);
              }
            }
          } else if (stepType === 'PLANNER_RESPONSE') {
            if (typeof obj.model === 'string' && obj.model.trim()) {
              lastModel = obj.model.trim();
            }
            const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
            pendingBgMeta.length = 0;
            let calledAskQuestion = false;
            for (const tc of toolCalls) {
              if (!tc || typeof tc !== 'object') continue;
              const t = tc as Record<string, unknown>;
              const name = String(t.name || '');
              const argsObj = (t.args ?? {}) as Record<string, unknown>;
              if (name === 'ask_question') {
                calledAskQuestion = true;
              } else if (name === 'manage_task' && String(argsObj.Action ?? '').replace(/^"|"$/g, '') === 'kill') {
                const tid = String(argsObj.TaskId ?? '').replace(/^"|"$/g, '');
                if (tid) activeTailTasks.delete(tid);
              } else if (name === 'run_command' || name === 'schedule') {
                const isOneShotTimer =
                  name === 'schedule' &&
                  argsObj.DurationSeconds !== undefined &&
                  !argsObj.CronExpression;
                const rawCmd =
                  name === 'schedule'
                    ? buildSchedulePendingCommand(argsObj)
                    : typeof argsObj.CommandLine === 'string'
                      ? argsObj.CommandLine.replace(/^"|"$/g, '')
                      : undefined;
                pendingBgMeta.push({
                  command: rawCmd,
                  toolKind: name === 'schedule' ? 'schedule' : 'run_command',
                  isDaemon: String(argsObj.IsDaemon) === 'true',
                  isOneShotTimer,
                });
              }
            }
            awaitingQuestion = calledAskQuestion;
            lastParsedIsTerminal = (status === 'DONE' && toolCalls.length === 0) || calledAskQuestion;
            lastStepActive = !calledAskQuestion && (status === 'RUNNING' || toolCalls.length > 0);
            foundLastStep = true;
            continue;
          } else if (stepType === 'GENERIC' && typeof obj.content === 'string') {
            awaitingQuestion = false;
            if (status === 'RUNNING') {
              const taskMatch = obj.content.match(
                /Tool is running as a background task with task id:\s*([a-zA-Z0-9_-]+\/task-\d+)/
              );
              if (taskMatch) {
                const logMatch = obj.content.match(/Task logs are available at:\s*file:\/\/([^\s\n]+)/);
                const taskDesc = extractAntigravityTaskDescription(obj.content);
                const meta = matchPendingBgMeta(pendingBgMeta, taskDesc);
                activeTailTasks.set(taskMatch[1], {
                  logPath: logMatch?.[1],
                  isDaemon: meta?.isDaemon ?? false,
                  isOneShotTimer:
                    meta?.isOneShotTimer === true ||
                    /Task Description:\s*Timer:/i.test(obj.content),
                });
              }
            } else {
              const listInfo = parseManageTaskListOutput(obj.content, obj.truncated_fields);
              if (listInfo.matched && !listInfo.truncated) {
                activeTailTasks.clear();
                for (const task of listInfo.tasks) {
                  activeTailTasks.set(task.id, {
                    logPath: task.logPath,
                    isDaemon: task.isDaemon,
                    isOneShotTimer: task.isOneShotTimer,
                  });
                }
              } else {
                const statusInfo = parseManageTaskStatusOutput(obj.content);
                if (statusInfo) {
                  if (statusInfo.status === 'running') {
                    if (!activeTailTasks.has(statusInfo.id)) {
                      activeTailTasks.set(statusInfo.id, {
                        logPath: statusInfo.logPath,
                        isDaemon: false,
                        isOneShotTimer: false,
                      });
                    }
                  } else {
                    activeTailTasks.delete(statusInfo.id);
                  }
                }
              }
            }
          } else if (stepType === 'USER_INPUT') {
            awaitingQuestion = false;
          }

          lastParsedIsTerminal = false;
          lastStepActive =
            status === 'RUNNING' ||
            stepType === 'GENERIC' ||
            stepType === 'SYSTEM_MESSAGE' ||
            stepType === 'USER_INPUT';
          foundLastStep = true;
        } catch {
          continue;
        }
      }

      if (!foundLastStep) {
        lastParsedIsTerminal = false;
        lastStepActive = false;
      }
      for (const task of activeTailTasks.values()) {
        if (!task.isDaemon) {
          unresolvedNonDaemonTasks.push({ logPath: task.logPath });
        }
      }
    }
  } catch {
    lastParsedIsTerminal = false;
    lastStepActive = false;
    awaitingQuestion = false;
  }
  const entry = {
    fileMtimeMs,
    fileSize,
    lastParsedIsTerminal,
    lastStepActive,
    awaitingQuestion,
    lastModel,
    unresolvedNonDaemonTasks,
  };
  terminalTailCache.set(readablePath, entry);
  return evaluateTailResult(entry, mtimeMs, nowMs, liveness);
}

/**
 * Returns true when the last recorded step in an Antigravity `transcript.jsonl` is a
 * completed text-only `PLANNER_RESPONSE` (no pending tool calls) and the file has been
 * quiet for >4s. Guards against Antigravity Desktop's `conversation_summaries.db` and
 * hub LS occasionally staying stuck at `CASCADE_RUN_STATUS_RUNNING` (`not_fully_idle=1`)
 * long after a turn has finished.
 */
export function isAntigravityTranscriptTerminal(
  trPath: string | undefined,
  mtimeMs: number,
  nowMs: number = Date.now(),
  liveness?: AntigravityTaskLivenessOptions
): boolean {
  return inspectAntigravityTail(trPath, mtimeMs, nowMs, liveness).isTerminal;
}

/**
 * Strict terminal check used by `AgyAcpPool`'s hung-run watchdog: never treats a turn as
 * completed while ANY non-daemon background task in the transcript is still unresolved,
 * even if the task's log file has been silent for many minutes.
 */
export function isAntigravityTranscriptTerminalForAcpReap(
  trPath: string | undefined,
  mtimeMs: number,
  nowMs: number = Date.now()
): boolean {
  return inspectAntigravityTail(trPath, mtimeMs, nowMs, { trustUnresolvedTasks: true }).isTerminal;
}

export function invalidateAgyRemoteStatusCache(): void {
  cachedRemoteStatus = null;
}

interface AgySummaryRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
  status: string | null;
  agent_name?: string | null;
  parent_conversation_id: string | null;
  nesting_depth: number | null;
  killed: number | null;
  app_data_dir: string | null;
  raw_summary_hex?: string | null;
}

export interface AgyRawSummaryMeta {
  role?: string;
  agentType?: string;
  parentConversationId?: string;
}

function readPbVarint(buf: Buffer, offset: number): [number, number] | null {
  let val = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length && shift <= 56) {
    const b = buf[i++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [val, i];
    shift += 7;
  }
  return null;
}

function readPbLengthFields(buf: Buffer): Array<{ field: number; bytes: Buffer }> {
  const out: Array<{ field: number; bytes: Buffer }> = [];
  let i = 0;
  while (i < buf.length) {
    const tagRes = readPbVarint(buf, i);
    if (!tagRes) break;
    const [tag, next] = tagRes;
    i = next;
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const v = readPbVarint(buf, i);
      if (!v) break;
      i = v[1];
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 2) {
      const lenRes = readPbVarint(buf, i);
      if (!lenRes) break;
      const [len, start] = lenRes;
      if (start + len > buf.length) break;
      out.push({ field, bytes: buf.subarray(start, start + len) });
      i = start + len;
    } else if (wireType === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Extracts subagent metadata (role label, agent type, parent conversation UUID)
 * from Antigravity's `conversation_summaries.raw_summary` protobuf blob.
 */
export function extractAntigravityRawSummaryMeta(rawSummaryHex?: string | null): AgyRawSummaryMeta {
  if (!rawSummaryHex || rawSummaryHex.length < 4 || rawSummaryHex.length % 2 !== 0) return {};
  try {
    const buf = Buffer.from(rawSummaryHex, 'hex');
    const meta: AgyRawSummaryMeta = {};
    for (const top of readPbLengthFields(buf)) {
      if (top.field !== 17) continue;
      for (const f17 of readPbLengthFields(top.bytes)) {
        if (f17.field === 5 && !meta.parentConversationId) {
          const pid = f17.bytes.toString('utf8').trim();
          if (/^[0-9a-f-]{32,36}$/i.test(pid)) meta.parentConversationId = pid;
        } else if (f17.field === 8) {
          for (const f8 of readPbLengthFields(f17.bytes)) {
            if (f8.field === 1 && !meta.agentType) {
              const t = f8.bytes.toString('utf8').trim();
              if (t) meta.agentType = t;
            } else if (f8.field === 2 && !meta.role) {
              const r = f8.bytes.toString('utf8').trim();
              if (r) meta.role = r;
            }
          }
        }
      }
    }
    return meta;
  } catch {
    return {};
  }
}

function formatSubagentTypeFallback(agentType?: string | null): string | undefined {
  const raw = (agentType || '').trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === 'self') return 'Subagent';
  if (raw === 'browser') return 'Browser Subagent';
  if (raw === 'research') return 'Research Subagent';
  if (raw === 'image-generator') return 'Image Generator';
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

export interface AntigravityErrorStepInfo {
  message: string;
  timestampMs?: number;
}

/**
 * Decodes an Antigravity `steps` table `step_type = 17` (`ERROR_MESSAGE`) protobuf payload.
 * Field `24 -> 3 -> 1` carries the clean user-facing error message (e.g. quota exhausted),
 * with `24 -> 3 -> 2` as fallback, and `5 -> 1 -> 1` carries the Unix timestamp in seconds.
 */
export function extractAntigravityErrorStep(payloadHex?: string | null): AntigravityErrorStepInfo | null {
  if (!payloadHex || payloadHex.length < 4 || payloadHex.length % 2 !== 0) return null;
  try {
    const buf = Buffer.from(payloadHex, 'hex');
    let userMsg = '';
    let fallbackMsg = '';
    let timestampMs: number | undefined;

    for (const top of readPbLengthFields(buf)) {
      if (top.field === 5 && timestampMs === undefined) {
        for (const f5 of readPbLengthFields(top.bytes)) {
          if (f5.field === 1) {
            // Timestamp proto: field 1 = seconds (varint)
            let i = 0;
            while (i < f5.bytes.length) {
              const tagRes = readPbVarint(f5.bytes, i);
              if (!tagRes) break;
              const [tag, next] = tagRes;
              i = next;
              const field = Math.floor(tag / 8);
              const wt = tag & 7;
              if (wt === 0) {
                const v = readPbVarint(f5.bytes, i);
                if (!v) break;
                i = v[1];
                if (field === 1 && v[0] > 1_000_000_000) {
                  timestampMs = v[0] * 1000;
                }
              } else if (wt === 2) {
                const l = readPbVarint(f5.bytes, i);
                if (!l) break;
                i = l[1] + l[0];
              } else if (wt === 1) {
                i += 8;
              } else if (wt === 5) {
                i += 4;
              } else {
                break;
              }
            }
          }
        }
      } else if (top.field === 24) {
        for (const f24 of readPbLengthFields(top.bytes)) {
          if (f24.field !== 3) continue;
          for (const f3 of readPbLengthFields(f24.bytes)) {
            if (f3.field === 1 && !userMsg) {
              userMsg = f3.bytes.toString('utf8').trim();
            } else if (f3.field === 2 && !fallbackMsg) {
              fallbackMsg = f3.bytes.toString('utf8').trim();
            }
          }
        }
      }
    }

    const shortFallback = fallbackMsg
      ? fallbackMsg
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0 && l !== userMsg)
          ?.slice(0, 200) || ''
      : '';
    const message =
      userMsg && shortFallback && !userMsg.includes(shortFallback)
        ? `${userMsg}\n${shortFallback}`
        : userMsg || shortFallback || fallbackMsg;
    if (!message) return null;
    return { message, timestampMs };
  } catch {
    return null;
  }
}

function resolveAntigravityConversationDbPath(
  nativeId: string,
  transcriptPath?: string
): string | undefined {
  const candidates: string[] = [];
  if (transcriptPath && transcriptPath.includes(AGY_CLI_DIR)) {
    candidates.push(path.join(AGY_CLI_DIR, 'conversations', `${nativeId}.db`));
    candidates.push(path.join(AGY_APP_DIR, 'conversations', `${nativeId}.db`));
  } else {
    candidates.push(path.join(AGY_APP_DIR, 'conversations', `${nativeId}.db`));
    candidates.push(path.join(AGY_CLI_DIR, 'conversations', `${nativeId}.db`));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

/** `size:mtime` of a file, or `0` when it is missing. */
function statKey(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return '0';
  }
}

const trailingErrorCache = new Map<string, { key: string; message: UnifiedMessage | null }>();

/**
 * The conversation's newest step when that step is an error (`ERROR_MESSAGE`), as a notice
 * message; null otherwise. Antigravity writes this step when it gives up on a turn (for
 * example after its API retries run out) and then waits for the user, so a conversation
 * whose newest step is an error is not working. The step exists only in the SQLite
 * conversation database, never in `transcript.jsonl`.
 */
async function readTrailingAntigravityErrorMessage(
  nativeId: string,
  transcriptPath?: string
): Promise<UnifiedMessage | null> {
  const dbPath = resolveAntigravityConversationDbPath(nativeId, transcriptPath);
  if (!dbPath) return null;
  // The database runs in WAL mode, so new steps can land in `-wal` before the main file changes.
  const key = `${statKey(dbPath)}|${statKey(`${dbPath}-wal`)}`;
  const cached = trailingErrorCache.get(dbPath);
  if (cached && cached.key === key) return cached.message;
  const rows = await querySqliteReadOnly<{
    idx: number;
    step_type: number;
    payload_hex: string | null;
  }>(
    dbPath,
    `SELECT idx, step_type, CASE WHEN step_type = 17 THEN hex(step_payload) ELSE NULL END AS payload_hex
     FROM steps
     ORDER BY idx DESC
     LIMIT 1`
  );
  const last = rows[0];
  let message: UnifiedMessage | null = null;
  if (last && Number(last.step_type) === 17 && last.payload_hex) {
    const decoded = extractAntigravityErrorStep(last.payload_hex);
    if (decoded) {
      message = {
        id: `agy-error-${last.idx}`,
        role: 'system',
        timestamp: decoded.timestampMs || Date.now(),
        blocks: [
          {
            type: 'notice',
            title: 'Antigravity error',
            detail: decoded.message,
          },
        ],
      };
    }
  }
  if (trailingErrorCache.size > 400) trailingErrorCache.clear();
  trailingErrorCache.set(dbPath, { key, message });
  return message;
}

/** True when the conversation's newest step is an error, which ends the turn. */
export async function antigravityTurnEndedInError(
  nativeId: string,
  transcriptPath?: string
): Promise<boolean> {
  return (await readTrailingAntigravityErrorMessage(nativeId, transcriptPath).catch(() => null)) !== null;
}

/** True when a loaded transcript ends with the error notice `loadAntigravityTranscript` appends. */
export function transcriptEndsInAntigravityError(res: SessionTranscriptResult): boolean {
  return Boolean(res.messages[res.messages.length - 1]?.id.startsWith('agy-error-'));
}

export function extractSubagentMessageHeader(content: string): {
  parentConversationId?: string;
  preview?: string;
} {
  const senderMatch = content.match(
    /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i
  );
  const contentMatch = content.match(
    /\bcontent=([\s\S]+?)(?:\n<\/SYSTEM_MESSAGE>|<\/SYSTEM_MESSAGE>|$)/
  );
  const rawPreview = contentMatch?.[1]?.trim();
  return {
    parentConversationId: senderMatch?.[1],
    preview: rawPreview ? cleanTextPreview(rawPreview, 140) : undefined,
  };
}

function stripUserRequestTags(raw: string): string {
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw
    .replace(/<USER_REQUEST>|<\/USER_REQUEST>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .trim();
}

function extractCwdFromWorkspaceUris(raw: string | null): string {
  if (!raw) return os.homedir();
  try {
    const arr = JSON.parse(raw) as unknown;
    if (Array.isArray(arr) && typeof arr[0] === 'string') {
      return arr[0].replace(/^file:\/\//, '');
    }
  } catch {
    // ignore
  }
  return os.homedir();
}

function readTranscriptHeaderInfo(
  trPath: string,
  mtimeMs?: number
): TranscriptHeaderInfo {
  if (mtimeMs !== undefined) {
    const cached = headerInfoCache.get(trPath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.info;
  }
  try {
    const fd = fs.openSync(trPath, 'r');
    const buf = Buffer.alloc(49152);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    let isSubagent = false;
    let firstChecked = false;
    let parentConversationId: string | undefined;
    let systemPreview: string | undefined;
    let result: TranscriptHeaderInfo = { isSubagent: false };
    for (const line of chunk.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (!firstChecked) {
          firstChecked = true;
          if (obj.source && obj.source !== 'USER_EXPLICIT') {
            isSubagent = true;
          }
          if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
            const subHdr = extractSubagentMessageHeader(obj.content);
            if (subHdr.parentConversationId) {
              parentConversationId = subHdr.parentConversationId;
              isSubagent = true;
            }
            if (subHdr.preview) {
              systemPreview = subHdr.preview;
            }
          }
        }
        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
          const cleaned = stripUserRequestTags(obj.content);
          if (cleaned) {
            result = {
              title: cleanTextPreview(cleaned, 90),
              preview: cleanTextPreview(cleaned, 140),
              isSubagent,
              parentConversationId,
            };
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    if (!result.title) {
      result = {
        isSubagent,
        parentConversationId,
        preview: systemPreview,
      };
    }
    if (mtimeMs !== undefined) {
      headerInfoCache.set(trPath, { mtimeMs, info: result });
    }
    return result;
  } catch {
    return { isSubagent: false };
  }
}

export interface AntigravityForkHint {
  cwd: string;
  model?: string;
  title?: string;
  preview?: string;
  createdAt: number;
}

export interface DetectAntigravityRuntimeOptions {
  activeAcpNativeIds?: Set<string>;
  wasCancelledAfter?: (nativeId: string, mtimeMs: number) => boolean;
  hubAvailable?: boolean;
  forkedHints?: ReadonlyMap<string, AntigravityForkHint>;
}

export async function detectAntigravity(
  processes: ProcessRow[],
  maxSessions: number,
  runtimeOpts?: DetectAntigravityRuntimeOptions
): Promise<{ detection: HarnessDetection; sessions: UnifiedSession[] }> {
  const binPath = await whichBinary('agy');
  cachedAgyVersion = await getBinaryVersionCached(binPath);

  const agyProcs = processes.filter(
    (p) =>
      p.comm === 'agy' ||
      p.args.toLowerCase().includes('antigravity') ||
      p.args.includes('/agy')
  );
  const desktopRunning = agyProcs.some(
    (p) =>
      p.args.toLowerCase().includes('antigravity') &&
      (p.args.includes('--type=') || p.args.includes('electron') || p.args.includes('app'))
  );
  const externalCliRunning = agyProcs.some(
    (p) =>
      (p.comm === 'agy' || p.args.includes('/agy')) &&
      !/\bacp\b/.test(p.args) &&
      !/\bremote-control\b/.test(p.args)
  );

  let daemonRunning = false;
  if (binPath) {
    const now = Date.now();
    if (cachedRemoteStatus && now - cachedRemoteStatus.checkedAt < REMOTE_STATUS_TTL_MS) {
      daemonRunning = cachedRemoteStatus.running;
    } else {
      try {
        const { stdout } = await execFileAsync(binPath, ['remote-control', 'status'], {
          timeout: 2000,
        });
        daemonRunning = /active/i.test(stdout) && !/inactive/i.test(stdout);
      } catch {
        daemonRunning = false;
      }
      cachedRemoteStatus = { checkedAt: now, running: daemonRunning };
    }
  }

  // Load summary metadata (real titles, workspaces, status, agent_name, parent_conversation_id, raw_summary) from both App & CLI DBs
  const summaryMap = new Map<string, AgySummaryRow>();
  const parentTableMap = new Map<string, string>();
  for (const baseDir of [AGY_APP_DIR, AGY_CLI_DIR]) {
    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const rows = await querySqliteReadOnly<AgySummaryRow>(
      dbPath,
      `SELECT conversation_id, title, preview, last_modified_time, workspace_uris,
              status, agent_name, parent_conversation_id, nesting_depth, killed, app_data_dir,
              CASE WHEN parent_conversation_id != '' OR nesting_depth > 0 OR agent_name != '' THEN hex(raw_summary) ELSE NULL END AS raw_summary_hex
       FROM conversation_summaries`
    );
    for (const r of rows) {
      if (r.conversation_id) summaryMap.set(r.conversation_id, r);
    }
    const parentRows = await querySqliteReadOnly<{ conversation_id: string; parent_id: string }>(
      dbPath,
      `SELECT conversation_id, parent_id FROM conversation_parents`
    );
    for (const p of parentRows) {
      if (p.conversation_id && p.parent_id) parentTableMap.set(p.conversation_id, p.parent_id);
    }
  }

  const discovered: Array<{
    id: string;
    transcriptPath: string;
    hasTranscript: boolean;
    mtime: number;
    ctime: number;
    originApp: 'antigravity-app' | 'antigravity-cli';
  }> = [];
  const seenIds = new Set<string>();

  const sources: Array<[string, 'antigravity-app' | 'antigravity-cli']> = [
    [AGY_APP_DIR, 'antigravity-app'],
    [AGY_CLI_DIR, 'antigravity-cli'],
  ];
  for (const [baseDir, originApp] of sources) {
    const brainDir = path.join(baseDir, 'brain');
    if (!fs.existsSync(brainDir)) continue;
    try {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || seenIds.has(entry.name)) continue;
        const tr = path.join(
          brainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        if (fs.existsSync(tr)) {
          try {
            const st = fs.statSync(tr);
            seenIds.add(entry.name);
            discovered.push({
              id: entry.name,
              transcriptPath: tr,
              hasTranscript: true,
              mtime: st.mtimeMs,
              ctime: st.birthtimeMs || st.ctimeMs,
              originApp,
            });
          } catch {
            // ignore
          }
          continue;
        }
        // Freshly forked conversations (`agy acp` `session/fork`) create `brain/<id>/` and
        // `conversations/<id>.db` immediately, then write `transcript.jsonl` on the first turn.
        // Surface them right away so the fork opens immediately with its parent's history.
        const convDb = path.join(baseDir, 'conversations', `${entry.name}.db`);
        if (fs.existsSync(convDb)) {
          try {
            const st = fs.statSync(convDb);
            if (st.size > 0) {
              seenIds.add(entry.name);
              discovered.push({
                id: entry.name,
                transcriptPath: tr,
                hasTranscript: false,
                mtime: st.mtimeMs,
                ctime: st.birthtimeMs || st.ctimeMs,
                originApp,
              });
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  discovered.sort((a, b) => b.mtime - a.mtime);

  const sessions: UnifiedSession[] = [];
  for (const d of discovered.slice(0, maxSessions)) {
    const summary = summaryMap.get(d.id);
    const forkHint = runtimeOpts?.forkedHints?.get(d.id);
    const header = d.hasTranscript
      ? readTranscriptHeaderInfo(d.transcriptPath, d.mtime)
      : { isSubagent: false as const };
    const rawMeta = extractAntigravityRawSummaryMeta(summary?.raw_summary_hex);
    const rawParentId =
      summary?.parent_conversation_id ||
      rawMeta.parentConversationId ||
      parentTableMap.get(d.id) ||
      header.parentConversationId;
    const isSubagent =
      header.isSubagent ||
      Boolean(rawParentId) ||
      Number(summary?.nesting_depth ?? 0) > 0;
    const parentSessionId = rawParentId
      ? `antigravity:${rawParentId}`
      : undefined;

    const extractedCwd = extractCwdFromWorkspaceUris(summary?.workspace_uris ?? null);
    const cwd =
      extractedCwd !== os.homedir()
        ? extractedCwd
        : forkHint?.cwd || extractedCwd;
    const subagentFallbackTitle = isSubagent
      ? formatSubagentTypeFallback(summary?.agent_name || rawMeta.agentType)
      : undefined;
    const title =
      cleanTextPreview(
        summary?.title ||
          rawMeta.role ||
          header.title ||
          forkHint?.title ||
          subagentFallbackTitle ||
          summary?.preview,
        90
      ) || `Antigravity ${d.id.slice(0, 8)}`;
    const preview =
      cleanTextPreview(summary?.preview || header.preview || forkHint?.preview, 140) ||
      'Antigravity conversation';
    const acpActive = Boolean(runtimeOpts?.activeAcpNativeIds?.has(d.id));
    const cancelledAfter = !acpActive && Boolean(runtimeOpts?.wasCancelledAfter?.(d.id, d.mtime));
    const hasExternalEngine =
      d.originApp === 'antigravity-cli'
        ? externalCliRunning
        : desktopRunning || Boolean(runtimeOpts?.hubAvailable);
    const tailState = d.hasTranscript
      ? inspectAntigravityTail(d.transcriptPath, d.mtime, Date.now(), {
          trustUnresolvedTasks: acpActive,
          suppressUnresolvedTasks: cancelledAfter,
          taskLogMaxQuietMs: hasExternalEngine
            ? EXTERNAL_ENGINE_BG_TASK_LOG_MAX_QUIET_MS
            : DEFAULT_BG_TASK_LOG_MAX_QUIET_MS,
        })
      : {
          isTerminal: true,
          hasActiveTail: false,
          awaitingQuestion: false,
          lastModel: forkHint?.model,
        };
    const isWaitingInput = tailState.awaitingQuestion;
    const summaryRunning =
      summary?.status === 'CASCADE_RUN_STATUS_RUNNING' &&
      (acpActive || hasExternalEngine || Date.now() - d.mtime < 35_000 || tailState.hasActiveTail);
    const isRunning =
      !cancelledAfter &&
      !isWaitingInput &&
      (d.hasTranscript
        ? !tailState.isTerminal &&
          (acpActive ||
            summaryRunning ||
            tailState.hasActiveTail ||
            (summary?.status !== 'CASCADE_RUN_STATUS_IDLE' && Date.now() - d.mtime < 20_000))
        : acpActive || summaryRunning);
    const isLive = Boolean(isRunning || isWaitingInput) || Date.now() - d.mtime < 10 * 60 * 1000;

    const hasWorkspaceProject = cwd !== os.homedir();
    const projName = hasWorkspaceProject ? projectNameFromCwd(cwd) : 'Antigravity';
    const isCliProj = d.originApp === 'antigravity-cli';
    const nativeSection = isCliProj
      ? 'CLI Project'
      : hasWorkspaceProject
        ? projName
        : 'Ungrouped';
    const nativeSectionOrder = hasWorkspaceProject ? 10 : isCliProj ? 20 : 9999;

    sessions.push({
      id: `antigravity:${d.id}`,
      nativeId: d.id,
      harness: 'antigravity',
      harnessGroup: 'antigravity',
      title,
      preview,
      cwd,
      projectName: projName,
      nativeSection,
      nativeSectionOrder,
      model: tailState.lastModel,
      status: summary?.killed
        ? 'archived'
        : isWaitingInput
          ? 'waiting_input'
          : isRunning
            ? 'running'
            : 'idle',
      isLive,
      isRemote: daemonRunning,
      transcriptPath: d.transcriptPath,
      createdAt: d.ctime,
      updatedAt: Math.max(d.mtime, normalizeTimestamp(summary?.last_modified_time ?? 0)),
      pinned: false,
      folderId: null,
      tags: isSubagent ? ['subagent'] : [d.originApp === 'antigravity-cli' ? 'cli' : 'desktop'],
      hidden: false,
      dispatchMode: 'agy-resume',
      liveOwner:
        isRunning && d.originApp === 'antigravity-app' && desktopRunning
          ? 'desktop'
          : undefined,
      isSubagent,
      parentSessionId,
      originApp: d.originApp,
    });
  }

  // Count child subagents per parent
  const subCountByParent = new Map<string, number>();
  for (const s of sessions) {
    if (s.isSubagent && s.parentSessionId) {
      subCountByParent.set(
        s.parentSessionId,
        (subCountByParent.get(s.parentSessionId) ?? 0) + 1
      );
    }
  }
  for (const s of sessions) {
    const cnt = subCountByParent.get(s.id);
    if (cnt) s.subagentCount = cnt;
  }

  const topLevelSessions = sessions.filter((s) => !s.isSubagent);
  const detection: HarnessDetection = {
    id: 'antigravity',
    name: 'Google Antigravity',
    installed: Boolean(binPath) || fs.existsSync(AGY_APP_DIR),
    binaryPath: binPath,
    version: cachedAgyVersion,
    runningProcesses: agyProcs.length,
    desktopAppRunning: desktopRunning,
    daemonRunning,
    remoteControlEnabled: daemonRunning,
    activeSessionCount: topLevelSessions.filter((s) => s.isLive).length,
    totalSessionCount: topLevelSessions.length,
    capabilities: {
      canStartNew: Boolean(binPath),
      canResume: Boolean(binPath),
      canTmuxMirror: false,
      canControlDaemon: Boolean(binPath),
    },
    notes: `${topLevelSessions.length} conversations (${sessions.length - topLevelSessions.length} subagents nested)`,
  };

  return { detection, sessions };
}

export function resolveAntigravityTranscriptPath(
  nativeId: string,
  transcriptPath?: string
): string | undefined {
  const candidates = [
    transcriptPath,
    path.join(AGY_APP_DIR, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(AGY_CLI_DIR, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl'),
  ].filter(Boolean) as string[];
  return candidates.find((c) => fs.existsSync(c));
}

/**
 * Antigravity writes two sibling JSONL logs per conversation:
 *   - `transcript.jsonl` (compact): truncates string fields over ~4 KB in the
 *     middle with `<truncated N bytes>`, slicing through backticks/markdown.
 *   - `transcript_full.jsonl` (full): identical schema and line order with full
 *     untruncated assistant/user text.
 * Prefer `transcript_full.jsonl` whenever it exists, is non-empty, and is not
 * stale relative to `transcript.jsonl`; otherwise fall back to `transcript.jsonl`.
 */
export function resolveFullAntigravityTranscriptPath(
  transcriptPath: string | undefined
): string | undefined {
  if (!transcriptPath) return undefined;
  if (path.basename(transcriptPath) !== 'transcript.jsonl') return transcriptPath;
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  try {
    const fullStat = fs.statSync(fullPath);
    if (fullStat.size <= 0) return transcriptPath;
    try {
      const compactStat = fs.statSync(transcriptPath);
      if (fullStat.mtimeMs + 5_000 < compactStat.mtimeMs) {
        return transcriptPath;
      }
    } catch {
      // Compact log absent; use full log.
    }
    return fullPath;
  } catch {
    return transcriptPath;
  }
}

export function parseAntigravityJsonlLines(
  lines: string[],
  sessionId: string,
  sourceMtimeMs: number,
  limit = 120,
  meta?: { truncated?: boolean; fileSize?: number; bytesRead?: number } & AntigravityTaskLivenessOptions
): SessionTranscriptResult {
  const messages: UnifiedMessage[] = [];
  const uniqueId = createUniqueIdGenerator();
  let currentAssistant: UnifiedMessage | null = null;
  let seq = 0;

  let latestFocus: string | undefined;
  let latestSteps: LiveStepItem[] | undefined;
  let lastStepType = '';
  let lastPlannerHadToolCalls = false;
  let lastEventAt = sourceMtimeMs;
  const pendingOutputBlocks: Array<Extract<UnifiedBlock, { type: 'command' | 'tool_call' }> | null> = [];
  let pendingQuestionBlock: Extract<UnifiedBlock, { type: 'question' }> | null = null;
  const runningTasks = new Map<string, RunningTaskItem>();
  const oneShotTimerIds = new Set<string>();
  let pendingBgCmdMeta: Array<{
    summary: string;
    command?: string;
    toolKind: 'schedule' | 'run_command';
    isDaemon: boolean;
    isOneShotTimer: boolean;
  }> = [];

  const applyAntigravityQuestionAnswers = (
    qBlock: Extract<UnifiedBlock, { type: 'question' }>,
    cleanedText: string
  ) => {
    const answerLines = cleanedText.split('\n');
    let matchedIndexed = false;
    for (const ln of answerLines) {
      const m = ln.match(/^A(\d+):\s*(.+)$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        if (idx >= 0 && idx < qBlock.questions.length) {
          qBlock.questions[idx].answer = m[2].trim();
          matchedIndexed = true;
        }
      }
    }
    if (!matchedIndexed && cleanedText) {
      // Also match `<Question>: <Answer>` lines sent by Superharness Desktop/iOS
      for (const q of qBlock.questions) {
        const prefix = `${q.question}:`;
        const line = answerLines.find((ln) => ln.trim().startsWith(prefix));
        if (line) {
          const val = line.trim().slice(prefix.length).trim();
          if (val) {
            q.answer = val;
            matchedIndexed = true;
          }
        }
      }
    }
    if (!matchedIndexed && cleanedText && qBlock.questions.length === 1) {
      qBlock.questions[0].answer = cleanedText;
    }
    qBlock.answered = true;
  };

  const parseMaybeJson = (val: unknown): unknown => {
    if (typeof val === 'string') {
      try {
        return JSON.parse(val);
      } catch {
        return val;
      }
    }
    return val;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Fast pre-filter before JSON.parse for non-rendered step types (always parse tail lines for lastStepType)
    if (
      i < lines.length - 5 &&
      !line.includes('USER_INPUT') &&
      !line.includes('PLANNER_RESPONSE') &&
      !line.includes('GENERIC') &&
      !line.includes('SYSTEM_MESSAGE') &&
      !line.includes('CHECKPOINT')
    ) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const stepType = String(obj.type || '');
    const ts = normalizeTimestamp(obj.created_at);
    lastStepType = stepType;
    lastEventAt = ts;

    // Antigravity CHECKPOINT entries contain an exact snapshot of currently running background tasks.
    // Resetting the active task map here avoids ghost tasks from pre-compaction turns — unless the
    // checkpoint was truncated in compact `transcript.jsonl`, in which case we keep existing tasks.
    if (stepType === 'CHECKPOINT' && typeof obj.content === 'string') {
      const parsedCp = parseCheckpointBackgroundTasks(obj.content, obj.truncated_fields);
      if (!parsedCp.truncated) {
        runningTasks.clear();
        oneShotTimerIds.clear();
        for (const task of parsedCp.tasks) {
          runningTasks.set(task.id, {
            id: task.id,
            summary:
              task.summary ||
              (task.command ? cleanTextPreview(task.command, 90) : undefined) ||
              task.id.split('/').pop() ||
              'Background task',
            command: task.command,
            logPath: task.logPath,
            isDaemon: task.isDaemon,
          });
          if (task.isOneShotTimer) {
            oneShotTimerIds.add(task.id);
          }
        }
      }
      continue;
    }

    if (stepType === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
      if (isAntigravityTasksStoppedNotice(obj.content)) {
        runningTasks.clear();
        oneShotTimerIds.clear();
      }
      for (const m of obj.content.matchAll(
        /Task id "([^"]+)"\s+(?:finished|was canceled|canceled|cancelled|failed|stopped|completed|exited)/gi
      )) {
        runningTasks.delete(m[1]);
        oneShotTimerIds.delete(m[1]);
      }
      // One-shot `schedule(DurationSeconds)` timers fire with `sender=<taskId>` and no
      // separate "Task id ... finished" notice — remove them once triggered so they never
      // leave `isWorking` stuck true and block queued messages from flushing.
      for (const m of obj.content.matchAll(/sender=([a-zA-Z0-9_-]+\/task-\d+)/g)) {
        if (oneShotTimerIds.has(m[1])) {
          runningTasks.delete(m[1]);
          oneShotTimerIds.delete(m[1]);
        }
      }
      continue;
    }

    if (stepType === 'USER_INPUT') {
      const content = typeof obj.content === 'string' ? stripUserRequestTags(obj.content) : '';
      const mediaArr = Array.isArray(obj.media) ? obj.media : [];
      const userBlocks: UnifiedBlock[] = [];
      for (const m of mediaArr) {
        const mo = m as Record<string, unknown>;
        if (typeof mo?.uri !== 'string' || !mo.uri.trim()) continue;
        const uri = mo.uri.trim();
        const mime = String(mo.mime_type || '').toLowerCase();
        const displayName =
          typeof mo.name === 'string' && mo.name.trim() ? mo.name.trim() : path.basename(uri);
        if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(uri)) {
          userBlocks.push({
            type: 'video',
            path: uri,
            name: displayName,
            mimeType: mime.startsWith('video/') ? mime : undefined,
          });
        } else if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(uri)) {
          userBlocks.push({
            type: 'image',
            path: uri,
            name: displayName,
          });
        }
      }
      // Mobile sends carry videos and images as `[Attached video: /path]` lines in the text.
      const extracted = extractAttachedImagesFromText(content);
      const mediaPaths = new Set(
        userBlocks.map((b) => (b.type === 'image' || b.type === 'video' ? b.path : ''))
      );
      for (const b of [...extracted.images, ...extracted.videos]) {
        if (mediaPaths.has(b.path)) continue;
        mediaPaths.add(b.path);
        userBlocks.push(b);
      }
      if (extracted.text) userBlocks.push({ type: 'text', text: extracted.text });
      if (userBlocks.length === 0) continue;

      currentAssistant = null;
      pendingOutputBlocks.length = 0;
      if (pendingQuestionBlock) {
        applyAntigravityQuestionAnswers(pendingQuestionBlock, content);
        pendingQuestionBlock = null;
      }
      lastPlannerHadToolCalls = false;
      // Clear previous turn's live focus & checklist so old turns never bleed into new ones
      latestFocus = undefined;
      latestSteps = undefined;
      messages.push({
        id: uniqueId(`agy-u-${obj.step_index ?? seq++}`),
        role: 'user',
        timestamp: ts,
        blocks: userBlocks,
      });
      continue;
    }

    const hasGenericContent = typeof obj.content === 'string' && obj.content.trim().length > 0;
    const genericMediaArr = Array.isArray(obj.media) ? obj.media : [];
    if (stepType === 'GENERIC' && (hasGenericContent || genericMediaArr.length > 0)) {
      const rawContent = typeof obj.content === 'string' ? obj.content : '';
      // Detect newly backgrounded tasks (status: RUNNING + task id line)
      if (obj.status === 'RUNNING' && rawContent) {
        const taskMatch = rawContent.match(
          /Tool is running as a background task with task id:\s*([a-zA-Z0-9_-]+\/task-\d+)/
        );
        if (taskMatch) {
          const taskId = taskMatch[1];
          const logMatch = rawContent.match(/Task logs are available at:\s*file:\/\/([^\s\n]+)/);
          const taskDesc = extractAntigravityTaskDescription(rawContent);
          const metaInfo = matchPendingBgMeta(pendingBgCmdMeta, taskDesc);
          runningTasks.set(taskId, {
            id: taskId,
            summary:
              metaInfo?.summary ||
              (taskDesc ? cleanTextPreview(taskDesc, 90) : undefined) ||
              taskId.split('/').pop() ||
              'Background task',
            command: metaInfo?.command || taskDesc,
            logPath: logMatch?.[1],
            isDaemon: metaInfo?.isDaemon ?? false,
          });
          if (metaInfo?.isOneShotTimer || /Task Description:\s*Timer:/i.test(rawContent)) {
            oneShotTimerIds.add(taskId);
          }
        }
      } else if (rawContent) {
        const listInfo = parseManageTaskListOutput(rawContent, obj.truncated_fields);
        if (listInfo.matched && !listInfo.truncated) {
          runningTasks.clear();
          oneShotTimerIds.clear();
          for (const task of listInfo.tasks) {
            runningTasks.set(task.id, {
              id: task.id,
              summary:
                task.summary ||
                (task.command ? cleanTextPreview(task.command, 90) : undefined) ||
                task.id.split('/').pop() ||
                'Background task',
              command: task.command,
              logPath: task.logPath,
              isDaemon: task.isDaemon,
            });
            if (task.isOneShotTimer) {
              oneShotTimerIds.add(task.id);
            }
          }
        } else {
          const statusInfo = parseManageTaskStatusOutput(rawContent);
          if (statusInfo) {
            if (statusInfo.status === 'running') {
              if (!runningTasks.has(statusInfo.id)) {
                runningTasks.set(statusInfo.id, {
                  id: statusInfo.id,
                  summary: statusInfo.id.split('/').pop() || 'Background task',
                  logPath: statusInfo.logPath,
                  isDaemon: false,
                });
              }
            } else {
              runningTasks.delete(statusInfo.id);
              oneShotTimerIds.delete(statusInfo.id);
            }
          }
        }
      }

      const cleaned = rawContent
        .replace(/^(?:Created At:.*\n|Completed At:.*\n)+/gm, '')
        .trim()
        .slice(0, 8000);

      if (pendingQuestionBlock) {
        applyAntigravityQuestionAnswers(pendingQuestionBlock, cleaned);
        pendingQuestionBlock = null;
        continue;
      }

      const target = pendingOutputBlocks.shift() ?? null;
      if (target && cleaned) {
        target.output = cleaned;
      }

      // Extract original filename from `read_file` / tool args so Lightbox shows e.g. `ks-zoom-matrix.png`
      // while the image path points to Antigravity's immutable per-step snapshot (`step_343_media_0.png`).
      let argPath: string | undefined;
      if (target?.type === 'tool_call' && target.args) {
        try {
          const parsedArgs = JSON.parse(target.args) as Record<string, unknown>;
          const rawArgPath = parsedArgs.Path ?? parsedArgs.path ?? parsedArgs.filePath;
          if (typeof rawArgPath === 'string') {
            const stripped = rawArgPath.trim().replace(/^"|"$/g, '').trim();
            if (stripped) argPath = stripped.replace(/^file:\/\//i, '');
          }
        } catch {
          // ignore malformed JSON args
        }
      }
      const argDisplayName = argPath ? path.basename(argPath) : undefined;

      const stepMedia: Array<{
        kind: 'image' | 'video';
        path: string;
        name?: string;
        mimeType?: string;
      }> = [];
      for (const m of genericMediaArr) {
        const mo = m as Record<string, unknown>;
        if (typeof mo?.uri !== 'string' || !mo.uri.trim()) continue;
        let resolvedPath = mo.uri.trim();
        if (/^file:\/\//i.test(resolvedPath)) {
          try {
            resolvedPath = decodeURIComponent(new URL(resolvedPath).pathname);
          } catch {
            resolvedPath = resolvedPath.replace(/^file:\/\//i, '');
          }
        }
        const mime = String(mo.mime_type || '').toLowerCase();
        const displayName =
          argDisplayName ||
          (typeof mo.name === 'string' && mo.name.trim() ? mo.name.trim() : path.basename(resolvedPath));
        if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(resolvedPath)) {
          stepMedia.push({
            kind: 'video',
            path: resolvedPath,
            name: displayName,
            mimeType: mime.startsWith('video/') ? mime : undefined,
          });
        } else if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(resolvedPath)) {
          stepMedia.push({
            kind: 'image',
            path: resolvedPath,
            name: displayName,
            mimeType: mime.startsWith('image/') ? mime : undefined,
          });
        }
      }

      // Fallback if a transcript recorded "Showing binary file of type image/..." without a `media` array
      if (stepMedia.length === 0 && argPath && /^Showing binary file of type (image|video)\//im.test(cleaned)) {
        const mimeMatch = cleaned.match(/^Showing binary file of type ((image|video)\/[^\s]+)/im);
        const kind = mimeMatch?.[2]?.toLowerCase() === 'video' ? 'video' : 'image';
        stepMedia.push({
          kind,
          path: argPath,
          name: argDisplayName || path.basename(argPath),
          mimeType: mimeMatch?.[1]?.toLowerCase(),
        });
      }

      if (stepMedia.length > 0) {
        if (target?.type === 'tool_call') {
          target.media = stepMedia;
        }
        const inlineMediaBlocks: UnifiedBlock[] = stepMedia.map((item) =>
          item.kind === 'video'
            ? { type: 'video', path: item.path, name: item.name, mimeType: item.mimeType }
            : { type: 'image', path: item.path, name: item.name }
        );
        if (!currentAssistant) {
          currentAssistant = {
            id: uniqueId(`agy-a-${obj.step_index ?? seq++}`),
            role: 'assistant',
            timestamp: ts,
            blocks: inlineMediaBlocks,
          };
          messages.push(currentAssistant);
        } else {
          const existingMediaPaths = new Set(
            currentAssistant.blocks
              .filter(
                (b): b is Extract<UnifiedBlock, { type: 'image' | 'video' }> =>
                  b.type === 'image' || b.type === 'video'
              )
              .map((b) => b.path)
          );
          for (const mb of inlineMediaBlocks) {
            if (mb.type === 'image' || mb.type === 'video') {
              if (existingMediaPaths.has(mb.path)) continue;
              existingMediaPaths.add(mb.path);
            }
            currentAssistant.blocks.push(mb);
          }
          currentAssistant.timestamp = ts;
        }
      }
      continue;
    }

    if (stepType === 'PLANNER_RESPONSE') {
      if (pendingQuestionBlock) {
        pendingQuestionBlock.answered = true;
        pendingQuestionBlock = null;
      }
      const blocks: UnifiedBlock[] = [];
      if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
        blocks.push({ type: 'thinking', text: obj.thinking.trim() });
      }
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      lastPlannerHadToolCalls = toolCalls.length > 0;
      pendingBgCmdMeta = [];
      const deferredQuestionBlocks: Array<Extract<UnifiedBlock, { type: 'question' }>> = [];

      for (const tc of toolCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const t = tc as Record<string, unknown>;
        const name = String(t.name || 'tool');
        const argsObj = (t.args ?? {}) as Record<string, unknown>;

        if (name === 'manage_task' && String(argsObj.Action ?? '').replace(/^"|"$/g, '') === 'kill') {
          const tid = String(argsObj.TaskId ?? '').replace(/^"|"$/g, '');
          if (tid) {
            runningTasks.delete(tid);
            oneShotTimerIds.delete(tid);
          }
        }

        if (name === 'run_command' || name === 'schedule') {
          const rawSummary = String(
            argsObj.toolSummary ?? argsObj.CommandLine ?? argsObj.Prompt ?? name
          ).replace(/^"|"$/g, '');
          const rawCmd =
            name === 'schedule'
              ? buildSchedulePendingCommand(argsObj)
              : typeof argsObj.CommandLine === 'string'
                ? argsObj.CommandLine.replace(/^"|"$/g, '')
                : undefined;
          const isOneShotTimer =
            name === 'schedule' &&
            argsObj.DurationSeconds !== undefined &&
            !argsObj.CronExpression;
          pendingBgCmdMeta.push({
            summary: rawSummary,
            command: rawCmd,
            toolKind: name === 'schedule' ? 'schedule' : 'run_command',
            isDaemon: String(argsObj.IsDaemon) === 'true',
            isOneShotTimer,
          });
        }

        if (name === 'update_focus') {
          if (typeof argsObj.focus === 'string' && argsObj.focus.trim()) {
            latestFocus = argsObj.focus.trim().replace(/^"|"$/g, '');
          }
          pendingOutputBlocks.push(null);
          continue;
        }

        if (name === 'update_steps') {
          const parsedSteps = parseMaybeJson(argsObj.steps);
          if (Array.isArray(parsedSteps)) {
            latestSteps = parsedSteps
              .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
              .map((s) => ({
                title: String(s.title ?? ''),
                status: (['pending', 'in_progress', 'done', 'skipped', 'failed'].includes(
                  String(s.status)
                )
                  ? String(s.status)
                  : 'pending') as LiveStepItem['status'],
              }))
              .filter((s) => s.title);
          }
          pendingOutputBlocks.push(null);
          continue;
        }

        if (name === 'ask_question') {
          const parsedQ = parseMaybeJson(argsObj.questions);
          if (Array.isArray(parsedQ) && parsedQ.length > 0) {
            const qBlock: Extract<UnifiedBlock, { type: 'question' }> = {
              type: 'question',
              questions: parsedQ.map((q) => {
                const qo = (q ?? {}) as Record<string, unknown>;
                return {
                  question: String(qo.question ?? ''),
                  options: Array.isArray(qo.options) ? qo.options.map(String) : [],
                  multiSelect: Boolean(qo.is_multi_select),
                };
              }),
            };
            deferredQuestionBlocks.push(qBlock);
            pendingQuestionBlock = qBlock;
            continue;
          }
        }

        if (name === 'run_command') {
          const cmdBlock: Extract<UnifiedBlock, { type: 'command' }> = {
            type: 'command',
            command: String(argsObj.CommandLine ?? JSON.stringify(argsObj)),
            status: 'completed',
          };
          blocks.push(cmdBlock);
          pendingOutputBlocks.push(cmdBlock);
        } else if (name === 'write_file' || name === 'edit_file') {
          blocks.push({
            type: 'file_change',
            changes: [
              {
                path: String(argsObj.Path ?? 'file'),
                kind: name === 'write_file' ? 'write' : 'edit',
                diff:
                  typeof argsObj.Replacement === 'string'
                    ? `+ ${argsObj.Replacement.slice(0, 600)}`
                    : undefined,
              },
            ],
          });
          pendingOutputBlocks.push(null);
        } else if (name === 'search_web') {
          blocks.push({
            type: 'web_search',
            query: String(argsObj.query ?? 'Web search'),
          });
          pendingOutputBlocks.push(null);
        } else {
          const tcBlock: Extract<UnifiedBlock, { type: 'tool_call' }> = {
            type: 'tool_call',
            name,
            args: JSON.stringify(argsObj, null, 2).slice(0, 3000),
            status: 'completed',
          };
          blocks.push(tcBlock);
          pendingOutputBlocks.push(tcBlock);
        }
      }

      if (typeof obj.content === 'string' && obj.content.trim()) {
        blocks.push(...extractLocalMarkdownImageBlocks(obj.content));
      }
      // Always place ask_question cards AFTER the planner's prose so the question panel sits
      // at the bottom of the turn rather than above the text introducing it.
      if (deferredQuestionBlocks.length > 0) {
        blocks.push(...deferredQuestionBlocks);
      }
      if (blocks.length > 0) {
        if (!currentAssistant) {
          currentAssistant = {
            id: uniqueId(`agy-a-${obj.step_index ?? seq++}`),
            role: 'assistant',
            timestamp: ts,
            blocks,
          };
          messages.push(currentAssistant);
        } else {
          currentAssistant.blocks.push(...blocks);
          currentAssistant.timestamp = ts;
        }
      }
    }
  }

  const hasInProgressStep = Boolean(latestSteps?.some((s) => s.status === 'in_progress'));
  const nowMs = Date.now();
  const recentlyModified = nowMs - sourceMtimeMs < 35_000;
  const baseWorking =
    !meta?.suppressUnresolvedTasks &&
    recentlyModified &&
    (hasInProgressStep ||
      lastStepType === 'GENERIC' ||
      lastStepType === 'SYSTEM_MESSAGE' ||
      lastStepType === 'USER_INPUT' ||
      (lastStepType === 'PLANNER_RESPONSE' && lastPlannerHadToolCalls));

  const maxQuietMs = meta?.taskLogMaxQuietMs ?? DEFAULT_BG_TASK_LOG_MAX_QUIET_MS;
  const runningTasksList = meta?.suppressUnresolvedTasks
    ? []
    : Array.from(runningTasks.values()).filter((task) => {
        if (task.isDaemon) return true;
        if (meta?.trustUnresolvedTasks) return true;
        // Prune ghost non-daemon tasks (e.g. from aborted/forked turns whose completion message never landed)
        if (task.logPath) {
          try {
            const logMtime = fs.statSync(task.logPath).mtimeMs;
            if (nowMs - logMtime > maxQuietMs) return false;
          } catch {
            // If log file no longer exists, drop once the session has gone idle
            if (!baseWorking) return false;
          }
        }
        return true;
      });

  const hasActiveNonDaemonTask = runningTasksList.some((task) => !task.isDaemon);
  const awaitingUserQuestion = Boolean(pendingQuestionBlock && !pendingQuestionBlock.answered);
  const isWorking = !awaitingUserQuestion && (baseWorking || hasActiveNonDaemonTask);

  const liveActivity: LiveActivityState = {
    isWorking,
    focus: isWorking ? latestFocus : undefined,
    // Only surface active step checklists while the turn is actually working so
    // an aborted/errored turn never leaves a stale in-progress spinner behind.
    steps: isWorking ? latestSteps : undefined,
    runningTasks: runningTasksList.length > 0 ? runningTasksList : undefined,
    lastEventAt,
  };

  const sliced = messages.length > limit ? messages.slice(messages.length - limit) : messages;
  const truncated = Boolean(meta?.truncated);
  let totalCount = messages.length;
  if (truncated) {
    const ratio =
      meta?.fileSize && meta?.bytesRead && meta.bytesRead > 0
        ? meta.fileSize / meta.bytesRead
        : 2;
    totalCount = Math.max(messages.length + 1, Math.round(messages.length * ratio));
  }

  const stats = computeAntigravitySessionStats(lines);
  if (stats && truncated) stats.partial = true;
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

interface ProtoField {
  field: number;
  wireType: number;
  bytes?: Buffer;
}

function readProtoVarint(buf: Buffer, offset: number): { value: number; next: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 64) {
    const b = buf[pos++];
    if (shift < 49) {
      result += (b & 0x7f) * 2 ** shift;
    }
    if ((b & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7;
  }
  return null;
}

function parseProtoFields(buf: Buffer): ProtoField[] {
  const out: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readProtoVarint(buf, pos);
    if (!tagRes || tagRes.value <= 0) break;
    pos = tagRes.next;
    const wireType = tagRes.value & 7;
    const field = Math.floor(tagRes.value / 8);
    if (wireType === 0) {
      const v = readProtoVarint(buf, pos);
      if (!v) break;
      pos = v.next;
      out.push({ field, wireType });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
      out.push({ field, wireType });
    } else if (wireType === 2) {
      const lenRes = readProtoVarint(buf, pos);
      if (!lenRes || lenRes.value < 0 || pos + lenRes.value > buf.length) break;
      const start = lenRes.next;
      const end = start + lenRes.value;
      if (end > buf.length) break;
      out.push({ field, wireType, bytes: buf.subarray(start, end) });
      pos = end;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
      out.push({ field, wireType });
    } else {
      break;
    }
  }
  return out;
}

/**
 * Decodes an Antigravity `.system_generated/messages/<uuid>.json` base64
 * `stepPayload` protobuf (CortexStep -> field 19 UserInputStep -> field 2 text,
 * field 3 text chunks, field 9 media attachments).
 */
export function decodeAntigravityStepPayload(base64Payload: string): {
  text: string;
  attachments: ImageAttachment[];
} {
  if (!base64Payload) return { text: '', attachments: [] };
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Payload, 'base64');
  } catch {
    return { text: '', attachments: [] };
  }
  if (buf.length === 0) return { text: '', attachments: [] };

  let primaryText = '';
  const fallbackChunks: string[] = [];
  const attachments: ImageAttachment[] = [];

  for (const top of parseProtoFields(buf)) {
    if (top.field !== 19 || top.wireType !== 2 || !top.bytes) continue;
    for (const sub of parseProtoFields(top.bytes)) {
      if (sub.field === 2 && sub.wireType === 2 && sub.bytes) {
        const s = sub.bytes.toString('utf8').trim();
        if (s) primaryText = s;
      } else if (sub.field === 3 && sub.wireType === 2 && sub.bytes) {
        for (const itemField of parseProtoFields(sub.bytes)) {
          if (itemField.field === 1 && itemField.wireType === 2 && itemField.bytes) {
            const chunk = itemField.bytes.toString('utf8');
            if (chunk) fallbackChunks.push(chunk);
          }
        }
      } else if (sub.field === 9 && sub.wireType === 2 && sub.bytes) {
        let mimeType = '';
        let name = '';
        let filePath = '';
        for (const mediaField of parseProtoFields(sub.bytes)) {
          if (mediaField.wireType !== 2 || !mediaField.bytes) continue;
          if (mediaField.field === 1) mimeType = mediaField.bytes.toString('utf8').trim();
          else if (mediaField.field === 4) name = mediaField.bytes.toString('utf8').trim();
          else if (mediaField.field === 5) filePath = mediaField.bytes.toString('utf8').trim();
        }
        if (
          filePath &&
          path.isAbsolute(filePath) &&
          (mimeType.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(filePath))
        ) {
          attachments.push({
            id: `agy-q-att-${attachments.length + 1}`,
            name: name || path.basename(filePath),
            path: filePath,
            mimeType: mimeType || 'image/png',
          });
        }
      }
    }
  }

  const text = (primaryText || fallbackChunks.join('')).trim();
  return { text, attachments };
}

function resolveAntigravityMessagesDir(
  nativeId: string,
  resolvedTranscriptPath?: string | null
): string {
  if (resolvedTranscriptPath) {
    // <brain>/<id>/.system_generated/logs/transcript.jsonl -> <brain>/<id>/.system_generated/messages
    return path.resolve(path.dirname(resolvedTranscriptPath), '..', 'messages');
  }
  for (const root of [AGY_APP_DIR, AGY_CLI_DIR]) {
    const dir = path.join(root, 'brain', nativeId, '.system_generated', 'messages');
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(AGY_APP_DIR, 'brain', nativeId, '.system_generated', 'messages');
}

function readAntigravityReadMap(messagesDir: string): Set<string> {
  const readSet = new Set<string>();
  const readPath = path.join(messagesDir, 'read.json');
  if (!fs.existsSync(readPath)) return readSet;
  try {
    const parsed = JSON.parse(fs.readFileSync(readPath, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === 'string') readSet.add(id);
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [id, flag] of Object.entries(parsed as Record<string, unknown>)) {
        if (flag) readSet.add(id);
      }
    }
  } catch {
    // ignore transient read.json write races
  }
  return readSet;
}

/**
 * Reads pending (unread) user-queued messages persisted by Antigravity Desktop
 * or CLI in `<brain>/<conversation-id>/.system_generated/messages/`.
 */
export function readAntigravityNativeQueue(messagesDir: string | null | undefined): {
  items: QueuedMessageItem[];
  latestMtimeMs: number;
} {
  if (!messagesDir || !fs.existsSync(messagesDir)) {
    return { items: [], latestMtimeMs: 0 };
  }

  let latestMtimeMs = 0;
  try {
    latestMtimeMs = Math.max(latestMtimeMs, fs.statSync(messagesDir).mtimeMs);
    const readPath = path.join(messagesDir, 'read.json');
    if (fs.existsSync(readPath)) {
      latestMtimeMs = Math.max(latestMtimeMs, fs.statSync(readPath).mtimeMs);
    }
  } catch {
    // ignore stat errors
  }

  const readSet = readAntigravityReadMap(messagesDir);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(messagesDir);
  } catch {
    return { items: [], latestMtimeMs };
  }

  const items: QueuedMessageItem[] = [];
  for (const fn of entries) {
    if (!fn.endsWith('.json') || fn === 'read.json') continue;
    const fileId = fn.slice(0, -5);
    if (readSet.has(fileId)) continue;

    const fullPath = path.join(messagesDir, fn);
    try {
      const st = fs.statSync(fullPath);
      latestMtimeMs = Math.max(latestMtimeMs, st.mtimeMs);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const id = typeof obj.id === 'string' && obj.id ? obj.id : fileId;
      if (readSet.has(id)) continue;
      if (obj.sender !== 'user') continue;

      let text = '';
      let attachments: ImageAttachment[] = [];
      if (typeof obj.stepPayload === 'string' && obj.stepPayload) {
        const decoded = decodeAntigravityStepPayload(obj.stepPayload);
        text = decoded.text;
        attachments = decoded.attachments;
      }
      if (!text && typeof obj.content === 'string') {
        text = obj.content.trim();
      }
      if (!text && attachments.length === 0) continue;

      items.push({
        id: `agy-q-${id}`,
        text,
        attachments: attachments.length > 0 ? attachments : undefined,
        createdAt: normalizeTimestamp(obj.timestamp || st.mtimeMs),
        source: 'native',
      });
    } catch {
      // ignore malformed or mid-write message file
    }
  }

  items.sort((a, b) => a.createdAt - b.createdAt);
  return { items, latestMtimeMs };
}

function computeAntigravityMessagesFingerprint(messagesDir: string | null | undefined): string {
  if (!messagesDir || !fs.existsSync(messagesDir)) return 'q0';
  try {
    const readPath = path.join(messagesDir, 'read.json');
    const readStat = fs.existsSync(readPath) ? fs.statSync(readPath) : null;
    const readSet = readAntigravityReadMap(messagesDir);
    const entries = fs.readdirSync(messagesDir);
    const unreadIds: string[] = [];
    for (const fn of entries) {
      if (!fn.endsWith('.json') || fn === 'read.json') continue;
      const id = fn.slice(0, -5);
      if (!readSet.has(id)) unreadIds.push(id);
    }
    unreadIds.sort();
    return `q:${entries.length}:${readStat ? `${readStat.size}:${Math.floor(readStat.mtimeMs)}` : '0'}:${unreadIds.join(',')}`;
  } catch {
    return 'q0';
  }
}

export async function loadAntigravityTranscript(
  nativeId: string,
  transcriptPath: string | undefined,
  limit = 120,
  liveness?: AntigravityTaskLivenessOptions
): Promise<SessionTranscriptResult> {
  const sessionId = `antigravity:${nativeId}`;
  const resolved = resolveAntigravityTranscriptPath(nativeId, transcriptPath);
  const messagesDir = resolveAntigravityMessagesDir(nativeId, resolved);
  const nativeQueue = readAntigravityNativeQueue(messagesDir);

  if (!resolved) {
    return {
      sessionId,
      messages: [],
      totalCount: 0,
      hasMore: false,
      sourceMtimeMs: nativeQueue.latestMtimeMs || Date.now(),
      liveActivity:
        nativeQueue.items.length > 0
          ? {
              isWorking: false,
              queuedMessages: nativeQueue.items,
              lastEventAt: nativeQueue.latestMtimeMs || Date.now(),
            }
          : undefined,
    };
  }

  const readablePath = resolveFullAntigravityTranscriptPath(resolved) ?? resolved;
  const initialBytes = Math.max(1024 * 1024, limit * 24 * 1024);
  const outcome = readProgressiveJsonlTail(
    readablePath,
    (lines, chunkMeta) =>
      parseAntigravityJsonlLines(lines, sessionId, chunkMeta.mtimeMs, limit, {
        truncated: chunkMeta.truncated,
        fileSize: chunkMeta.fileSize,
        bytesRead: lines.reduce((sum, l) => sum + l.length + 1, 0),
        ...liveness,
      }),
    (parsed) => parsed.messages.length >= limit,
    { initialBytes }
  );

  if (!outcome) {
    return {
      sessionId,
      messages: [],
      totalCount: 0,
      hasMore: false,
      sourceMtimeMs: nativeQueue.latestMtimeMs || Date.now(),
      liveActivity:
        nativeQueue.items.length > 0
          ? {
              isWorking: false,
              queuedMessages: nativeQueue.items,
              lastEventAt: nativeQueue.latestMtimeMs || Date.now(),
            }
          : undefined,
    };
  }

  const res = outcome.parsed;
  const trailingError = await readTrailingAntigravityErrorMessage(nativeId, resolved);
  if (trailingError) {
    res.messages = [...res.messages, trailingError];
    res.totalCount += 1;
    if (trailingError.timestamp && trailingError.timestamp > res.sourceMtimeMs) {
      res.sourceMtimeMs = trailingError.timestamp;
    }
    if (res.liveActivity) {
      // The turn stopped at the error, so nothing will collect a foreground command it left
      // running. Listing that command would keep the thread looking busy; daemons stay listed.
      const daemons = res.liveActivity.runningTasks?.filter((t) => t.isDaemon);
      res.liveActivity = {
        ...res.liveActivity,
        isWorking: false,
        focus: undefined,
        steps: undefined,
        runningTasks: daemons && daemons.length > 0 ? daemons : undefined,
      };
    }
  }
  if (nativeQueue.latestMtimeMs > res.sourceMtimeMs) {
    res.sourceMtimeMs = nativeQueue.latestMtimeMs;
  }
  if (nativeQueue.items.length > 0) {
    res.liveActivity = {
      ...(res.liveActivity ?? { isWorking: false }),
      queuedMessages: nativeQueue.items,
    };
  }
  return res;
}

/**
 * Cohesive HarnessDriver encapsulating all Google Antigravity Desktop & CLI
 * integration (discovery, brain transcripts, ACP persistent pool, remote-control).
 */
export function createAntigravityDriver(): HarnessDriver {
  const acpPool = new AgyAcpPool(isAntigravityTranscriptTerminalForAcpReap);
  const lsClient = new AntigravityLsClient();
  const remote = new RemoteAntigravityMirror();
  let activitySink: ((sessionId: string) => void) | null = null;
  let lastDesktopRunning = false;
  let lastExternalCliRunning = false;
  const forkedHints = new Map<string, AntigravityForkHint>();

  const ensureLsSubscription = (nativeId: string): void => {
    lsClient.subscribeAgentState(nativeId, () => {
      activitySink?.(`antigravity:${nativeId}`);
    });
  };

  return {
    async applySessionConfig(session, change) {
      return resultsFor(change, (field, requested) => {
        if (field === 'model') {
          if (!requested.trim()) return { status: 'next_message', value: '', detail: 'Override cleared; the cascade keeps its last model.' };
          return {
            status: 'next_message',
            value: requested.trim(),
            detail: 'Applies to the next message Superharness sends (mapped to the hub\'s planModel; unknown slugs fall back to the recommended model).',
          };
        }
        return {
          status: 'unsupported',
          detail:
            field === 'reasoningEffort'
              ? 'The Antigravity language server takes no per-message reasoning effort; pick a model variant instead.'
              : 'Antigravity exposes no permission mode Superharness can set per conversation.',
        };
      });
    },

    id: 'antigravity',
    displayName: 'Google Antigravity',

    async detect(processes, maxSessions) {
      // Reconnect passively to any surviving detached `agy-acp` daemon from before a
      // Superharness restart so inherited active turns show up immediately on discovery.
      await acpPool.syncFromRunningDaemons().catch(() => {});
      const hubAvailable = lsClient.isHubAvailable();
      lastExternalCliRunning = processes.some(
        (p) =>
          (p.comm === 'agy' || p.args.includes('/agy')) &&
          !/\bacp\b/.test(p.args) &&
          !/\bremote-control\b/.test(p.args)
      );
      const [local, remoteSessions] = await Promise.all([
        detectAntigravity(processes, maxSessions, {
          activeAcpNativeIds: acpPool.getActiveRunIds(),
          wasCancelledAfter: (nativeId, mtimeMs) => acpPool.wasCancelledAfter(nativeId, mtimeMs),
          hubAvailable,
          forkedHints,
        }),
        remote.sessions().catch(() => [] as UnifiedSession[]),
      ]);
      lastDesktopRunning = Boolean(local.detection.desktopAppRunning);
      // Promote any local session whose live hub LS stream reports RUNNING so
      // both parent and subagent rows shimmer immediately before SQLite catches up.
      if (hubAvailable) {
        for (const s of local.sessions) {
          if (
            s.originApp === 'antigravity-cli' ||
            s.status === 'archived' ||
            s.status === 'waiting_input'
          ) {
            continue;
          }
          const observed = lsClient.getObservedStatus(s.nativeId);
          if (observed && observed !== 'CASCADE_RUN_STATUS_IDLE') {
            const trPath = resolveAntigravityTranscriptPath(s.nativeId, s.transcriptPath);
            const tail = inspectAntigravityTail(trPath, s.updatedAt, Date.now(), {
              taskLogMaxQuietMs: EXTERNAL_ENGINE_BG_TASK_LOG_MAX_QUIET_MS,
            });
            if (tail.awaitingQuestion) {
              s.status = 'waiting_input';
              s.isLive = true;
            } else if (!tail.isTerminal) {
              s.status = 'running';
              s.isLive = true;
            }
          }
        }
      }
      // A turn that stopped at an error is over even while the hub or the summaries database
      // still reports it as running. Leaving it "running" would hold queued messages forever.
      await Promise.all(
        local.sessions
          .filter((s) => s.status === 'running')
          .map(async (s) => {
            if (await antigravityTurnEndedInError(s.nativeId, s.transcriptPath)) s.status = 'idle';
          })
      );
      const localIds = new Set(local.sessions.map((s) => s.id));
      const extra = remoteSessions.filter((s) => !localIds.has(s.id));
      if (extra.length === 0) return local;
      const extraTopLevel = extra.filter((s) => !s.isSubagent);
      return {
        detection: {
          ...local.detection,
          activeSessionCount:
            local.detection.activeSessionCount + extraTopLevel.filter((s) => s.isLive).length,
          totalSessionCount: local.detection.totalSessionCount + extraTopLevel.length,
        },
        sessions: [...extra, ...local.sessions],
      };
    },

    async getTranscriptFingerprint(session) {
      const remoteFp = remote.fingerprint(session.id);
      if (remoteFp) return remoteFp;
      const resolved = resolveAntigravityTranscriptPath(session.nativeId, session.transcriptPath);
      const readable = resolveFullAntigravityTranscriptPath(resolved) ?? resolved;
      const messagesDir = resolveAntigravityMessagesDir(session.nativeId, resolved);
      const convDb = resolveAntigravityConversationDbPath(session.nativeId, resolved);
      const convFp = convDb ? computeFileFingerprint(convDb) : '0';
      const acpFlag = acpPool.hasActiveRun(session.nativeId) ? 'acp1' : 'acp0';
      const cancelAt = acpPool.getCancelledAt(session.nativeId);
      return `${computeFileFingerprint(readable)}|${computeAntigravityMessagesFingerprint(messagesDir)}|${convFp}|${acpFlag}|c:${cancelAt}`;
    },

    async loadTranscript(session, limit) {
      if (!remote.isRemote(session.id) && session.tags?.includes('remote-host')) {
        await remote.sessions();
      }
      if (remote.isRemote(session.id)) {
        const res = await remote.loadTranscript(session.id, limit);
        if (res) return res;
      }
      const resolved = resolveAntigravityTranscriptPath(session.nativeId, session.transcriptPath);
      const acpActive = acpPool.hasActiveRun(session.nativeId);
      const hubAvailable = session.originApp !== 'antigravity-cli' && lsClient.isHubAvailable();
      let resolvedMtimeMs = session.updatedAt || 0;
      if (resolved) {
        try {
          resolvedMtimeMs = fs.statSync(resolved).mtimeMs;
        } catch {
          // ignore
        }
      }
      const suppressedByCancel = !acpActive && acpPool.wasCancelledAfter(session.nativeId, resolvedMtimeMs);
      const hasExternalEngine =
        session.originApp === 'antigravity-cli'
          ? lastExternalCliRunning
          : hubAvailable || lastDesktopRunning;
      const liveness: AntigravityTaskLivenessOptions = {
        trustUnresolvedTasks: acpActive,
        suppressUnresolvedTasks: suppressedByCancel,
        taskLogMaxQuietMs: hasExternalEngine
          ? EXTERNAL_ENGINE_BG_TASK_LOG_MAX_QUIET_MS
          : DEFAULT_BG_TASK_LOG_MAX_QUIET_MS,
      };
      const res = await loadAntigravityTranscript(session.nativeId, resolved, limit, liveness);
      if (acpActive && !transcriptEndsInAntigravityError(res)) {
        const tail = resolved
          ? inspectAntigravityTail(resolved, res.sourceMtimeMs, Date.now(), liveness)
          : { isTerminal: false, hasActiveTail: false, awaitingQuestion: false };
        if (!tail.awaitingQuestion && !tail.isTerminal && !res.liveActivity?.isWorking) {
          res.liveActivity = {
            ...(res.liveActivity ?? { isWorking: true }),
            isWorking: true,
            lastEventAt: Math.max(res.liveActivity?.lastEventAt ?? 0, Date.now()),
          };
        }
      }
      // Native live lane: the hub LS agent-state stream drives refreshes
      // (signal-gated inside the client) and supplies working state, so
      // Desktop-side turns mirror here without mtime heuristics. Status
      // comes from already-observed stream signals - no extra RPC here.
      if (hubAvailable) {
        ensureLsSubscription(session.nativeId);
        const status = lsClient.getObservedStatus(session.nativeId);
        // The hub can keep reporting RUNNING after a turn stops at an error; the error wins.
        if (status && !transcriptEndsInAntigravityError(res)) {
          const hasActiveNonDaemonTask = Boolean(
            res.liveActivity?.runningTasks?.some((t) => !t.isDaemon)
          );
          const hubSaysWorking = status !== 'CASCADE_RUN_STATUS_IDLE';
          const tail = resolved
            ? inspectAntigravityTail(resolved, res.sourceMtimeMs, Date.now(), liveness)
            : { isTerminal: false, hasActiveTail: false, awaitingQuestion: false };
          const isWorking =
            !tail.awaitingQuestion && (hasActiveNonDaemonTask || (hubSaysWorking && !tail.isTerminal));
          res.liveActivity = {
            ...(res.liveActivity ?? { isWorking }),
            isWorking,
            focus: isWorking ? res.liveActivity?.focus : undefined,
            steps: isWorking ? res.liveActivity?.steps : undefined,
            lastEventAt: Date.now(),
          };
        }
      }
      return res;
    },

    getGlobalWatchDirs(): HarnessWatchSpec[] {
      return [
        { dir: path.join(AGY_APP_DIR, 'brain') },
        { dir: path.join(AGY_CLI_DIR, 'brain') },
      ];
    },

    getSessionWatchFiles(session: UnifiedSession): string[] {
      if (remote.isRemote(session.id) || session.tags?.includes('remote-host')) {
        return [];
      }
      const tr =
        resolveAntigravityTranscriptPath(session.nativeId, session.transcriptPath) ||
        path.join(
          AGY_APP_DIR,
          'brain',
          session.nativeId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
      const fullTr =
        path.basename(tr) === 'transcript.jsonl'
          ? path.join(path.dirname(tr), 'transcript_full.jsonl')
          : undefined;
      const messagesDir = resolveAntigravityMessagesDir(session.nativeId, tr);
      const convDb = resolveAntigravityConversationDbPath(session.nativeId, tr);
      return [
        tr,
        ...(fullTr ? [fullTr] : []),
        ...(convDb ? [convDb, `${convDb}-wal`] : []),
        messagesDir,
        path.join(messagesDir, 'read.json'),
      ];
    },

    async sendMessage(
      session: UnifiedSession,
      prompt: string,
      attachments: ImageAttachment[] | undefined,
      ctx: DispatchContext,
      opts?: { force?: boolean }
    ): Promise<SendMessageResult> {
      if (remote.isRemote(session.id) || session.tags?.includes('remote-host')) {
        return remote.sendMessage(session, prompt, attachments, ctx);
      }
      const cwd = fs.existsSync(session.cwd) ? session.cwd : os.homedir();
      const runId = crypto.randomBytes(6).toString('hex');
      const originApp =
        session.originApp === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity-app';

      // Desktop sessions with a live hub LS: dispatch exactly as Desktop
      // does (SendUserCascadeMessage into the running cascade) - a true
      // single-writer live attach, so no fork guard is needed on this lane.
      if (originApp === 'antigravity-app' && lsClient.isHubAvailable()) {
        try {
          ensureLsSubscription(session.nativeId);
          // Only cancel a blocked cascade when the very last transcript step is genuinely an
          // unanswered interactive `ask_question` tool call waiting for input — never cancel a
          // running turn on steer.
          const trPath = resolveAntigravityTranscriptPath(session.nativeId, session.transcriptPath);
          const isWaitingQuestion = Boolean(
            trPath && inspectAntigravityTail(trPath, Date.now()).awaitingQuestion
          );
          if (isWaitingQuestion) {
            // Only cancel when the live cascade is still blocked on the question step;
            // wait for the executor to transition to IDLE before sending the answer so
            // `SendUserCascadeMessage` never races the async cancellation.
            const liveStatus = await lsClient.getCascadeStatus(session.nativeId).catch(() => null);
            if (liveStatus !== 'CASCADE_RUN_STATUS_IDLE') {
              await lsClient.cancelInvocation(session.nativeId).catch(() => {});
              await lsClient.waitForCascadeIdle(session.nativeId, 4_000).catch(() => false);
            }
          }
          // Do NOT emit synthetic stream start/done around SendUserCascadeMessage: the RPC
          // returns as soon as the steer/message is accepted into the cascade, NOT when the
          // agent's turn finishes. Emitting `done` here immediately clears working/streaming
          // state on iOS & Desktop and makes a running turn appear interrupted.
          await lsClient.sendUserMessage({
            cascadeId: session.nativeId,
            text: prompt,
            attachments,
            modelSlug: session.model,
          });
          ctx.triggerRefresh(400);
          ctx.triggerRefresh(1800);
          return {
            ok: true,
            runId,
            dispatchedVia: 'Antigravity Desktop (hub LS SendUserCascadeMessage)',
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isAntigravityExecutorBusyError(err)) {
            return { ok: false, holdUntilIdle: true, error: message };
          }
          return { ok: false, error: message };
        }
      }

      try {
        await acpPool.sendPrompt(
          originApp,
          session.id,
          session.nativeId,
          cwd,
          prompt,
          attachments,
          runId,
          ctx.emitStream,
          () => {
            ctx.triggerRefresh(500);
            ctx.triggerRefresh(2000);
          },
          session.model,
          Boolean(opts?.force)
        );
        return {
          ok: true,
          runId,
          dispatchedVia:
            originApp === 'antigravity-app'
              ? 'Antigravity Desktop (ACP — separate engine, Desktop not running)'
              : 'Antigravity CLI (ACP cold resume)',
        };
      } catch (err) {
        if (err instanceof AgentTurnActiveError) {
          return { ok: false, holdUntilIdle: true, error: err.message };
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async startSession(
      req: StartSessionRequest,
      ctx: DispatchContext
    ): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
      const cwd = fs.existsSync(req.cwd) ? req.cwd : os.homedir();
      if (lsClient.isHubAvailable()) {
        try {
          const nativeId = crypto.randomUUID();
          const shId = `antigravity:${nativeId}`;
          await lsClient.startCascade(nativeId);
          ensureLsSubscription(nativeId);
          const promptText = req.prompt?.trim() || '';
          const hasAttachments = Boolean(req.attachments && req.attachments.length > 0);
          if (promptText || hasAttachments) {
            await lsClient.sendUserMessage({
              cascadeId: nativeId,
              text: promptText,
              attachments: req.attachments,
              modelSlug: req.model,
            });
          }
          ctx.triggerRefresh(800);
          ctx.triggerRefresh(2500);
          return { ok: true, sessionId: shId };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      try {
        let originApp: 'antigravity-app' | 'antigravity-cli' = 'antigravity-app';
        let nativeId: string;
        try {
          nativeId = await acpPool.createSession('antigravity-app', cwd, req.model);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/auth(?:entication)?[\s_-]*required|not logged in/i.test(msg)) {
            throw err;
          }
          originApp = 'antigravity-cli';
          nativeId = await acpPool.createSession('antigravity-cli', cwd, req.model);
        }
        const shId = `antigravity:${nativeId}`;
        const promptText = req.prompt?.trim() || '';
        const hasAttachments = Boolean(req.attachments && req.attachments.length > 0);
        if (promptText || hasAttachments) {
          const runId = crypto.randomBytes(6).toString('hex');
          await acpPool.sendPrompt(
            originApp,
            shId,
            nativeId,
            cwd,
            promptText,
            req.attachments,
            runId,
            ctx.emitStream,
            () => ctx.triggerRefresh(),
            req.model
          );
        }
        ctx.triggerRefresh(800);
        return { ok: true, sessionId: shId };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async forkSession(
      session: UnifiedSession,
      ctx: DispatchContext
    ): Promise<{ ok: boolean; sessionId?: string; method?: string; error?: string }> {
      if (remote.isRemote(session.id) || session.tags?.includes('remote-host')) {
        return { ok: false, error: 'This Antigravity session runs on another machine; fork it there.' };
      }
      const cwd = session.cwd && fs.existsSync(session.cwd) ? session.cwd : os.homedir();
      const originApp =
        session.originApp === 'antigravity-cli' ? 'antigravity-cli' : 'antigravity-app';
      try {
        const forkNativeId = await acpPool.forkSession(
          originApp,
          session.nativeId,
          cwd,
          session.model
        );
        forkedHints.set(forkNativeId, {
          cwd,
          model: session.model,
          title: `${session.title} (fork)`.slice(0, 120),
          preview: session.preview,
          createdAt: Date.now(),
        });
        ctx.triggerRefresh(0);
        ctx.triggerRefresh(1200);
        return {
          ok: true,
          sessionId: `antigravity:${forkNativeId}`,
          method: 'Antigravity ACP session/fork',
        };
      } catch (err) {
        return {
          ok: false,
          error: `Antigravity could not fork: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },

    async controlDaemon(
      action: DaemonControlAction,
      ctx: DispatchContext
    ): Promise<{ ok: boolean; output?: string; error?: string }> {
      const bin = await whichBinary('agy');
      if (!bin) return { ok: false, error: 'agy CLI not found' };
      if (action === 'start_remote' || action === 'stop_remote') {
        const sub = action === 'start_remote' ? 'start' : 'stop';
        const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
        const { stdout, stderr } = await execFileAsync(bin, ['remote-control', sub], {
          timeout: 10000,
          env: {
            ...process.env,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
          },
        });
        invalidateAgyRemoteStatusCache();
        ctx.triggerRefresh(1000);
        return {
          ok: true,
          output: (stdout || stderr).trim() || `Antigravity remote-control ${sub}ed`,
        };
      }
      return { ok: false, error: `Action '${action}' not supported for antigravity` };
    },

    async archiveSession(): Promise<null> {
      // Fall back to Superharness local hide-session behavior
      return null;
    },

    async abort(sessionId: string, emitStream: (ev: StreamEvent) => void): Promise<boolean> {
      if (!sessionId.startsWith('antigravity:')) return false;
      if (remote.isRemote(sessionId)) {
        return remote.abort(sessionId, emitStream);
      }
      const nativeId = sessionId.slice('antigravity:'.length);
      if (lsClient.isHubAvailable()) {
        await lsClient.cancelInvocation(nativeId).catch(() => {});
      }
      await acpPool.cancel(nativeId);
      emitStream({ sessionId, runId: 'abort', kind: 'done' });
      activitySink?.(sessionId);
      return true;
    },

    shutdown(): void {
      remote.stop();
      lsClient.closeAll();
      // Disconnect from the persistent `agy-acp` daemon WITHOUT killing `agy acp` so
      // restarting Superharness never interrupts active Antigravity turns or background tasks.
      acpPool.disconnectAll();
    },

    activeHostTurns(): number {
      return acpPool.activeTurnCount();
    },

    async restartHosts(): Promise<string[]> {
      const n = acpPool.closeIdle();
      return n > 0 ? [n === 1 ? 'the agy acp host' : `${n} agy acp hosts`] : [];
    },

    setActivitySink(sink: ((sessionId: string) => void) | null): void {
      activitySink = sink;
      remote.setActivitySink(sink);
      acpPool.setOnExternalActivity(
        sink ? (nativeId) => sink(`antigravity:${nativeId}`) : undefined
      );
    },
  };
}

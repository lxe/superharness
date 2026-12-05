import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SessionTranscriptResult, UnifiedSession } from '../../shared/types';

/**
 * Claude Code asks "Quick safety check: Is this a project you created or one you trust?" the
 * first time it starts in a folder. Until that is answered it writes no `~/.claude/sessions`
 * entry and no transcript, so a tmux session parked there would otherwise be invisible. These
 * helpers find such panes, show them as a chat waiting on a question, and answer the prompt.
 */

const execFileAsync = promisify(execFile);

export const TRUST_YES = 'Yes, I trust this folder';
export const TRUST_NO = 'No, exit';
export const TRUST_PROMPT_TAG = 'trust-prompt';

export interface ClaudeTrustPrompt {
  /** Folder Claude is asking about (from "Accessing workspace:"), empty when not shown. */
  folder: string;
  /** Options in screen order. */
  options: string[];
  /** 0-based index of the focused option (`❯`). */
  focusedIndex: number;
  signature: string;
}

const OPTION_RE = /^\s*(❯)?\s*(?:\d+\.\s*)?(No, exit|Yes, I trust this folder)\s*$/;

export function parseClaudeTrustPrompt(paneText: string): ClaudeTrustPrompt | null {
  const lines = paneText.replace(/\r/g, '').split('\n');
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === '') end--;
  if (end < 0) return null;
  const window = lines.slice(Math.max(0, end - 40), end + 1);
  const bottom = window.slice(-6).join('\n');
  if (!/Enter to confirm/i.test(bottom)) return null;
  const text = window.join('\n');
  if (!/Quick safety check|Do you trust the files in this folder/i.test(text)) return null;
  const options: string[] = [];
  let focusedIndex = 0;
  for (const line of window) {
    const m = line.match(OPTION_RE);
    if (!m) continue;
    if (m[1]) focusedIndex = options.length;
    options.push(m[2]);
  }
  if (!options.includes(TRUST_YES) || !options.includes(TRUST_NO)) return null;

  let folder = '';
  const at = window.findIndex((l) => /Accessing workspace:/i.test(l));
  if (at >= 0) {
    const parts: string[] = [];
    for (let i = at + 1; i < window.length; i++) {
      const t = window[i].trim();
      // The path sits after a blank line and may wrap; it ends at the next blank line.
      if (!t) {
        if (parts.length) break;
        continue;
      }
      if (/^Quick safety check/i.test(t) || /^Do you trust/i.test(t)) break;
      parts.push(t);
    }
    folder = parts.join('');
  }
  return { folder, options, focusedIndex, signature: `trust|${folder}|${focusedIndex}` };
}

/** Maps a typed or tapped answer to the option it picks; null when it picks neither. */
export function trustChoiceFromAnswer(answer: string): typeof TRUST_YES | typeof TRUST_NO | null {
  const a = answer.trim().toLowerCase().replace(/[.!]+$/, '');
  if (!a) return null;
  if (a === TRUST_YES.toLowerCase() || /^(y|yes|trust|i trust|trust it|trust this folder)\b/.test(a)) {
    return TRUST_YES;
  }
  if (a === TRUST_NO.toLowerCase() || /^(n|no|exit|don't trust|do not trust)\b/.test(a)) {
    return TRUST_NO;
  }
  return null;
}

/** tmux keys that move from the focused option to `choice` and confirm it. */
export function trustKeySequence(prompt: ClaudeTrustPrompt, choice: string): string[] {
  const target = prompt.options.indexOf(choice);
  if (target < 0) return [];
  const delta = target - prompt.focusedIndex;
  const keys: string[] = [];
  for (let i = 0; i < Math.abs(delta); i++) keys.push(delta > 0 ? 'Down' : 'Up');
  keys.push('Enter');
  return keys;
}

export function trustPromptQuestion(prompt: ClaudeTrustPrompt): string {
  return prompt.folder
    ? `Claude is asking whether you trust ${prompt.folder}. Claude Code will be able to read, edit and run files there.`
    : 'Claude is asking whether you trust this folder. Claude Code will be able to read, edit and run files there.';
}

export interface ClaudeTrustPane {
  target: string;
  tmuxSessionName: string;
  claudePid: number;
  paneCwd: string;
  prompt: ClaudeTrustPrompt;
}

export interface ProcRow {
  pid: number;
  ppid: number;
  comm: string;
}

/** Parses `ps -A -o pid=,ppid=,args=` (Linux and macOS); `comm` is argv[0]'s basename. */
export function parsePsRows(stdout: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3].trim().split(/\s+/)[0].split('/').pop() || '' });
  }
  return rows;
}

/** The `claude` process running in a pane: the pane's own process or a descendant (depth 3). */
export function findClaudePidInTree(rootPid: number, rows: ProcRow[], depth = 3): number | null {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const walk = (pid: number, d: number): number | null => {
    if (byPid.get(pid)?.comm === 'claude') return pid;
    if (d <= 0) return null;
    for (const r of rows) {
      if (r.ppid !== pid) continue;
      const hit = walk(r.pid, d - 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(rootPid, depth);
}

export type PaneCapture = (target: string) => Promise<string>;

/**
 * Lists local tmux panes whose Claude process is parked on the folder trust prompt. Panes whose
 * Claude pid is in `registeredPids` (it already wrote `~/.claude/sessions/<pid>.json`) are
 * skipped without capturing them.
 */
export async function listLocalClaudeTrustPanes(
  registeredPids: Set<number>,
  capture: PaneCapture
): Promise<ClaudeTrustPane[]> {
  if (process.platform === 'win32') return [];
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync(
      'tmux',
      ['list-panes', '-a', '-F', '#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_pid}\t#{pane_current_path}'],
      { timeout: 2000 }
    ));
  } catch {
    return [];
  }
  let rows: ProcRow[] = [];
  try {
    rows = parsePsRows((await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=,args='], { timeout: 3000 })).stdout);
  } catch {
    return [];
  }
  const sessionsDir = path.join(os.homedir(), '.claude', 'sessions');
  const out: ClaudeTrustPane[] = [];
  for (const row of stdout.split('\n')) {
    const [sessionName, win, pane, pidStr, cwd] = row.split('\t');
    if (!sessionName || !pidStr) continue;
    const claudePid = findClaudePidInTree(Number(pidStr), rows);
    if (!claudePid || registeredPids.has(claudePid)) continue;
    if (fs.existsSync(path.join(sessionsDir, `${claudePid}.json`))) continue;
    const target = `${sessionName}:${win}.${pane}`;
    const prompt = parseClaudeTrustPrompt(await capture(target));
    if (prompt) out.push({ target, tmuxSessionName: sessionName, claudePid, paneCwd: cwd || '', prompt });
  }
  return out;
}

export function trustPaneSessionId(target: string): string {
  return `claude:trust-${crypto.createHash('sha1').update(target).digest('hex').slice(0, 12)}`;
}

export function buildTrustPromptSession(p: ClaudeTrustPane, projectName: string): UnifiedSession {
  const cwd = p.prompt.folder || p.paneCwd;
  const now = Date.now();
  return {
    id: trustPaneSessionId(p.target),
    nativeId: `trust-${p.target}`,
    harness: 'claude-tmux',
    harnessGroup: 'claude',
    title: `${p.tmuxSessionName}: trust this folder?`,
    preview: trustPromptQuestion(p.prompt),
    cwd,
    projectName,
    nativeSection: 'Ungrouped',
    nativeSectionOrder: 9999,
    status: 'waiting_input',
    isLive: true,
    isRemote: false,
    tmuxTarget: p.target,
    tmuxSessionName: p.tmuxSessionName,
    pid: p.claudePid,
    createdAt: now,
    updatedAt: now,
    pinned: false,
    folderId: null,
    tags: ['tmux', TRUST_PROMPT_TAG],
    hidden: false,
    dispatchMode: 'tmux-send',
    liveOwner: 'tmux',
  };
}

export function buildTrustPromptTranscript(
  sessionId: string,
  prompt: ClaudeTrustPrompt
): SessionTranscriptResult {
  return {
    sessionId,
    messages: [
      {
        id: `claude-trust-q:${crypto.createHash('sha1').update(prompt.signature).digest('hex').slice(0, 12)}`,
        role: 'assistant',
        timestamp: Date.now(),
        blocks: [
          {
            type: 'question',
            questions: [{ question: trustPromptQuestion(prompt), options: [TRUST_YES, TRUST_NO] }],
            answered: false,
          },
        ],
      },
    ],
    totalCount: 1,
    hasMore: false,
    sourceMtimeMs: 0,
    liveActivity: { isWorking: false },
  };
}

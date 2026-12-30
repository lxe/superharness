import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SwarmBoardData,
  SwarmBoardMessage,
  SwarmMemberInfo,
  SwarmPlan,
  SwarmPlanThread,
} from '../../shared/types';

const DEFAULT_BRAIN_ROOT = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const DEFAULT_MESSAGE_LIMIT = 150;
const MAX_MESSAGE_LIMIT = 500;
const MENTION_RE = /(?:^|[\s(>])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function extractSwarmMentions(text: string): string[] {
  if (!text || !text.includes('@')) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  let match: RegExpExecArray | null;
  MENTION_RE.lastIndex = 0;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const name = match[1].toLowerCase();
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function stripHarnessPrefix(id: string): string {
  const trimmed = id.trim();
  const idx = trimmed.indexOf(':');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function resolveSwarmDir(
  conversationId: string,
  brainRoot: string,
  parentConversationId?: string
): { swarmDir: string; swarmId: string } | null {
  const candidates = [conversationId, parentConversationId]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map(stripHarnessPrefix);

  for (const cid of candidates) {
    if (!cid || cid.includes('/') || cid.includes('\\') || cid.includes('..')) continue;
    const direct = path.join(brainRoot, cid, '.system_generated', 'swarm');
    if (
      fs.existsSync(path.join(direct, 'board.jsonl')) ||
      fs.existsSync(path.join(direct, 'members.json')) ||
      fs.existsSync(path.join(direct, 'swarm.json'))
    ) {
      return { swarmDir: direct, swarmId: cid };
    }
  }
  return null;
}

function parsePlan(raw: Record<string, unknown> | null): SwarmPlan | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const goal = raw.goal && typeof raw.goal === 'object' ? (raw.goal as Record<string, unknown>) : null;
  const tasks: Record<string, string> = {};
  if (raw.tasks && typeof raw.tasks === 'object' && !Array.isArray(raw.tasks)) {
    for (const [k, v] of Object.entries(raw.tasks as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) tasks[k] = v.trim();
    }
  }
  const threads: SwarmPlanThread[] = [];
  if (Array.isArray(raw.threads)) {
    for (const item of raw.threads) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id : `thread-${threads.length + 1}`;
      const title = typeof obj.title === 'string' ? obj.title : id;
      const threadTasks = Array.isArray(obj.tasks)
        ? obj.tasks.filter((t): t is string => typeof t === 'string')
        : [];
      threads.push({
        id,
        title,
        goal: typeof obj.goal === 'string' ? obj.goal : undefined,
        tasks: threadTasks,
      });
    }
  }
  if (!goal && Object.keys(tasks).length === 0 && threads.length === 0) return undefined;
  return {
    goalTitle: typeof goal?.title === 'string' ? goal.title : undefined,
    goalLine: typeof goal?.line === 'string' ? goal.line : undefined,
    tasks,
    threads,
  };
}

function parseMembers(raw: Record<string, unknown> | null): {
  title?: string;
  members: SwarmMemberInfo[];
} {
  if (!raw || typeof raw !== 'object') return { members: [] };
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined;
  const map = raw.members;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return { title, members: [] };
  }
  const members: SwarmMemberInfo[] = [];
  for (const [name, entry] of Object.entries(map as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const m = entry as Record<string, unknown>;
    members.push({
      name,
      conversationId: typeof m.conversation_id === 'string' ? m.conversation_id : '',
      role: typeof m.role === 'string' ? m.role : name === 'coordinator' ? 'coordinator' : 'worker',
      phase: typeof m.phase === 'string' ? m.phase : typeof m.desired_state === 'string' ? m.desired_state : 'UNKNOWN',
      wakeMode: typeof m.wake_mode === 'string' ? m.wake_mode : 'waiting',
      model:
        (typeof m.applied_model === 'string' && m.applied_model) ||
        (typeof m.model === 'string' && m.model) ||
        (typeof m.desired_model === 'string' && m.desired_model) ||
        undefined,
      workspaceMode: typeof m.workspace_mode === 'string' ? m.workspace_mode : undefined,
      lastReadSeq: typeof m.last_read_seq === 'number' ? m.last_read_seq : undefined,
      waitSince: typeof m.wait_since === 'number' ? m.wait_since : undefined,
      killed: m.killed === true,
    });
  }
  // Coordinator first, then active workers alphabetically, then killed workers.
  members.sort((a, b) => {
    if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
    if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
    if (Boolean(a.killed) !== Boolean(b.killed)) return a.killed ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
  return { title, members };
}

function readBoardMessages(
  boardPath: string,
  limit: number
): { messages: SwarmBoardMessage[]; totalMessages: number; hasMore: boolean } {
  if (!fs.existsSync(boardPath)) {
    return { messages: [], totalMessages: 0, hasMore: false };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(boardPath, 'utf8');
  } catch {
    return { messages: [], totalMessages: 0, hasMore: false };
  }
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const totalMessages = lines.length;
  const startIdx = Math.max(0, totalMessages - limit);
  const messages: SwarmBoardMessage[] = [];
  for (let i = startIdx; i < totalMessages; i++) {
    try {
      const obj = JSON.parse(lines[i]) as Record<string, unknown>;
      const text = typeof obj.text === 'string' ? obj.text : '';
      if (!text && typeof obj.agent !== 'string') continue;
      messages.push({
        seq: typeof obj.seq === 'number' ? obj.seq : i + 1,
        agent: typeof obj.agent === 'string' ? obj.agent : 'unknown',
        text,
        time: typeof obj.time === 'string' ? obj.time : '',
        kind: typeof obj.kind === 'string' ? obj.kind : undefined,
        mentions: extractSwarmMentions(text),
      });
    } catch {
      // skip malformed trailing/partial line
    }
  }
  return { messages, totalMessages, hasMore: startIdx > 0 };
}

/**
 * Reads an Antigravity native swarm's on-disk board (`swarm.json`, `plan.json`, `members.json`,
 * `board.jsonl`) for a conversation (or its parent coordinator conversation).
 */
export function readSwarmBoard(
  conversationId: string,
  opts: {
    brainRoot?: string;
    parentConversationId?: string;
    limit?: number;
  } = {}
): SwarmBoardData | null {
  const brainRoot = opts.brainRoot ?? DEFAULT_BRAIN_ROOT;
  const resolved = resolveSwarmDir(conversationId, brainRoot, opts.parentConversationId);
  if (!resolved) return null;

  const limit = Math.max(1, Math.min(MAX_MESSAGE_LIMIT, Math.round(opts.limit ?? DEFAULT_MESSAGE_LIMIT)));
  const swarmMeta = safeReadJson<Record<string, unknown>>(path.join(resolved.swarmDir, 'swarm.json'));
  const plan = parsePlan(safeReadJson<Record<string, unknown>>(path.join(resolved.swarmDir, 'plan.json')));
  const { title: membersTitle, members } = parseMembers(
    safeReadJson<Record<string, unknown>>(path.join(resolved.swarmDir, 'members.json'))
  );
  const { messages, totalMessages, hasMore } = readBoardMessages(
    path.join(resolved.swarmDir, 'board.jsonl'),
    limit
  );

  const swarmId =
    (typeof swarmMeta?.swarm_id === 'string' && swarmMeta.swarm_id) || resolved.swarmId;
  const title = membersTitle || plan?.goalTitle || 'Swarm Board';
  const createdAt = typeof swarmMeta?.created_at === 'string' ? swarmMeta.created_at : undefined;

  return {
    swarmId,
    title,
    createdAt,
    plan,
    members,
    messages,
    totalMessages,
    hasMore,
  };
}

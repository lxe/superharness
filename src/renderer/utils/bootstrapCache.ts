import type { HarnessDetection, SessionTranscriptResult, UnifiedBlock, UnifiedMessage, UnifiedSession } from '../../shared/types';

const BOOTSTRAP_CACHE_KEY = 'sh:bootstrapCache:v1';
const TRANSCRIPT_SNAPSHOT_KEY = 'sh:transcriptSnapshot:v1';
const MAX_CACHED_SESSIONS = 160;
const MAX_SNAPSHOT_MESSAGES = 24;

export interface CachedBootstrapSnapshot {
  harnesses: HarnessDetection[];
  sessions: UnifiedSession[];
  savedAt: number;
}

export interface CachedTranscriptSnapshot {
  sessionId: string;
  result: SessionTranscriptResult;
  savedAt: number;
}

export function loadBootstrapCache(): CachedBootstrapSnapshot | null {
  try {
    const raw = localStorage.getItem(BOOTSTRAP_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedBootstrapSnapshot> | null;
    if (
      !parsed ||
      !Array.isArray(parsed.sessions) ||
      !Array.isArray(parsed.harnesses) ||
      parsed.sessions.length === 0
    ) {
      return null;
    }
    return {
      harnesses: parsed.harnesses,
      sessions: parsed.sessions,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function saveBootstrapCache(
  harnesses: HarnessDetection[],
  sessions: UnifiedSession[]
): void {
  if (sessions.length === 0) return;
  try {
    // Keep pinned, live, and most recently updated sessions within a lean storage budget.
    const ranked = [...sessions]
      .sort((a, b) => {
        if (Boolean(a.pinnedToTop) !== Boolean(b.pinnedToTop)) return a.pinnedToTop ? -1 : 1;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, MAX_CACHED_SESSIONS);
    // The cache is shown before discovery finishes; working and background states from the
    // last run would be stale by then, so they are not kept.
    const settled = ranked.map((s) =>
      s.status === 'running' || s.isLive || s.backgroundTasks
        ? { ...s, status: s.status === 'running' ? ('idle' as const) : s.status, isLive: false, backgroundTasks: undefined }
        : s
    );
    const payload: CachedBootstrapSnapshot = {
      harnesses,
      sessions: settled,
      savedAt: Date.now(),
    };
    localStorage.setItem(BOOTSTRAP_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

function sanitizeBlockForStorage(block: UnifiedBlock): UnifiedBlock {
  if (block.type === 'image') {
    // Strip large inline base64 data URLs; local files re-resolve via sh-media://path
    if (block.path) {
      return { type: 'image', path: block.path, name: block.name };
    }
    return {
      type: 'image',
      path: block.path,
      name: block.name,
      dataUrl: block.dataUrl && block.dataUrl.length <= 4096 ? block.dataUrl : undefined,
    };
  }
  if (block.type === 'text' && block.text.length > 8000) {
    return { ...block, text: block.text.slice(0, 8000) };
  }
  if (block.type === 'thinking' && block.text.length > 4000) {
    return { ...block, text: block.text.slice(0, 4000) };
  }
  return block;
}

function sanitizeMessageForStorage(msg: UnifiedMessage): UnifiedMessage {
  return {
    ...msg,
    blocks: msg.blocks.slice(0, 24).map(sanitizeBlockForStorage),
  };
}

export function loadTranscriptSnapshot(sessionId: string): SessionTranscriptResult | null {
  if (!sessionId || sessionId.startsWith('draft:') || sessionId === 'master:root') return null;
  try {
    const raw = localStorage.getItem(TRANSCRIPT_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedTranscriptSnapshot> | null;
    if (!parsed || parsed.sessionId !== sessionId || !parsed.result || !Array.isArray(parsed.result.messages)) {
      return null;
    }
    return parsed.result;
  } catch {
    return null;
  }
}

export function saveTranscriptSnapshot(sessionId: string, result: SessionTranscriptResult): void {
  if (!sessionId || sessionId.startsWith('draft:') || sessionId === 'master:root') return;
  if (!Array.isArray(result.messages) || result.messages.length === 0) return;
  try {
    const trimmedMessages = result.messages
      .slice(-MAX_SNAPSHOT_MESSAGES)
      .map(sanitizeMessageForStorage);
    const payload: CachedTranscriptSnapshot = {
      sessionId,
      result: {
        ...result,
        messages: trimmedMessages,
        // Never persist stale in-progress spinner state across a cold restart
        liveActivity: result.liveActivity
          ? { ...result.liveActivity, isWorking: false }
          : undefined,
      },
      savedAt: Date.now(),
    };
    localStorage.setItem(TRANSCRIPT_SNAPSHOT_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

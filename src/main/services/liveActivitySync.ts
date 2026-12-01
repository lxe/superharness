import type { UnifiedSession } from '../../shared/types';
import type {
  LiveActivityContentState,
  LiveActivityItem,
  LiveActivityPushPayload,
} from './pushNotifier';

export interface OpenQuestionInfo {
  detail: string;
  sinceMs: number;
}

export interface LiveActivitySnapshotInput {
  sessions: UnifiedSession[];
  workingSessionIds: Iterable<string>;
  openQuestionsBySession: ReadonlyMap<string, OpenQuestionInfo>;
  focusBySession?: ReadonlyMap<string, string>;
  runStartedAtBySession?: ReadonlyMap<string, number>;
  nowMs?: number;
}

export interface LiveActivitySnapshot {
  isActive: boolean;
  contentState: LiveActivityContentState;
  fingerprint: string;
  alertTitle: string;
  alertBody: string;
}

const MAX_ITEMS = 2;
const MAX_TITLE_LEN = 48;
const MAX_DETAIL_LEN = 72;
const DONE_LINGER_SECONDS = 20;
const STEADY_UPDATE_DEBOUNCE_MS = 1500;

function trimText(value: string | undefined, maxLen: number, fallback: string): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Pure aggregator shared by the host Live Activity sync loop and tests.
 *
 * Ergonomic rules:
 * - Only top-level sessions count toward headline numbers; nested subagents fold into
 *   their parent so spawning background helpers doesn't noisily inflate the count.
 * - Sessions needing user input (`waiting_input` or an open unanswered question) take
 *   priority over purely working sessions and are never double-counted in `workingCount`.
 * - Up to 2 highest-priority items are emitted so the Lock Screen and Dynamic Island
 *   stay scannable and well under APNs' 4 KB payload cap.
 */
export function buildLiveActivitySnapshot(input: LiveActivitySnapshotInput): LiveActivitySnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const workingRaw = new Set<string>(input.workingSessionIds);

  const sessionsById = new Map<string, UnifiedSession>();
  for (const s of input.sessions) {
    sessionsById.set(s.id, s);
  }

  // Fold subagents onto their parent top-level session when the parent exists.
  const resolveTopLevel = (sessionId: string): UnifiedSession | null => {
    let cur = sessionsById.get(sessionId);
    if (!cur) return null;
    let hops = 0;
    while (cur.isSubagent && cur.parentSessionId && hops < 4) {
      const parent = sessionsById.get(cur.parentSessionId);
      if (!parent) break;
      cur = parent;
      hops += 1;
    }
    if (cur.id.startsWith('master:') || cur.hidden || cur.status === 'archived') return null;
    if (cur.isSubagent) return null;
    return cur;
  };

  const attentionMap = new Map<string, { session: UnifiedSession; detail: string; sinceMs: number }>();
  const workingMap = new Map<string, { session: UnifiedSession; detail: string; sinceMs: number }>();

  const noteAttention = (sessionId: string, explicitDetail?: string, sinceMs?: number) => {
    const top = resolveTopLevel(sessionId);
    if (!top) return;
    const prev = attentionMap.get(top.id);
    const detail = trimText(
      explicitDetail || input.openQuestionsBySession.get(top.id)?.detail || prev?.detail,
      MAX_DETAIL_LEN,
      'Needs your input'
    );
    const resolvedSince = Math.min(
      prev?.sinceMs ?? Number.POSITIVE_INFINITY,
      sinceMs ?? top.updatedAt ?? nowMs
    );
    attentionMap.set(top.id, {
      session: top,
      detail,
      sinceMs: Number.isFinite(resolvedSince) ? resolvedSince : nowMs,
    });
  };

  const noteWorking = (sessionId: string) => {
    const top = resolveTopLevel(sessionId);
    if (!top) return;
    const startedMs =
      input.runStartedAtBySession?.get(top.id) ??
      input.runStartedAtBySession?.get(sessionId) ??
      top.updatedAt ??
      nowMs;
    const focus = input.focusBySession?.get(top.id) ?? input.focusBySession?.get(sessionId);
    const prev = workingMap.get(top.id);
    workingMap.set(top.id, {
      session: top,
      detail: trimText(focus || prev?.detail, MAX_DETAIL_LEN, 'Working'),
      sinceMs: Math.min(prev?.sinceMs ?? startedMs, startedMs),
    });
  };

  // 1. Open unanswered questions detected from live transcripts.
  for (const [sid, info] of input.openQuestionsBySession.entries()) {
    noteAttention(sid, info.detail, info.sinceMs);
  }

  // 2. Sessions discovered as waiting_input or running.
  for (const s of input.sessions) {
    if (s.id.startsWith('master:') || s.hidden || s.status === 'archived') continue;
    if (s.status === 'waiting_input') {
      noteAttention(s.id, input.focusBySession?.get(s.id), s.updatedAt);
    } else if (s.status === 'running' || workingRaw.has(s.id)) {
      noteWorking(s.id);
    }
  }

  // 3. Any additional IDs currently streaming/working in memory.
  for (const sid of workingRaw) {
    if (!attentionMap.has(sid)) {
      noteWorking(sid);
    }
  }

  // Attention takes priority: never double-count a session as both waiting and working.
  for (const attId of attentionMap.keys()) {
    workingMap.delete(attId);
  }

  const attentionList = Array.from(attentionMap.values()).sort(
    (a, b) => (b.session.updatedAt || b.sinceMs) - (a.session.updatedAt || a.sinceMs)
  );
  const workingList = Array.from(workingMap.values()).sort(
    (a, b) => (b.session.updatedAt || b.sinceMs) - (a.session.updatedAt || a.sinceMs)
  );

  const attentionCount = attentionList.length;
  const workingCount = workingList.length;
  const isActive = attentionCount > 0 || workingCount > 0;

  const toItem = (
    entry: { session: UnifiedSession; detail: string; sinceMs: number },
    needsAttention: boolean
  ): LiveActivityItem => ({
    id: entry.session.id.slice(0, 96),
    title: trimText(entry.session.title || entry.session.projectName, MAX_TITLE_LEN, 'Agent'),
    harness: entry.session.harnessGroup || entry.session.harness || 'master',
    needsAttention,
    detail: entry.detail,
    startedAtEpoch: Math.floor(Math.min(entry.sinceMs, nowMs) / 1000),
  });

  const prioritizedItems: LiveActivityItem[] = [
    ...attentionList.map((e) => toItem(e, true)),
    ...workingList.map((e) => toItem(e, false)),
  ].slice(0, MAX_ITEMS);

  const allSinceMs = [...attentionList, ...workingList].map((e) => e.sinceMs);
  const earliestMs = allSinceMs.length > 0 ? Math.min(...allSinceMs, nowMs) : nowMs;
  const startedAtEpoch = Math.floor(earliestMs / 1000);

  const phase: LiveActivityContentState['phase'] =
    attentionCount > 0 ? 'attention' : workingCount > 0 ? 'working' : 'done';

  let deepLinkSessionId: string | null = null;
  if (attentionList.length > 0) {
    deepLinkSessionId = attentionList[0].session.id;
  } else if (workingList.length === 1) {
    deepLinkSessionId = workingList[0].session.id;
  }

  const contentState: LiveActivityContentState = {
    phase,
    workingCount,
    attentionCount,
    startedAtEpoch: isActive ? startedAtEpoch : nowSec,
    items: prioritizedItems,
    deepLinkSessionId,
    completedCount: 0,
  };

  // Fingerprint ignores minor clock drift on startedAtEpoch so steady runs don't re-push.
  const fingerprint = JSON.stringify({
    phase: contentState.phase,
    workingCount: contentState.workingCount,
    attentionCount: contentState.attentionCount,
    deepLinkSessionId: contentState.deepLinkSessionId,
    items: contentState.items.map((it) => ({
      id: it.id,
      title: it.title,
      harness: it.harness,
      needsAttention: it.needsAttention,
      detail: it.detail,
    })),
  });

  let alertTitle = 'Superharness';
  let alertBody = 'Agent activity started';
  if (attentionCount > 0) {
    const first = attentionList[0];
    alertTitle =
      attentionCount === 1
        ? `${trimText(first.session.title, 48, 'Agent')} needs input`
        : `${attentionCount} agents need input`;
    alertBody = first.detail;
  } else if (workingCount === 1) {
    const first = workingList[0];
    alertTitle = trimText(first.session.title, 48, 'Agent working');
    alertBody = first.detail === 'Working' ? 'Agent is working' : first.detail;
  } else if (workingCount > 1) {
    alertTitle = `${workingCount} agents working`;
    alertBody = prioritizedItems.map((i) => i.title).join(' · ');
  }

  return {
    isActive,
    contentState,
    fingerprint,
    alertTitle,
    alertBody,
  };
}

export interface LiveActivitySyncDeps {
  getMachineName: () => string;
  send: (payload: LiveActivityPushPayload) => Promise<unknown>;
  debounceMs?: number;
  doneLingerSeconds?: number;
}

/**
 * Stateful coordinator that observes Superharness session activity on the host and
 * drives the phone's iOS Live Activity via APNs push-to-start, live updates, and
 * auto-dismissing completion (`done` for ~20s).
 */
export class LiveActivitySyncService {
  private openQuestions = new Map<string, OpenQuestionInfo>();
  private focusBySession = new Map<string, string>();
  private runStartedAt = new Map<string, number>();

  private activeBurstSessions = new Set<string>();
  private isActivityActive = false;
  private lastAttentionCount = 0;
  private lastSentFingerprint = '';
  private pendingTimer: NodeJS.Timeout | null = null;
  private pendingSnapshot: LiveActivitySnapshot | null = null;

  private readonly debounceMs: number;
  private readonly doneLingerSeconds: number;

  constructor(private readonly deps: LiveActivitySyncDeps) {
    this.debounceMs = deps.debounceMs ?? STEADY_UPDATE_DEBOUNCE_MS;
    this.doneLingerSeconds = deps.doneLingerSeconds ?? DONE_LINGER_SECONDS;
  }

  noteSessionWorking(sessionId: string, nowMs = Date.now()): void {
    if (!sessionId || sessionId.startsWith('master:')) return;
    if (!this.runStartedAt.has(sessionId)) {
      this.runStartedAt.set(sessionId, nowMs);
    }
    this.openQuestions.delete(sessionId);
  }

  noteSessionFocus(sessionId: string, focus: string | undefined): void {
    if (!sessionId) return;
    const cleaned = focus?.trim();
    if (cleaned) {
      this.focusBySession.set(sessionId, cleaned);
    } else {
      this.focusBySession.delete(sessionId);
    }
  }

  noteOpenQuestion(sessionId: string, detail: string, nowMs = Date.now()): void {
    if (!sessionId || sessionId.startsWith('master:')) return;
    const existing = this.openQuestions.get(sessionId);
    this.openQuestions.set(sessionId, {
      detail: detail.trim() || 'Needs your input',
      sinceMs: existing?.sinceMs ?? nowMs,
    });
  }

  clearOpenQuestion(sessionId: string): void {
    this.openQuestions.delete(sessionId);
  }

  reconcile(
    sessions: UnifiedSession[],
    workingSessionIds: Iterable<string>,
    nowMs = Date.now()
  ): void {
    const workingSet = new Set<string>(workingSessionIds);
    for (const s of sessions) {
      if (!s.id.startsWith('master:') && s.status === 'running') {
        workingSet.add(s.id);
      }
    }

    // Track stable start timestamps for active runs; clear finished ones.
    for (const sid of workingSet) {
      if (!this.runStartedAt.has(sid)) {
        this.runStartedAt.set(sid, nowMs);
      }
    }
    for (const sid of Array.from(this.runStartedAt.keys())) {
      if (!workingSet.has(sid) && !this.openQuestions.has(sid)) {
        this.runStartedAt.delete(sid);
        this.focusBySession.delete(sid);
      }
    }

    // Drop stale open-question entries for sessions that disappeared or archived.
    const knownIds = new Set(sessions.map((s) => s.id));
    for (const sid of Array.from(this.openQuestions.keys())) {
      const s = sessions.find((x) => x.id === sid);
      if (!knownIds.has(sid) || s?.status === 'archived') {
        this.openQuestions.delete(sid);
      }
    }

    const snapshot = buildLiveActivitySnapshot({
      sessions,
      workingSessionIds: workingSet,
      openQuestionsBySession: this.openQuestions,
      focusBySession: this.focusBySession,
      runStartedAtBySession: this.runStartedAt,
      nowMs,
    });

    if (snapshot.isActive) {
      for (const it of snapshot.contentState.items) {
        this.activeBurstSessions.add(it.id);
      }
      const isFreshStart = !this.isActivityActive;
      const attentionIncreased = snapshot.contentState.attentionCount > this.lastAttentionCount;
      this.isActivityActive = true;
      this.lastAttentionCount = snapshot.contentState.attentionCount;

      if (snapshot.fingerprint === this.lastSentFingerprint && !isFreshStart) {
        return;
      }

      if (isFreshStart || attentionIncreased || this.debounceMs <= 0) {
        this.clearPendingTimer();
        this.dispatchSync(snapshot);
      } else {
        this.pendingSnapshot = snapshot;
        if (!this.pendingTimer) {
          this.pendingTimer = setTimeout(() => {
            this.pendingTimer = null;
            const next = this.pendingSnapshot;
            this.pendingSnapshot = null;
            if (next && this.isActivityActive && next.fingerprint !== this.lastSentFingerprint) {
              this.dispatchSync(next);
            }
          }, this.debounceMs);
          this.pendingTimer.unref?.();
        }
      }
      return;
    }

    // Transitioning active -> idle: end immediately with ~20s "Done" linger.
    if (this.isActivityActive) {
      this.clearPendingTimer();
      const completedCount = Math.max(1, this.activeBurstSessions.size);
      this.isActivityActive = false;
      this.lastAttentionCount = 0;
      this.lastSentFingerprint = '';
      this.activeBurstSessions.clear();

      const nowSec = Math.floor(nowMs / 1000);
      const doneState: LiveActivityContentState = {
        phase: 'done',
        workingCount: 0,
        attentionCount: 0,
        startedAtEpoch: nowSec,
        items: [],
        deepLinkSessionId: null,
        completedCount,
      };
      void this.deps
        .send({
          event: 'end',
          machineName: this.deps.getMachineName(),
          contentState: doneState,
          dismissalDate: nowSec + this.doneLingerSeconds,
        })
        .catch(() => {});
    }
  }

  private dispatchSync(snapshot: LiveActivitySnapshot): void {
    this.lastSentFingerprint = snapshot.fingerprint;
    void this.deps
      .send({
        event: 'sync',
        machineName: this.deps.getMachineName(),
        contentState: snapshot.contentState,
        alert: {
          title: snapshot.alertTitle,
          body: snapshot.alertBody,
        },
      })
      .catch(() => {});
  }

  private clearPendingTimer(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingSnapshot = null;
  }

  dispose(): void {
    this.clearPendingTimer();
  }
}

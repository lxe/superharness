import { readLastUserText } from '../utils/lastUserText';
import {
  PLAIN_TEXT_WAITING_RECENCY_MS,
  detectPlainTextNeedsReply,
  extractSyntheticPlainTextQuestion,
  resolvePlainTextWaitingStatus,
  type PlainTextWaitingRecord,
  type SummaryStatusHint,
} from '../utils/needsReply';
import { isInternalSummarizerCwd, isSummarizerPid } from '../services/sessionSummarizer';
import type {
  ForkOrigin,
  HarnessDetection,
  HarnessGroup,
  QueuedMessageItem,
  SessionTranscriptResult,
  TmuxCaptureResult,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { canForkSession } from '../../shared/forking';
import { resolveMasterHarness } from '../../shared/harnessAvailability';
import { TranscriptCache } from '../services/transcriptCache';
import { getMediaSnapshotCache, type MediaSnapshotCache } from '../services/mediaSnapshotCache';
import { canonicalClaudeModelId } from '../services/catalogService';
import { detectHarnessAuth } from '../services/harnessAuth';
import type { ConfigStore } from '../store/configStore';
import { listProcesses } from '../utils/system';
import { captureTmuxPane } from './claudeAdapter';
import { createDefaultDrivers, createDisabledDetection, type HarnessDriver } from './index';

/**
 * Central harness-agnostic registry coordinating session discovery, metadata
 * overrides, and cached transcript loading across all registered HarnessDrivers.
 */
type DiscoverResult = { harnesses: HarnessDetection[]; sessions: UnifiedSession[] };

export class HarnessRegistry {
  private readonly drivers: HarnessDriver[];
  private readonly driverMap: Map<HarnessGroup, HarnessDriver>;
  private lastHarnesses: HarnessDetection[] = [];
  private lastSessions: UnifiedSession[] = [];
  private sessionMap = new Map<string, UnifiedSession>();
  private readonly transcriptCache = new TranscriptCache({
    maxEntries: 64,
    maxEstimatedBytes: 40 * 1024 * 1024,
  });

  private summaryLookup: (sessionId: string) => string | undefined = () => undefined;
  private summaryEntryLookup: (sessionId: string) => SummaryStatusHint | undefined = () => undefined;
  private plainTextWaiting = new Map<string, PlainTextWaitingRecord>();
  private livePickPending: (sessionId: string) => boolean = () => false;
  private heldMessagesLookup: (sessionId: string) => QueuedMessageItem[] = () => [];

  /** Tells the registry which sessions have a model/effort pick waiting to be applied. */
  setLivePickPendingLookup(fn: (sessionId: string) => boolean): void {
    this.livePickPending = fn;
  }

  /** Source of host-held queued messages merged into each session's transcript liveActivity. */
  setHeldMessagesLookup(fn: (sessionId: string) => QueuedMessageItem[]): void {
    this.heldMessagesLookup = fn;
  }

  constructor(
    private readonly store: ConfigStore,
    drivers: HarnessDriver[] = createDefaultDrivers(),
    private readonly mediaSnapshots: MediaSnapshotCache = getMediaSnapshotCache()
  ) {
    this.drivers = drivers;
    this.driverMap = new Map(drivers.map((d) => [d.id, d]));
  }

  private readingLookup: () => Set<string> = () => new Set();

  /** Sessions lxe is looking at right now (open in a focused desktop pane or on the phone). */
  setReadingLookup(fn: () => Set<string>): void {
    this.readingLookup = fn;
  }

  private updateLookup: (detection: HarnessDetection) => HarnessDetection['update'] = () => undefined;

  /** Update status (installed vs latest) attached to each detection. */
  setUpdateLookup(fn: (detection: HarnessDetection) => HarnessDetection['update']): void {
    this.updateLookup = fn;
  }

  /** Source of one-line thread summaries overlaid on each discovered session. */
  setSummaryLookup(fn: (sessionId: string) => string | undefined): void {
    this.summaryLookup = fn;
  }

  /** Source of timestamped summary entries so fresh `Waiting:` / `Done:` labels inform session status. */
  setSummaryEntryLookup(fn: (sessionId: string) => SummaryStatusHint | undefined): void {
    this.summaryEntryLookup = fn;
  }

  /** Records immediate plain-text question detection from a loaded/completed transcript. */
  noteTranscriptForWaitingCheck(
    sessionId: string,
    messages: ReadonlyArray<Pick<UnifiedMessage, 'role' | 'blocks' | 'streaming' | 'timestamp'>>,
    sessionUpdatedAt = 0
  ): boolean {
    if (!sessionId || sessionId.startsWith('master:')) return false;
    const res = detectPlainTextNeedsReply(messages);
    const lastTs = messages.length > 0 ? (messages[messages.length - 1]?.timestamp ?? 0) : 0;
    const updatedAt = Math.max(sessionUpdatedAt, lastTs);
    if (updatedAt > 0) {
      this.plainTextWaiting.set(sessionId, { updatedAt, waiting: res.needsReply });
    }
    return res.needsReply;
  }

  /** Clears any inferred plain-text waiting state when the user replies or resumes the session. */
  clearPlainTextWaiting(sessionId: string): void {
    this.plainTextWaiting.delete(sessionId);
  }

  getDrivers(): readonly HarnessDriver[] {
    return this.drivers;
  }

  getDriver(group: HarnessGroup): HarnessDriver | undefined {
    return this.driverMap.get(group);
  }

  private activityGen = new Map<string, number>();
  private discoverInFlight: Promise<DiscoverResult> | null = null;
  private discoverQueued: Promise<DiscoverResult> | null = null;

  private reuseUntil = 0;
  private readonly discoveryStats = { sweeps: 0, joined: 0, reused: 0, lastDurationMs: 0, totalDurationMs: 0 };

  getDiscoveryStats() {
    return { ...this.discoveryStats };
  }

  /** Ordinary readers share one sweep. Mutations and explicit refreshes need a
   * sweep started after their request, so they share a serialized follow-up. */
  discover({ force = false }: { force?: boolean } = {}): Promise<DiscoverResult> {
    if (this.discoverInFlight) {
      if (!force) {
        this.discoveryStats.joined++;
        return this.discoverInFlight;
      }
      if (!this.discoverQueued) {
        this.discoverQueued = this.discoverInFlight.catch(() => undefined).then(() => {
          this.discoverQueued = null;
          return this.discover({ force: true });
        });
      }
      return this.discoverQueued;
    }
    if (!force && Date.now() < this.reuseUntil) {
      this.discoveryStats.reused++;
      return Promise.resolve(this.getCached());
    }
    this.reuseUntil = 0;
    this.discoveryStats.sweeps++;
    const start = performance.now();
    this.discoverInFlight = this.discoverOnce().then((result) => {
      this.reuseUntil = Date.now() + 250;
      return result;
    }).finally(() => {
      this.discoveryStats.lastDurationMs = Math.round(performance.now() - start);
      this.discoveryStats.totalDurationMs += this.discoveryStats.lastDurationMs;
      this.discoverInFlight = null;
    });
    return this.discoverInFlight;
  }

  /**
   * Returns cached sessions immediately if a discovery pass has already completed, joins an
   * in-flight startup discovery pass without queuing a duplicate sweep, or kicks off a fresh
   * pass on cold start. Ideal for initial renderer bootstrap so UI opens as fast as possible.
   */
  discoverOrJoin(): Promise<DiscoverResult> {
    if (this.lastSessions.length > 0 && !this.discoverInFlight) {
      return Promise.resolve(this.getCached());
    }
    if (this.discoverInFlight) {
      return this.discoverInFlight;
    }
    return this.discover();
  }

  private async discoverOnce(): Promise<DiscoverResult> {
    const state = this.store.getState();
    const { maxSessionsPerHarness, showArchived, enabledHarnesses, showHidden } = state.settings;
    const processes = await listProcesses();

    // Detectors are mostly synchronous file/SQLite work. Starting each on its own
    // event-loop turn (their async parts still overlap) lets the Electron main thread,
    // which is also the browser UI thread, handle input and frames in between instead
    // of blocking for the whole sweep at once.
    const pending: Array<ReturnType<HarnessDriver['detect']>> = [];
    for (const driver of this.drivers) {
      if (!enabledHarnesses[driver.id]) {
        pending.push(
          Promise.resolve({
            detection: createDisabledDetection(driver.id, driver.displayName),
            sessions: [] as UnifiedSession[],
          })
        );
        continue;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      pending.push(driver.detect(processes, maxSessionsPerHarness, showArchived));
    }
    const results = await Promise.all(pending);

    const harnesses = results.map((r) => {
      const update = r.detection.installed ? this.updateLookup(r.detection) : undefined;
      const auth =
        enabledHarnesses[r.detection.id] !== false
          ? detectHarnessAuth(r.detection.id, {
              installed: r.detection.installed,
              binaryPath: r.detection.binaryPath,
              desktopAppRunning: r.detection.desktopAppRunning,
              daemonRunning: r.detection.daemonRunning,
              activeSessionCount: r.detection.activeSessionCount,
              totalSessionCount: r.detection.totalSessionCount,
            })
          : undefined;
      return {
        ...r.detection,
        ...(update ? { update } : {}),
        ...(auth ? { auth } : {}),
      };
    });
    const mergedRaw = results.flatMap((r) => r.sessions);

    // Ensure the Master Orchestrator never stays pinned to an unavailable, disabled, or logged-out
    // harness (such as the default `claude` on machines where Claude is not installed/enabled/signed in).
    const resolvedMasterHarness = resolveMasterHarness(
      state.settings.master.harness,
      harnesses,
      enabledHarnesses
    );
    let effectiveMaster = state.settings.master;
    if (resolvedMasterHarness && resolvedMasterHarness !== state.settings.master.harness) {
      effectiveMaster = {
        ...state.settings.master,
        harness: resolvedMasterHarness,
        model: '',
      };
      this.store.updateSettings({ master: effectiveMaster });
    }

    const masterSession: UnifiedSession = {
      id: 'master:root',
      nativeId: 'root',
      harness: 'master',
      harnessGroup: 'master',
      title: 'Master Orchestrator',
      preview: resolvedMasterHarness
        ? `Engine: ${effectiveMaster.harness} • Full Superharness MCP control`
        : 'No available orchestrator harness — enable or sign in to a harness',
      cwd: effectiveMaster.cwd,
      projectName: 'Superharness',
      model: resolvedMasterHarness
        ? effectiveMaster.model || `${effectiveMaster.harness} (default)`
        : 'unavailable',
      status: 'running',
      isLive: true,
      isRemote: false,
      createdAt: 0,
      updatedAt:
        state.masterMessages[state.masterMessages.length - 1]?.timestamp ?? Date.now(),
      pinned: true,
      folderId: null,
      tags: ['master', 'mcp'],
      hidden: false,
      dispatchMode: 'master',
    };

    // The orchestrator's own native sessions live behind the pinned master thread,
    // and internal background summarizer runs must never surface as user sessions.
    const masterNativeIds = this.store.getMasterNativeIds();
    const decorated = mergedRaw
      .filter(
        (raw) =>
          !masterNativeIds.has(raw.nativeId) &&
          !isInternalSummarizerCwd(raw.cwd) &&
          !isSummarizerPid(raw.pid)
      )
      .map((raw) => {
        const lastUserText = raw.lastUserText ?? readLastUserText(raw.transcriptPath, raw.harnessGroup);
        const summaryEntry = this.summaryEntryLookup(raw.id);
        const summary = summaryEntry?.text ?? this.summaryLookup(raw.id);
        const withText = lastUserText || summary ? { ...raw, lastUserText, summary } : raw;
        // Claude sessions log bare model names; report the picker row's ID so clients match it.
        const canonModel =
          withText.harnessGroup === 'claude' ? canonicalClaudeModelId(withText.model) : withText.model;
        const s = canonModel !== withText.model ? { ...withText, model: canonModel } : withText;
        const ov = state.overrides[s.id];
        if (!ov) return canForkSession(s) ? { ...s, canFork: true } : s;
        // A live terminal Claude runs what it was launched with. A stored pick only counts
        // while it is waiting to be applied; otherwise it may be stale.
        const trustRunning = s.harness === 'claude-tmux' && s.isLive && !this.livePickPending(s.id);
        const runningModel = trustRunning ? s.runningModel : undefined;
        const runningEffort = trustRunning ? s.runningReasoningEffort : undefined;
        return {
          ...s,
          customTitle: ov.customTitle ?? s.customTitle,
          title: ov.customTitle || s.title,
          model: runningModel
            ? s.model
            : s.harnessGroup === 'claude' && ov.model
              ? canonicalClaudeModelId(ov.model)
              : ov.model || s.model,
          reasoningEffort: runningEffort || ov.reasoningEffort || s.reasoningEffort,
          permissionMode: ov.permissionMode || s.permissionMode,
          folderId: ov.folderId !== undefined ? ov.folderId : s.folderId,
          nativeSection:
            ov.nativeSection !== undefined ? ov.nativeSection || 'Ungrouped' : s.nativeSection,
          nativeSectionOrder:
            ov.nativeSection !== undefined
              ? ov.nativeSection && ov.nativeSection !== 'Ungrouped'
                ? (ov.nativeSectionOrder ?? s.nativeSectionOrder ?? 500)
                : 9999
              : s.nativeSectionOrder,
          pinned: ov.pinned !== undefined ? ov.pinned : s.pinned,
          pinnedToTop: Boolean(ov.pinnedToTop),
          tags: ov.tags !== undefined ? ov.tags : s.tags,
          hidden: ov.hidden !== undefined ? ov.hidden : s.hidden,
          canFork: canForkSession(s) || undefined,
          forkedFrom: ov.forkedFrom ?? s.forkedFrom,
        };
      })
      .filter((s) => showHidden || !s.hidden)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });

    // Unread: activity newer than what lxe last saw. Sessions open right now are read.
    const reading = this.readingLookup();
    this.store.markRead(
      [masterSession, ...decorated]
        .filter((s) => reading.has(s.id))
        .map((s) => ({ sessionId: s.id, updatedAt: s.updatedAt }))
    );
    for (const s of [masterSession, ...decorated] as UnifiedSession[]) {
      s.unread = s.status !== 'running' && !reading.has(s.id) && s.updatedAt > this.store.getReadMark(s.id) + 1000;
      if (s.id !== 'master:root' && s.status === 'idle') {
        s.status = resolvePlainTextWaitingStatus({
          rawStatus: s.status,
          updatedAt: s.updatedAt,
          unread: s.unread,
          heuristic: this.plainTextWaiting.get(s.id),
        });
      }
    }

    const sessions = [masterSession, ...decorated];
    this.lastHarnesses = harnesses;
    this.lastSessions = sessions;
    this.sessionMap.clear();
    for (const s of sessions) {
      this.sessionMap.set(s.id, s);
    }

    return { harnesses, sessions };
  }

  getCached(): { harnesses: HarnessDetection[]; sessions: UnifiedSession[] } {
    return { harnesses: this.lastHarnesses, sessions: this.lastSessions };
  }

  getSession(sessionId: string): UnifiedSession | undefined {
    return this.sessionMap.get(sessionId);
  }

  async getTranscript(
    sessionId: string,
    limit = 120
  ): Promise<SessionTranscriptResult> {
    if (sessionId === 'master:root') {
      const msgs = this.store.getState().masterMessages;
      const sliced = msgs.length > limit ? msgs.slice(msgs.length - limit) : msgs;
      const last = msgs[msgs.length - 1];
      const isMasterWorking = Boolean(last?.role === 'assistant' && last.streaming);
      let focus: string | undefined;
      if (isMasterWorking && last) {
        for (let i = last.blocks.length - 1; i >= 0; i--) {
          const b = last.blocks[i];
          if (b.type === 'tool_call') {
            focus = `Running ${b.name}`;
            break;
          }
        }
      }
      return {
        sessionId,
        messages: sliced,
        totalCount: msgs.length,
        hasMore: msgs.length > limit,
        sourceMtimeMs: Date.now(),
        liveActivity: isMasterWorking
          ? { isWorking: true, focus, lastEventAt: last?.timestamp ?? Date.now() }
          : { isWorking: false },
      };
    }

    let session = this.sessionMap.get(sessionId);
    if (!session) {
      await this.discover({ force: true });
      session = this.sessionMap.get(sessionId);
    }
    if (!session || session.harnessGroup === 'master') {
      return {
        sessionId,
        messages: [],
        totalCount: 0,
        hasMore: false,
        sourceMtimeMs: Date.now(),
      };
    }

    const driver = this.driverMap.get(session.harnessGroup);
    if (!driver) {
      return {
        sessionId,
        messages: [],
        totalCount: 0,
        hasMore: false,
        sourceMtimeMs: Date.now(),
      };
    }

    const target = session;
    // Forks made in Superharness are recorded in its state; forks made in the harness itself
    // (Claude --fork-session or /branch, Codex, Muse, Pi) come from the driver.
    const forkedFrom = this.store.getState().overrides[sessionId]?.forkedFrom ?? target.forkedFrom;
    if (forkedFrom) {
      const forked = await this.withForkMarker(target, driver, limit, forkedFrom);
      if (!forked.liveActivity?.isWorking && forked.messages.length > 0) {
        this.noteTranscriptForWaitingCheck(sessionId, forked.messages, target.updatedAt);
      }
      return this.withSyntheticPlainTextQuestion(
        target,
        this.withHeldQueuedMessages(sessionId, forked)
      );
    }
    // Drivers' live activity pushes (daemon or LS streams, remote polls) change what a load returns
    // before any watched file does, so they advance the cache key too.
    const fp = `${await driver.getTranscriptFingerprint(target)}|g:${this.activityGen.get(sessionId) ?? 0}`;
    const loaded = await this.transcriptCache.getOrLoad(sessionId, fp, limit, async () => {
      const res = await driver.loadTranscript(target, limit);
      return this.mediaSnapshots.snapshotTranscript(sessionId, res);
    });
    if (!loaded.liveActivity?.isWorking && loaded.messages.length > 0) {
      this.noteTranscriptForWaitingCheck(sessionId, loaded.messages, target.updatedAt);
    }
    return this.withSyntheticPlainTextQuestion(
      target,
      this.withHeldQueuedMessages(sessionId, loaded)
    );
  }

  /**
   * Appends a non-destructive synthesized `question` block on the fly when a recent finished
   * plain-text assistant turn asks an unambiguous Yes/No or labeled choice question, so both
   * Desktop (`InteractiveQuestionCard`) and iOS (`QuestionBlockView`) surface one-tap quick replies
   * without mutating cached or on-disk transcripts.
   */
  private withSyntheticPlainTextQuestion(
    session: UnifiedSession,
    result: SessionTranscriptResult
  ): SessionTranscriptResult {
    if (session.id.startsWith('master:')) return result;
    if (session.status === 'running' || result.liveActivity?.isWorking) return result;
    if (result.messages.length === 0) return result;
    const latestTs = Math.max(
      session.updatedAt || 0,
      result.messages[result.messages.length - 1]?.timestamp || 0
    );
    if (latestTs > 0 && Date.now() - latestTs > PLAIN_TEXT_WAITING_RECENCY_MS) {
      return result;
    }
    const synthetic = extractSyntheticPlainTextQuestion(result.messages);
    if (!synthetic) return result;

    let targetIdx = -1;
    for (let i = result.messages.length - 1; i >= 0; i--) {
      const r = result.messages[i].role;
      if (r === 'user' || r === 'assistant') {
        targetIdx = r === 'assistant' ? i : -1;
        break;
      }
    }
    if (targetIdx < 0) return result;

    const targetMsg = result.messages[targetIdx];
    const nextMessages = result.messages.slice();
    nextMessages[targetIdx] = {
      ...targetMsg,
      blocks: [...targetMsg.blocks, synthetic],
    };
    return {
      ...result,
      messages: nextMessages,
    };
  }

  private withHeldQueuedMessages(
    sessionId: string,
    result: SessionTranscriptResult
  ): SessionTranscriptResult {
    const held = this.heldMessagesLookup(sessionId);
    if (!held || held.length === 0) return result;
    const existing = result.liveActivity?.queuedMessages ?? [];
    const existingIds = new Set(existing.map((q) => q.id));
    const added = held.filter((q) => !existingIds.has(q.id));
    if (added.length === 0) return result;
    return {
      ...result,
      liveActivity: {
        isWorking:
          result.liveActivity?.isWorking ??
          this.sessionMap.get(sessionId)?.status === 'running',
        ...result.liveActivity,
        queuedMessages: [...existing, ...added],
      },
    };
  }

  /**
   * A forked thread: its own transcript with a "Forked from" divider where the fork began.
   * Claude writes a fork's transcript only with its first new message, so until then the
   * source's history stands in for it.
   */
  private async withForkMarker(
    session: UnifiedSession,
    driver: HarnessDriver,
    limit: number,
    origin: ForkOrigin
  ): Promise<SessionTranscriptResult> {
    const fp = `${await driver.getTranscriptFingerprint(session)}|g:${this.activityGen.get(session.id) ?? 0}`;
    let res = await this.transcriptCache.getOrLoad(session.id, fp, limit, async () => {
      const loaded = await driver.loadTranscript(session, limit);
      return this.mediaSnapshots.snapshotTranscript(session.id, loaded);
    });
    const source = this.sessionMap.get(origin.sessionId);
    const parent =
      source && source.harnessGroup === session.harnessGroup && origin.sessionId !== session.id
        ? await this.getTranscript(origin.sessionId, limit)
        : undefined;
    if (res.messages.length === 0 && parent) {
      res = { ...res, messages: parent.messages, totalCount: parent.totalCount, hasMore: parent.hasMore };
    }
    // A fork keeps its copied messages' ids, so the divider goes after the last message it
    // shares with its source; without the source, after the last message older than the fork.
    const sourceIds = parent ? new Set(parent.messages.map((m) => m.id)) : undefined;
    const sourceTitle = this.sessionMap.get(origin.sessionId)?.title || origin.title || 'another chat';
    const marker: UnifiedMessage = {
      id: `sh-fork-${session.id}`,
      role: 'system',
      timestamp: origin.at,
      blocks: [{ type: 'notice', title: `Forked from ${sourceTitle}`, detail: origin.sessionId }],
    };
    const messages = res.messages.filter((m) => m.id !== marker.id);
    let at = -1;
    if (sourceIds) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (sourceIds.has(messages[i].id)) {
          at = i + 1;
          break;
        }
      }
    }
    if (at < 0) {
      at = messages.length;
      while (at > 0 && messages[at - 1].timestamp > origin.at) at--;
    }
    // Only show the divider once the window reaches back to the fork point.
    if (at === 0 && res.hasMore) return { ...res, messages };
    // Nothing has happened in the fork yet. A fork taken mid-turn copies that unfinished turn,
    // which is not running here, so the fork is idle until it does something of its own.
    const nothingSinceFork = at === messages.length;
    messages.splice(at, 0, marker);
    return nothingSinceFork ? { ...res, messages, liveActivity: { isWorking: false } } : { ...res, messages };
  }

  /** Records a driver's live activity push for a session; the next transcript load misses the cache. */
  noteActivity(sessionId: string): void {
    this.activityGen.set(sessionId, (this.activityGen.get(sessionId) ?? 0) + 1);
  }

  invalidateTranscriptCache(sessionId?: string): void {
    if (sessionId) this.transcriptCache.invalidate(sessionId);
    else this.transcriptCache.clear();
  }

  getTranscriptCacheStats() {
    return this.transcriptCache.stats();
  }

  async captureTmux(target: string): Promise<TmuxCaptureResult> {
    return captureTmuxPane(target);
  }
}

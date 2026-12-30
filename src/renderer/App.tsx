import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HarnessCatalog,
  HarnessGroup,
  HarnessDetection,
  OrganizeAction,
  QueuedMessageItem,
  SidebarGroupBy,
  StartSessionRequest,
  SuperHarnessSettings,
  SuperHarnessState,
  UnifiedBlock,
  UnifiedSession,
  UsageSnapshot,
} from '../shared/types';
import { DraftSessionPane, type DraftConversation } from './components/DraftSessionPane';
import { getStartableHarnessGroups, preferredClaudeStartHarness } from '../shared/harnessAvailability';
import { FilePreviewDrawer, type PreviewTarget } from './components/FilePreviewDrawer';
import { SwarmBoardDrawer } from './components/SwarmBoardDrawer';
import { SessionPane } from './components/SessionPane';
import { EMPTY_DRAFT, getComposerDraft, setComposerDraft } from './utils/composerDraftStore';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { DictationProvider } from './components/DictationButton';
import { Sidebar, type SidebarFilterTab } from './components/Sidebar';
import { parseSidecarLinkHref, resolveSessionLink } from './utils/format';
import {
  isBusyDispatchError,
  loadStoredQueues,
  saveStoredQueues,
} from './utils/queueStorage';
import {
  DEFAULT_TRANSCRIPT_LIMIT,
  prefetchSessionTranscript,
  rendererTranscriptCache,
} from './utils/transcriptCache';
import {
  loadBootstrapCache,
  loadTranscriptSnapshot,
  saveBootstrapCache,
} from './utils/bootstrapCache';
import { reconcileById, reuseIfEqual } from './utils/reconcile';
import {
  SystemTitleBarContext,
  WindowCloseButton,
  WindowEdgeContext,
} from './components/WindowCloseButton';
import {
  canStepPreviewHistory,
  canStepSessionHistory,
  createPreviewHistory,
  createSessionHistory,
  isTargetInPreviewBrowser,
  pushPreviewHistory,
  pushSessionHistory,
  resolveBackForwardScope,
  stepPreviewHistory,
  stepSessionHistory,
  type HistoryDirection,
  type PreviewHistoryState,
  type SessionHistoryState,
} from './utils/navigationHistory';

const EMPTY_QUEUE: QueuedMessageItem[] = [];
const ACTIVE_SESSION_STORAGE_KEY = 'sh:activeSessionId';
const SPLIT_SESSION_STORAGE_KEY = 'sh:splitSessionId';
const DRAFT_CONVERSATIONS_STORAGE_KEY = 'sh:draftConversations:v1';

function loadStoredDraftConversations(): DraftConversation[] {
  try {
    const raw = localStorage.getItem(DRAFT_CONVERSATIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (d): d is DraftConversation =>
          Boolean(d && typeof d === 'object' && typeof d.id === 'string' && typeof d.prompt === 'string')
      );
  } catch {
    return [];
  }
}

function saveStoredDraftConversations(items: DraftConversation[]): void {
  try {
    if (items.length === 0) {
      localStorage.removeItem(DRAFT_CONVERSATIONS_STORAGE_KEY);
      return;
    }
    const compact = items.map((d) => ({
      ...d,
      attachments: (d.attachments ?? []).map(({ previewDataUrl: _drop, ...rest }) => rest),
    }));
    localStorage.setItem(DRAFT_CONVERSATIONS_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // ignore
  }
}

function readStoredSessionId(key: string): string | null {
  try {
    const saved = localStorage.getItem(key);
    if (saved && !saved.startsWith('draft:')) return saved;
  } catch {
    // ignore storage errors
  }
  return null;
}

export const App: React.FC = () => {
  const initialBootstrapCache = useMemo(() => {
    const cached = loadBootstrapCache();
    const savedActive = readStoredSessionId(ACTIVE_SESSION_STORAGE_KEY);
    if (savedActive && !rendererTranscriptCache.has(savedActive)) {
      const snap = loadTranscriptSnapshot(savedActive);
      if (snap) {
        rendererTranscriptCache.set(savedActive, snap, DEFAULT_TRANSCRIPT_LIMIT);
      }
    }
    return cached;
  }, []);
  const [harnesses, setHarnesses] = useState<HarnessDetection[]>(
    () => initialBootstrapCache?.harnesses ?? []
  );
  const [sessions, setSessions] = useState<UnifiedSession[]>(
    () => initialBootstrapCache?.sessions ?? []
  );
  const [bootstrapped, setBootstrapped] = useState(false);
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [catalog, setCatalog] = useState<HarnessCatalog | null>(null);
  const [state, setState] = useState<SuperHarnessState | null>(null);
  const [controlPort, setControlPort] = useState(0);

  const [activeSessionId, setActiveSessionId] = useState<string>(
    () => readStoredSessionId(ACTIVE_SESSION_STORAGE_KEY) || 'master:root'
  );
  const [splitSessionId, setSplitSessionId] = useState<string | null>(
    () => readStoredSessionId(SPLIT_SESSION_STORAGE_KEY)
  );
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const splitSessionIdRef = useRef(splitSessionId);
  splitSessionIdRef.current = splitSessionId;

  const [sessionHistory, setSessionHistory] = useState<SessionHistoryState>(() =>
    createSessionHistory(activeSessionId)
  );
  const sessionHistoryRef = useRef(sessionHistory);
  sessionHistoryRef.current = sessionHistory;
  const navigatingHistoryRef = useRef(false);
  const lastHistoryNavRef = useRef<{ direction: HistoryDirection; at: number } | null>(null);

  useEffect(() => {
    if (navigatingHistoryRef.current) {
      navigatingHistoryRef.current = false;
      return;
    }
    if (!activeSessionId) return;
    setSessionHistory((prev) => pushSessionHistory(prev, activeSessionId));
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId || activeSessionId.startsWith('draft:')) return;
    try {
      localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, activeSessionId);
    } catch {
      // ignore
    }
  }, [activeSessionId]);

  useEffect(() => {
    try {
      if (splitSessionId && !splitSessionId.startsWith('draft:')) {
        localStorage.setItem(SPLIT_SESSION_STORAGE_KEY, splitSessionId);
      } else {
        localStorage.removeItem(SPLIT_SESSION_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }, [splitSessionId]);
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedMessageItem[]>>(
    () => loadStoredQueues()
  );
  const queuedBySessionRef = useRef(queuedBySession);
  queuedBySessionRef.current = queuedBySession;
  const [queueDrainTick, setQueueDrainTick] = useState(0);
  const drainingQueuesRef = useRef<Set<string>>(new Set());
  const queueTimersRef = useRef<Map<string, number>>(new Map());
  const [draftConversations, setDraftConversations] = useState<DraftConversation[]>(() =>
    loadStoredDraftConversations()
  );

  useEffect(() => {
    saveStoredDraftConversations(draftConversations);
  }, [draftConversations]);
  const [pendingSessions, setPendingSessions] = useState<Record<string, UnifiedSession>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [streamingIds, setStreamingIds] = useState<Set<string>>(() => new Set());
  const [liveWorkingMap, setLiveWorkingMap] = useState<Record<string, boolean>>({});

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('sh:sidebarWidth'));
      if (Number.isFinite(saved) && saved >= 240 && saved <= 560) return saved;
    } catch {
      // ignore
    }
    return 312;
  });
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const [resizingSidebar, setResizingSidebar] = useState(false);

  useEffect(() => {
    if (!resizingSidebar) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      setResizingSidebar(false);
      try {
        localStorage.setItem('sh:sidebarWidth', String(sidebarWidthRef.current));
      } catch {
        // ignore
      }
    };
    const onMove = (e: MouseEvent) => {
      if ((e.buttons & 1) === 0) {
        finish();
        return;
      }
      const clamped = Math.max(240, Math.min(560, Math.round(e.clientX)));
      sidebarWidthRef.current = clamped;
      setSidebarWidth(clamped);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish();
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', finish, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', finish);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', finish, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [resizingSidebar]);

  const [previewWidth, setPreviewWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('sh:previewWidth'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 1400) return saved;
    } catch {
      // ignore
    }
    return 520;
  });
  const previewWidthRef = useRef(previewWidth);
  previewWidthRef.current = previewWidth;
  const [resizingPreview, setResizingPreview] = useState(false);

  useEffect(() => {
    if (!resizingPreview) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      setResizingPreview(false);
      try {
        localStorage.setItem('sh:previewWidth', String(previewWidthRef.current));
      } catch {
        // ignore
      }
    };
    const onMove = (e: MouseEvent) => {
      if ((e.buttons & 1) === 0) {
        finish();
        return;
      }
      const maxWidth = Math.max(320, window.innerWidth - sidebarWidthRef.current - 320);
      const next = Math.max(320, Math.min(maxWidth, Math.round(window.innerWidth - e.clientX)));
      previewWidthRef.current = next;
      setPreviewWidth(next);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish();
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', finish, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', finish);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', finish, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [resizingPreview]);

  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined);
  const openDictationSetup = useCallback(() => {
    setSettingsTab('dictation');
    setShowSettings(true);
  }, []);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const previewTargetRef = useRef<PreviewTarget | null>(previewTarget);
  previewTargetRef.current = previewTarget;
  const [previewHistory, setPreviewHistory] = useState<PreviewHistoryState>(() => createPreviewHistory());
  const previewHistoryRef = useRef(previewHistory);
  previewHistoryRef.current = previewHistory;
  const isPointerInPreviewRef = useRef(false);
  const [swarmDrawerSessionId, setSwarmDrawerSessionId] = useState<string | null>(null);

  const openPreviewTarget = useCallback((next: PreviewTarget) => {
    setSwarmDrawerSessionId(null);
    setPreviewTarget(next);
    setPreviewHistory((prev) => {
      const updated = pushPreviewHistory(prev, next);
      previewHistoryRef.current = updated;
      return updated;
    });
  }, []);

  const closePreviewDrawer = useCallback(() => {
    isPointerInPreviewRef.current = false;
    setPreviewTarget(null);
    const empty = createPreviewHistory();
    previewHistoryRef.current = empty;
    setPreviewHistory(empty);
  }, []);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let mounted = true;
    void window.superHarness
      .getBootstrap()
      .then((boot) => {
        if (!mounted) return;
        setHarnesses((prev) => reuseIfEqual(prev, boot.harnesses));
        setSessions((prev) => reconcileById(prev, boot.sessions));
        setState(boot.state);
        setControlPort(boot.controlPort);
        setBootstrapped(true);
        saveBootstrapCache(boot.harnesses, boot.sessions);

      // Preserve the user's last selected chat across restarts; only fall back if it no longer exists.
      const savedActive = activeSessionIdRef.current;
      const savedExists =
        savedActive === 'master:root'
          ? Boolean(readStoredSessionId(ACTIVE_SESSION_STORAGE_KEY))
          : boot.sessions.some((s) => s.id === savedActive);
      const firstLive = boot.sessions.find((s) => s.harness !== 'master' && !s.isSubagent && s.isLive);
      const firstWorker = boot.sessions.find((s) => s.harness !== 'master' && !s.isSubagent);
      const resolvedActive = savedExists
        ? savedActive
        : firstLive?.id || firstWorker?.id || 'master:root';
      if (resolvedActive !== savedActive) {
        setActiveSessionId(resolvedActive);
      }

      const savedSplit = splitSessionIdRef.current;
      const splitValid =
        Boolean(savedSplit) &&
        savedSplit !== resolvedActive &&
        (savedSplit === 'master:root' || boot.sessions.some((s) => s.id === savedSplit));
      if (!splitValid && savedSplit !== null) {
        setSplitSessionId(null);
      }

      // Gently warm top pinned/live conversations in the background after initial paint
      const warmCandidates = boot.sessions
        .filter(
          (s) =>
            s.harness !== 'master' &&
            !s.isSubagent &&
            s.id !== resolvedActive &&
            s.id !== (splitValid ? savedSplit : null)
        )
        .sort((a, b) => {
          if (Boolean(a.pinnedToTop) !== Boolean(b.pinnedToTop)) return a.pinnedToTop ? -1 : 1;
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return b.updatedAt - a.updatedAt;
        })
        .slice(0, 4);

      warmCandidates.forEach((s, idx) => {
        window.setTimeout(() => {
          if (mounted) prefetchSessionTranscript(s.id);
        }, 350 + idx * 140);
      });
      })
      .catch(() => {
        if (mounted) setBootstrapped(true);
      });

    void window.superHarness.getUsage().then((snap) => {
      if (mounted) setUsage(snap);
    });
    void window.superHarness.getHarnessCatalog().then((cat) => {
      if (mounted) setCatalog(cat);
    });

    const offSessions = window.superHarness.onSessionsUpdated((payload) => {
      // Discovery re-sends the full list every few seconds, usually unchanged; keep
      // unchanged objects (and the array) so the sidebar and panes skip re-rendering.
      setHarnesses((prev) => reuseIfEqual(prev, payload.harnesses));
      setSessions((prev) => reconcileById(prev, payload.sessions));
      setBootstrapped(true);
      saveBootstrapCache(payload.harnesses, payload.sessions);
      setLiveWorkingMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    });
    const offOpenSession = window.superHarness.onOpenSession((id) => setActiveSessionId(id));
    const offState = window.superHarness.onStateChanged((next) => {
      setState(next);
    });
    const offUsage = window.superHarness.onUsageUpdated((snap) => {
      setUsage(snap);
    });
    const offCatalog = window.superHarness.onCatalogUpdated((cat) => {
      setCatalog(cat);
    });
    const offStream = window.superHarness.onStreamEvent((ev) => {
      if (ev.kind === 'start' || ev.kind === 'delta' || ev.kind === 'block') {
        setStreamingIds((prev) => {
          if (prev.has(ev.sessionId)) return prev;
          const next = new Set(prev);
          next.add(ev.sessionId);
          return next;
        });
      } else if (ev.kind === 'done' || ev.kind === 'error') {
        setStreamingIds((prev) => {
          if (!prev.has(ev.sessionId)) return prev;
          const next = new Set(prev);
          next.delete(ev.sessionId);
          return next;
        });
      }
    });
    const offTranscript = window.superHarness.onTranscriptUpdated((res) => {
      if (typeof res.liveActivity?.isWorking === 'boolean') {
        setLiveWorkingMap((prev) => {
          if (prev[res.sessionId] === res.liveActivity!.isWorking) return prev;
          return { ...prev, [res.sessionId]: res.liveActivity!.isWorking };
        });
      }
      if (
        !res.liveActivity?.isWorking &&
        (res.liveActivity?.queuedMessages?.length ?? 0) === 0 &&
        (queuedBySessionRef.current[res.sessionId]?.length ?? 0) > 0
      ) {
        setQueueDrainTick((t) => t + 1);
      }
    });

    return () => {
      mounted = false;
      offSessions();
      offState();
      offOpenSession();
      offUsage();
      offCatalog();
      offStream();
      offTranscript();
    };
  }, []);

  const handleCreateDraftConversation = useCallback(
    (activeFilter?: SidebarFilterTab, opts?: { cwd?: string }) => {
      const f =
        activeFilter ??
        ((localStorage.getItem('sh:sidebarFilter') as SidebarFilterTab | null) || 'all');
      const startableGroups = getStartableHarnessGroups(
        harnesses,
        state?.settings.enabledHarnesses
      );
      const startableSet = new Set(startableGroups);
      const groupToStartHarness = (g: HarnessGroup): StartSessionRequest['harness'] =>
        g === 'claude' ? preferredClaudeStartHarness(harnesses.find((h) => h.id === 'claude')) : g;
      const requestedGroup: HarnessGroup | null =
        f === 'antigravity'
          ? 'antigravity'
          : f === 'codex'
            ? 'codex'
            : f === 'claude' || f === 'tmux'
              ? 'claude'
              : f === 'muse'
                ? 'muse'
                : f === 'pi'
                  ? 'pi'
                  : f === 'opencode'
                    ? 'opencode'
                    : f === 'grok'
                      ? 'grok'
                      : f === 'acp'
                        ? 'acp'
                        : null;

      let preselectedHarness: StartSessionRequest['harness'] | null = null;
      if (requestedGroup && (harnesses.length === 0 || startableSet.has(requestedGroup))) {
        preselectedHarness = groupToStartHarness(requestedGroup);
      } else if (startableGroups.length === 1) {
        preselectedHarness = groupToStartHarness(startableGroups[0]);
      }

      const defaultCwd = opts?.cwd?.trim() || state?.settings.defaultNewSessionCwd || '~';
      const newDraft: DraftConversation = {
        id: `draft:${Date.now()}`,
        harness: preselectedHarness,
        agent: preselectedHarness === 'acp' ? catalog?.acpAgents?.[0]?.id : undefined,
        cwd: defaultCwd,
        model: '',
        reasoningEffort: '',
        remoteControl: true,
        prompt: '',
        createdAt: Date.now(),
      };
      setDraftConversations((prev) => [newDraft, ...prev]);
      setActiveSessionId(newDraft.id);
    },
    [catalog?.acpAgents, harnesses, state?.settings.defaultNewSessionCwd, state?.settings.enabledHarnesses]
  );

  const handleUpdateDraftConversation = useCallback(
    (draftId: string, patch: Partial<DraftConversation>) => {
      setDraftConversations((prev) =>
        prev.map((d) => (d.id === draftId ? { ...d, ...patch } : d))
      );
    },
    []
  );

  const handleDiscardDraftConversation = useCallback(
    (draftId: string) => {
      setComposerDraft(draftId, EMPTY_DRAFT);
      setDraftConversations((prev) => prev.filter((d) => d.id !== draftId));
      if (activeSessionId === draftId) {
        const next = sessions.find((s) => s.harness !== 'master' && !s.isSubagent);
        setActiveSessionId(next?.id || 'master:root');
      }
    },
    [activeSessionId, sessions]
  );

  const handleQueueChange = useCallback(
    (
      sessionId: string,
      updater: QueuedMessageItem[] | ((prev: QueuedMessageItem[]) => QueuedMessageItem[])
    ) => {
      setQueuedBySession((prev) => {
        const current = prev[sessionId] ?? EMPTY_QUEUE;
        const next = typeof updater === 'function' ? updater(current) : updater;
        if (next.length === 0) {
          if (!(sessionId in prev)) return prev;
          const copy = { ...prev };
          delete copy[sessionId];
          return copy;
        }
        return { ...prev, [sessionId]: next };
      });
    },
    []
  );

  // Persist Superharness session queues across restarts
  useEffect(() => {
    saveStoredQueues(queuedBySession);
  }, [queuedBySession]);

  // Background auto-dequeue across ALL sessions (active, split, and background tabs)
  // so queued messages drain automatically as soon as each harness finishes its turn.
  useEffect(() => {
    if (sessions.length === 0) return;

    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const activeQueuedSids = new Set<string>();

    for (const [sid, items] of Object.entries(queuedBySession)) {
      if (!items || items.length === 0) continue;
      const session = sessionById.get(sid);
      if (!session || session.harness === 'master') continue;

      const cachedEntry = rendererTranscriptCache.get(sid);
      const cachedActivity = cachedEntry?.result.liveActivity;
      const isWatchedPane = sid === activeSessionId || sid === splitSessionId;
      const freshCachedWorking =
        isWatchedPane &&
        liveWorkingMap[sid] !== false &&
        Boolean(cachedEntry && Date.now() - cachedEntry.cachedAt < 20_000 && cachedActivity?.isWorking);
      const isBusy =
        streamingIds.has(sid) ||
        Boolean(liveWorkingMap[sid]) ||
        freshCachedWorking ||
        session.status === 'running';
      const nativeQueueCount =
        isWatchedPane && cachedEntry && Date.now() - cachedEntry.cachedAt < 20_000
          ? (cachedActivity?.queuedMessages?.length ?? 0)
          : 0;

      if (isBusy || nativeQueueCount > 0 || drainingQueuesRef.current.has(sid)) {
        const existingTimer = queueTimersRef.current.get(sid);
        if (existingTimer !== undefined) {
          window.clearTimeout(existingTimer);
          queueTimersRef.current.delete(sid);
        }
        continue;
      }

      activeQueuedSids.add(sid);
      if (queueTimersRef.current.has(sid)) continue;

      const nextItem = items[0];
      const timer = window.setTimeout(() => {
        queueTimersRef.current.delete(sid);
        if (drainingQueuesRef.current.has(sid)) return;
        drainingQueuesRef.current.add(sid);

        // Pop item atomically before dispatching
        handleQueueChange(sid, (prev) => prev.filter((q) => q.id !== nextItem.id));

        void window.superHarness
          .sendMessage(
            sid,
            nextItem.text,
            nextItem.attachments && nextItem.attachments.length > 0
              ? nextItem.attachments
              : undefined
          )
          .then((res) => {
            if (!res.ok) {
              if (isBusyDispatchError(res.error)) {
                // Harness still finishing an external turn — put item back at front & retry after backoff
                handleQueueChange(sid, (prev) =>
                  prev.some((q) => q.id === nextItem.id) ? prev : [nextItem, ...prev]
                );
                window.setTimeout(() => {
                  drainingQueuesRef.current.delete(sid);
                  setQueueDrainTick((t) => t + 1);
                }, 4000);
                return;
              }
              // Non-busy failure: restore text to session draft so nothing is ever lost & notify user
              setComposerDraft(sid, (cur) => ({
                text: cur.text ? `${nextItem.text}\n${cur.text}` : nextItem.text,
                attachments: [...(nextItem.attachments ?? []), ...cur.attachments],
              }));
              const failMsg = `Queued message not sent: ${res.error || 'Dispatch failed'}`;
              setToast(failMsg);
              window.setTimeout(() => {
                setToast((cur) => (cur === failMsg ? null : cur));
              }, 4500);
              drainingQueuesRef.current.delete(sid);
              return;
            }
            // Hold brief cooldown so streamingIds / session.status catches up before checking item #2
            window.setTimeout(() => {
              drainingQueuesRef.current.delete(sid);
              setQueueDrainTick((t) => t + 1);
            }, 1800);
          })
          .catch((err) => {
            handleQueueChange(sid, (prev) =>
              prev.some((q) => q.id === nextItem.id) ? prev : [nextItem, ...prev]
            );
            const errMsg = `Queued message error: ${err instanceof Error ? err.message : String(err)}`;
            setToast(errMsg);
            window.setTimeout(() => {
              setToast((cur) => (cur === errMsg ? null : cur));
            }, 4500);
            window.setTimeout(() => {
              drainingQueuesRef.current.delete(sid);
              setQueueDrainTick((t) => t + 1);
            }, 4000);
          });
      }, 450);

      queueTimersRef.current.set(sid, timer);
    }

    // Cancel stale timers for sessions whose queue was emptied or removed
    for (const [sid, timer] of Array.from(queueTimersRef.current.entries())) {
      if (!activeQueuedSids.has(sid)) {
        window.clearTimeout(timer);
        queueTimersRef.current.delete(sid);
      }
    }
  }, [
    queuedBySession,
    sessions,
    streamingIds,
    liveWorkingMap,
    queueDrainTick,
    activeSessionId,
    splitSessionId,
    handleQueueChange,
  ]);

  // Clear pending queue timers on unmount
  useEffect(() => {
    return () => {
      for (const timer of queueTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      queueTimersRef.current.clear();
    };
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (mod && e.key === ',') {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        handleCreateDraftConversation();
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        setSplitSessionId((prev) => (prev ? null : 'master:root'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCreateDraftConversation]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await window.superHarness.refreshDiscovery();
      setHarnesses(res.harnesses);
      setSessions(res.sessions);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const handleOrganize = useCallback(async (actions: OrganizeAction[]) => {
    // Apply instant optimistic UI updates for sidebar section/folder/model changes
    const sectionMoves = new Map<string, { section: string; order: number }>();
    const folderMoves = new Map<string, string | null>();
    const modelChanges = new Map<string, { model?: string; reasoningEffort?: string }>();
    for (const act of actions) {
      if (act.type === 'move_section' && act.sessionId) {
        const sec =
          act.sectionName && act.sectionName.trim() && act.sectionName.trim() !== 'Ungrouped'
            ? act.sectionName.trim()
            : 'Ungrouped';
        sectionMoves.set(act.sessionId, {
          section: sec,
          order: sec === 'Ungrouped' ? 9999 : (act.sectionOrder ?? 500),
        });
      } else if (act.type === 'assign_folder' && act.sessionId) {
        folderMoves.set(act.sessionId, act.folderId ?? null);
      } else if (act.type === 'set_model' && act.sessionId) {
        modelChanges.set(act.sessionId, {
          ...(act.model !== undefined ? { model: act.model.trim() || undefined } : {}),
          ...(act.reasoningEffort !== undefined
            ? { reasoningEffort: act.reasoningEffort.trim().toLowerCase() || undefined }
            : {}),
        });
      }
    }
    if (sectionMoves.size > 0 || folderMoves.size > 0 || modelChanges.size > 0) {
      setSessions((prev) =>
        prev.map((s) => {
          const secMove = sectionMoves.get(s.id);
          const fldMove = folderMoves.has(s.id) ? folderMoves.get(s.id) : undefined;
          const mdlChange = modelChanges.get(s.id);
          if (!secMove && fldMove === undefined && !mdlChange) return s;
          return {
            ...s,
            ...(secMove
              ? {
                  nativeSection: secMove.section,
                  nativeSectionOrder: secMove.order,
                  pinned: false,
                  pinnedToTop: false,
                }
              : {}),
            ...(fldMove !== undefined ? { folderId: fldMove } : {}),
            ...(mdlChange
              ? {
                  ...('model' in mdlChange ? { model: mdlChange.model } : {}),
                  ...('reasoningEffort' in mdlChange
                    ? { reasoningEffort: mdlChange.reasoningEffort }
                    : {}),
                }
              : {}),
          };
        })
      );
    }

    const next = await window.superHarness.organize(actions);
    setState(next);
  }, []);

  const handleUpdateSettings = useCallback(async (patch: Partial<SuperHarnessSettings>) => {
    const next = await window.superHarness.updateSettings(patch);
    setState(next);
  }, []);

  // Mute phone alerts while I'm here: tell the host when this window is in use (at most every 20 s).
  useEffect(() => {
    let last = 0;
    const report = () => {
      const now = Date.now();
      if (now - last < 20_000) return;
      last = now;
      window.superHarness.reportUserActivity();
    };
    const events = ['keydown', 'pointerdown', 'pointermove', 'wheel'] as const;
    for (const e of events) window.addEventListener(e, report, { passive: true });
    return () => {
      for (const e of events) window.removeEventListener(e, report);
    };
  }, []);
  const handleChangeQuietPhone = useCallback(
    (next: boolean) => void handleUpdateSettings({ quietPhoneWhileActive: next }),
    [handleUpdateSettings]
  );

  const handleChangeGroupBy = useCallback(
    (g: SidebarGroupBy) => {
      void handleUpdateSettings({ sidebarGroupBy: g });
    },
    [handleUpdateSettings]
  );

  const handleChangePinnedOrder = useCallback(
    (order: string[]) => {
      void handleUpdateSettings({ pinnedOrder: order });
    },
    [handleUpdateSettings]
  );

  const handleChangeHarnessOrder = useCallback(
    (order: HarnessGroup[]) => {
      void handleUpdateSettings({ harnessOrder: order });
    },
    [handleUpdateSettings]
  );

  const handleChangeMasterEngine = useCallback(
    (patch: { harness?: HarnessGroup; model?: string }) => {
      if (!state) return;
      void handleUpdateSettings({ master: { ...state.settings.master, ...patch } });
    },
    [state, handleUpdateSettings]
  );

  const handleClearMaster = useCallback(async () => {
    const next = await window.superHarness.clearMasterHistory();
    setState(next);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2800);
  }, []);

  const handleArchiveSession = useCallback(
    async (session: UnifiedSession, killTmux = false) => {
      const res = await window.superHarness.archiveSession(session.id, { killTmux });
      if (res.ok) {
        showToast(`Archived "${session.title}" (${res.method || 'done'})`);
        if (activeSessionId === session.id) {
          const parentTarget =
            session.isSubagent && session.parentSessionId
              ? sessions.find((s) => s.id === session.parentSessionId)
              : undefined;
          const next =
            parentTarget ??
            sessions.find((s) => s.id !== session.id && !s.isSubagent && s.harness !== 'master');
          setActiveSessionId(next?.id || 'master:root');
        }
        if (splitSessionId === session.id) {
          setSplitSessionId(null);
        }
      } else {
        showToast(`Archive failed: ${res.error || 'unknown error'}`);
      }
    },
    [activeSessionId, splitSessionId, sessions, showToast]
  );

  const handleForkSession = useCallback(
    async (session: UnifiedSession) => {
      showToast(`Forking "${session.title}"…`);
      const res = await window.superHarness.forkSession(session.id);
      if (res.ok && res.sessionId) {
        setActiveSessionId(res.sessionId);
        showToast(`Forked "${session.title}"`);
      } else {
        showToast(`Fork failed: ${res.error || 'unknown error'}`);
      }
    },
    [showToast]
  );

  const handleArchiveMany = useCallback(
    async (targets: UnifiedSession[], killTmux = false) => {
      if (targets.length === 0) return;
      if (targets.length === 1) {
        await handleArchiveSession(targets[0], killTmux);
        return;
      }
      const targetIds = new Set(targets.map((t) => t.id));
      if (targetIds.has(activeSessionId)) {
        const next = sessions.find(
          (s) => !targetIds.has(s.id) && !s.isSubagent && s.harness !== 'master'
        );
        setActiveSessionId(next?.id || 'master:root');
      }
      if (splitSessionId && targetIds.has(splitSessionId)) {
        setSplitSessionId(null);
      }

      showToast(`Archiving ${targets.length} sessions…`);
      // Serialize Codex CLI archive calls to avoid SQLite write lock contention;
      // run non-Codex archives in small batches.
      const results: Array<{ ok: boolean }> = [];
      const codexTargets = targets.filter((t) => t.harness === 'codex');
      const otherTargets = targets.filter((t) => t.harness !== 'codex');

      for (const t of codexTargets) {
        results.push(await window.superHarness.archiveSession(t.id, { killTmux }));
      }
      for (let i = 0; i < otherTargets.length; i += 4) {
        const batch = otherTargets.slice(i, i + 4);
        const batchRes = await Promise.all(
          batch.map((t) => window.superHarness.archiveSession(t.id, { killTmux }))
        );
        results.push(...batchRes);
      }

      const okCount = results.filter((r) => r.ok).length;
      const failCount = results.length - okCount;
      showToast(
        failCount > 0
          ? `Archived ${okCount}/${results.length} sessions (${failCount} failed)`
          : `Archived ${okCount} sessions`
      );
      void handleRefresh();
    },
    [activeSessionId, splitSessionId, sessions, handleArchiveSession, showToast, handleRefresh]
  );

  const handleOpenPath = useCallback(
    async (
      filePath: string,
      opts?: {
        startLine?: number;
        endLine?: number;
        mode?: 'auto' | 'internal' | 'editor' | 'file-manager' | 'terminal' | 'system';
        tmuxSession?: string;
      }
    ) => {
      const mode = opts?.mode ?? 'auto';
      const res = await window.superHarness.openPath(filePath, mode, {
        line: opts?.startLine,
        tmuxSession: opts?.tmuxSession,
      });
      if (!res.ok) {
        showToast(res.error || `Could not open ${filePath}`);
        return;
      }
      if (res.action === 'internal') {
        openPreviewTarget({
          path: filePath,
          startLine: opts?.startLine,
          endLine: opts?.endLine,
        });
      }
    },
    [openPreviewTarget, showToast]
  );

  // Prune optimistic pending sessions as soon as real discovery picks them up
  useEffect(() => {
    setPendingSessions((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, UnifiedSession> = {};
      const now = Date.now();
      for (const id of keys) {
        const p = prev[id];
        const discovered = sessions.some(
          (s) => s.id === p.id || (p.nativeId && s.nativeId === p.nativeId)
        );
        if (discovered || now - p.createdAt > 90_000) {
          changed = true;
        } else {
          next[id] = p;
        }
      }
      return changed ? next : prev;
    });
  }, [sessions]);

  const effectiveSessions = useMemo(() => {
    const merged: UnifiedSession[] = [];
    for (const p of Object.values(pendingSessions)) {
      if (!sessions.some((s) => s.id === p.id || (p.nativeId && s.nativeId === p.nativeId))) {
        merged.push(p);
      }
    }
    for (const s of sessions) {
      if (streamingIds.has(s.id)) {
        merged.push(
          s.status === 'running' ? s : { ...s, status: 'running' as const, isLive: true }
        );
        continue;
      }
      const liveOverride = liveWorkingMap[s.id];
      if (liveOverride === true && s.status !== 'running') {
        merged.push({ ...s, status: 'running' as const, isLive: true });
        continue;
      }
      if (liveOverride === false && s.status === 'running') {
        merged.push({ ...s, status: 'idle' as const });
        continue;
      }
      merged.push(s);
    }
    return merged;
  }, [sessions, pendingSessions, streamingIds, liveWorkingMap]);

  const findSessionResilient = useCallback(
    (list: UnifiedSession[], id: string | null): UnifiedSession | undefined => {
      if (!id) return undefined;
      const exact = list.find((s) => s.id === id);
      if (exact) return exact;
      // Fallback by nativeId so a session never drops out of view if its harness variant changes
      const colonIdx = id.indexOf(':');
      if (colonIdx > 0) {
        const nativeId = id.slice(colonIdx + 1);
        if (nativeId) return list.find((s) => s.nativeId === nativeId);
      }
      return undefined;
    },
    []
  );

  const activeSession = useMemo(
    () => findSessionResilient(effectiveSessions, activeSessionId),
    [effectiveSessions, activeSessionId, findSessionResilient]
  );

  const splitSession = useMemo(
    () => findSessionResilient(effectiveSessions, splitSessionId),
    [effectiveSessions, splitSessionId, findSessionResilient]
  );

  const swarmDrawerSession = useMemo(
    () => (swarmDrawerSessionId ? findSessionResilient(effectiveSessions, swarmDrawerSessionId) ?? null : null),
    [effectiveSessions, swarmDrawerSessionId, findSessionResilient]
  );

  const activeSubagents = useMemo(
    () =>
      activeSession
        ? effectiveSessions.filter((s) => s.isSubagent && s.parentSessionId === activeSession.id)
        : [],
    [effectiveSessions, activeSession]
  );

  const splitSubagents = useMemo(
    () =>
      splitSession
        ? effectiveSessions.filter((s) => s.isSubagent && s.parentSessionId === splitSession.id)
        : [],
    [effectiveSessions, splitSession]
  );

  const activeDraft = useMemo(
    () => draftConversations.find((d) => d.id === activeSessionId),
    [draftConversations, activeSessionId]
  );

  const isHistoryTargetValid = useCallback(
    (id: string): boolean => {
      if (id.startsWith('draft:')) {
        return draftConversations.some((d) => d.id === id);
      }
      if (id === 'master:root') return true;
      return Boolean(findSessionResilient(effectiveSessions, id));
    },
    [draftConversations, effectiveSessions, findSessionResilient]
  );

  const isHistoryTargetValidRef = useRef(isHistoryTargetValid);
  isHistoryTargetValidRef.current = isHistoryTargetValid;

  const canGoBack = useMemo(
    () => canStepSessionHistory(sessionHistory, 'back', isHistoryTargetValid),
    [sessionHistory, isHistoryTargetValid]
  );

  const canGoForward = useMemo(
    () => canStepSessionHistory(sessionHistory, 'forward', isHistoryTargetValid),
    [sessionHistory, isHistoryTargetValid]
  );

  const handleNavigateHistory = useCallback((direction: HistoryDirection) => {
    const now = Date.now();
    const last = lastHistoryNavRef.current;
    if (last && last.direction === direction && now - last.at < 80) {
      return;
    }
    const step = stepSessionHistory(
      sessionHistoryRef.current,
      direction,
      isHistoryTargetValidRef.current
    );
    if (!step) return;
    lastHistoryNavRef.current = { direction, at: now };
    navigatingHistoryRef.current = true;
    sessionHistoryRef.current = step.nextState;
    setSessionHistory(step.nextState);
    setActiveSessionId(step.targetId);
  }, []);

  const canPreviewGoBack = useMemo(
    () => canStepPreviewHistory(previewHistory, 'back'),
    [previewHistory]
  );

  const canPreviewGoForward = useMemo(
    () => canStepPreviewHistory(previewHistory, 'forward'),
    [previewHistory]
  );

  const handleNavigatePreviewHistory = useCallback((direction: HistoryDirection) => {
    const now = Date.now();
    const last = lastHistoryNavRef.current;
    if (last && last.direction === direction && now - last.at < 80) {
      return;
    }
    lastHistoryNavRef.current = { direction, at: now };
    const step = stepPreviewHistory(previewHistoryRef.current, direction);
    if (!step) return;
    previewHistoryRef.current = step.nextState;
    setPreviewHistory(step.nextState);
    setPreviewTarget(step.target);
  }, []);

  const handleNavigatePreviewBack = useCallback(
    () => handleNavigatePreviewHistory('back'),
    [handleNavigatePreviewHistory]
  );
  const handleNavigatePreviewForward = useCallback(
    () => handleNavigatePreviewHistory('forward'),
    [handleNavigatePreviewHistory]
  );

  const handleNavigateBack = useCallback(() => handleNavigateHistory('back'), [handleNavigateHistory]);
  const handleNavigateForward = useCallback(() => handleNavigateHistory('forward'), [handleNavigateHistory]);

  // Listen for mouse Back/Forward side buttons (buttons 3 & 4), OS/window app-command/swipe
  // events, and keyboard Back/Forward shortcuts (Alt+←/→, Cmd/Ctrl+[/], BrowserBack/Forward).
  // When focused on or targeting the File/HTML Preview browser drawer, Back/Forward operates
  // exclusively on that browser view and never switches the chat session underneath.
  useEffect(() => {
    const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
    const isEditable = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const dispatchScopedNav = (
      direction: HistoryDirection,
      source: 'mouse' | 'keyboard' | 'ipc',
      target?: EventTarget | null
    ) => {
      const scope = resolveBackForwardScope({
        previewOpen: Boolean(previewTargetRef.current),
        source,
        targetInPreview: isTargetInPreviewBrowser(target),
        activeElementInPreview: isTargetInPreviewBrowser(document.activeElement),
        pointerInPreview: isPointerInPreviewRef.current,
      });
      if (scope === 'preview') {
        handleNavigatePreviewHistory(direction);
      } else {
        handleNavigateHistory(direction);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        dispatchScopedNav('back', 'mouse', e.target);
      } else if (e.button === 4) {
        e.preventDefault();
        dispatchScopedNav('forward', 'mouse', e.target);
      }
    };
    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'BrowserBack') {
        e.preventDefault();
        dispatchScopedNav('back', 'keyboard', e.target);
        return;
      }
      if (e.key === 'BrowserForward') {
        e.preventDefault();
        dispatchScopedNav('forward', 'keyboard', e.target);
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && e.key === '[') {
        e.preventDefault();
        dispatchScopedNav('back', 'keyboard', e.target);
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && e.key === ']') {
        e.preventDefault();
        dispatchScopedNav('forward', 'keyboard', e.target);
        return;
      }
      if (e.altKey && !mod && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if (isMac && isEditable(e.target)) return;
        e.preventDefault();
        dispatchScopedNav(e.key === 'ArrowLeft' ? 'back' : 'forward', 'keyboard', e.target);
      }
    };
    const offIpc = window.superHarness?.onNavigateHistory?.((dir) => {
      dispatchScopedNav(dir, 'ipc');
    });
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('auxclick', onAuxClick, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      offIpc?.();
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('auxclick', onAuxClick, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleNavigateHistory, handleNavigatePreviewHistory]);

  const handleSelectSession = useCallback((id: string) => {
    setActiveSessionId(id);
  }, []);

  const handleOpenInSplit = useCallback((id: string) => {
    setSplitSessionId(id);
  }, []);

  const handleOpenSessionLink = useCallback(
    (href: string, inSplitPane = false) => {
      const target = resolveSessionLink(href, sessions);
      if (!target) {
        showToast('Session not found in Superharness');
        return;
      }
      if (inSplitPane) {
        handleOpenInSplit(target.id);
      } else {
        handleSelectSession(target.id);
      }
    },
    [sessions, handleSelectSession, handleOpenInSplit, showToast]
  );

  const handleOpenSessionLinkPrimary = useCallback(
    (href: string) => handleOpenSessionLink(href, false),
    [handleOpenSessionLink]
  );

  const handleOpenSessionLinkSplit = useCallback(
    (href: string) => handleOpenSessionLink(href, true),
    [handleOpenSessionLink]
  );

  const handleOpenSessionInAntigravity = useCallback(
    async (target: UnifiedSession) => {
      try {
        const res = await window.superHarness.openInHarness(target.id);
        if (!res.ok) {
          showToast(res.error || 'Could not open session in Antigravity');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not open session in Antigravity');
      }
    },
    [showToast]
  );

  const handleOpenSidecarLink = useCallback(
    (href: string, targetSession: UnifiedSession | undefined) => {
      const parsed = parseSidecarLinkHref(href);
      if (!parsed) return;
      if (parsed.isSwarmBoard && targetSession) {
        closePreviewDrawer();
        setSwarmDrawerSessionId(targetSession.id);
        return;
      }
      if (targetSession) {
        void handleOpenSessionInAntigravity(targetSession);
      } else {
        showToast(`Sidecar panel "${parsed.sidecarId}" is only available inside Antigravity`);
      }
    },
    [handleOpenSessionInAntigravity, showToast]
  );

  const handleOpenSidecarLinkPrimary = useCallback(
    (href: string) => handleOpenSidecarLink(href, activeSession),
    [handleOpenSidecarLink, activeSession]
  );

  const handleOpenSidecarLinkSplit = useCallback(
    (href: string) => handleOpenSidecarLink(href, splitSession),
    [handleOpenSidecarLink, splitSession]
  );

  const handleOpenSettings = useCallback(() => {
    setShowSettings(true);
  }, []);

  const handleCloseSplit = useCallback(() => {
    setSplitSessionId(null);
  }, []);

  const handleRefreshCatalog = useCallback(() => {
    void window.superHarness.getHarnessCatalog(true).then((cat) => {
      setCatalog(cat);
    });
  }, []);

  const handleToggleSplitPrimary = useCallback(() => {
    setSplitSessionId((prev) => {
      if (prev) return null;
      return activeSessionId === 'master:root'
        ? sessions.find((s) => s.harness !== 'master' && !s.isSubagent)?.id ?? null
        : 'master:root';
    });
  }, [activeSessionId, sessions]);

  const folders = state?.folders ?? [];
  const masterMessages = state?.masterMessages ?? [];
  const initialLoading = !bootstrapped && effectiveSessions.length === 0;

  const useSystemTitleBar = state?.settings.useSystemTitleBar === true;

  return (
    <DictationProvider settings={state?.settings.dictation} openSetup={openDictationSetup}>
    <SystemTitleBarContext.Provider value={useSystemTitleBar}>
    <div
      className={`h-screen w-screen flex overflow-hidden bg-surface-canvas text-ink-primary ${
        useSystemTitleBar ? 'sh-system-titlebar' : ''
      }`}
    >
      <Sidebar
        width={sidebarWidth}
        harnesses={harnesses}
        enabledHarnesses={state?.settings.enabledHarnesses}
        sessions={effectiveSessions}
        draftConversations={draftConversations}
        usage={usage}
        folders={folders}
        groupBy={state?.settings.sidebarGroupBy ?? 'native'}
        harnessOrder={state?.settings.harnessOrder}
        onChangeHarnessOrder={handleChangeHarnessOrder}
        pinnedOrderSetting={state?.settings.pinnedOrder}
        onChangePinnedOrder={handleChangePinnedOrder}
        activeSessionId={activeSessionId}
        splitSessionId={splitSessionId}
        searchInputRef={searchInputRef}
        loading={initialLoading}
        refreshing={refreshing}
        onSelectSession={handleSelectSession}
        onOpenInSplit={handleOpenInSplit}
        onNewSession={handleCreateDraftConversation}
        onDiscardDraft={handleDiscardDraftConversation}
        onOpenSettings={handleOpenSettings}
        onRefresh={handleRefresh}
        onChangeGroupBy={handleChangeGroupBy}
        onOrganize={handleOrganize}
        onArchiveSession={handleArchiveSession}
        onArchiveMany={handleArchiveMany}
        onForkSession={handleForkSession}
        showListSummaries={Boolean(state?.settings.showListSummaries)}
        phoneAlerts={
          state?.settings.mobileApi?.enabled || (state?.settings.mobileApi?.pairedDevices?.length ?? 0) > 0
            ? { muted: Boolean(state?.settings.quietPhoneWhileActive), onChange: handleChangeQuietPhone }
            : undefined
        }
      />

      {/* Draggable sidebar resize handle (extends right only so it never covers the sidebar scrollbar) */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          setResizingSidebar(true);
        }}
        onDoubleClick={() => {
          setSidebarWidth(312);
          try {
            localStorage.setItem('sh:sidebarWidth', '312');
          } catch {
            // ignore
          }
        }}
        className={`sh-no-drag w-1.5 -mr-1.5 shrink-0 cursor-col-resize transition-colors z-10 ${
          resizingSidebar ? 'bg-zinc-400/50' : 'bg-transparent hover:bg-white/[0.14]'
        }`}
      />

      <main className="flex-1 min-w-0 h-full flex relative">
        <WindowEdgeContext.Provider value={!splitSessionId && !previewTarget && !swarmDrawerSession}>
        {activeDraft ? (
          <DraftSessionPane
            draft={activeDraft}
            catalog={catalog}
            harnesses={harnesses}
            enabledHarnesses={state?.settings.enabledHarnesses}
            onRefreshCatalog={handleRefreshCatalog}
            onUpdateDraft={(patch) => handleUpdateDraftConversation(activeDraft.id, patch)}
            onDiscard={() => handleDiscardDraftConversation(activeDraft.id)}
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            onNavigateBack={handleNavigateBack}
            onNavigateForward={handleNavigateForward}
            onLaunched={(newSid) => {
              // The prompt text lives in the composer draft store; read it before clearing it.
              const launchedDraft = { ...activeDraft, prompt: getComposerDraft(activeDraft.id).text };
              setComposerDraft(activeDraft.id, EMPTY_DRAFT);
              setDraftConversations((prev) => prev.filter((d) => d.id !== launchedDraft.id));
              if (newSid && launchedDraft.harness) {
                const now = Date.now();
                const nativeId = newSid.includes(':') ? newSid.slice(newSid.indexOf(':') + 1) : newSid;
                const harnessGroup =
                  launchedDraft.harness === 'codex'
                    ? 'codex'
                    : launchedDraft.harness === 'antigravity'
                      ? 'antigravity'
                      : launchedDraft.harness === 'muse'
                        ? 'muse'
                        : launchedDraft.harness === 'pi'
                          ? 'pi'
                          : launchedDraft.harness === 'opencode'
                            ? 'opencode'
                            : launchedDraft.harness === 'grok'
                              ? 'grok'
                              : launchedDraft.harness === 'acp'
                                ? 'acp'
                                : 'claude';
                const cwdParts = launchedDraft.cwd.split('/').filter(Boolean);
                const projectName = cwdParts[cwdParts.length - 1] || launchedDraft.cwd || 'Project';
                const titleText =
                  launchedDraft.prompt.trim().slice(0, 80) || `New ${projectName} session`;

                const optimisticSession: UnifiedSession = {
                  id: newSid,
                  nativeId,
                  harness: launchedDraft.harness,
                  harnessGroup,
                  title: titleText,
                  preview: launchedDraft.prompt.trim().slice(0, 140) || 'Starting session…',
                  cwd: launchedDraft.cwd,
                  projectName,
                  model: launchedDraft.model || undefined,
                  status: 'running',
                  isLive: true,
                  isRemote: launchedDraft.harness === 'claude-tmux' && launchedDraft.remoteControl,
                  createdAt: now,
                  updatedAt: now,
                  pinned: false,
                  folderId: null,
                  tags: ['launching'],
                  hidden: false,
                  dispatchMode:
                    launchedDraft.harness === 'codex'
                      ? 'codex-resume'
                      : launchedDraft.harness === 'antigravity'
                        ? 'agy-resume'
                        : launchedDraft.harness === 'muse'
                          ? 'muse-msp'
                          : launchedDraft.harness === 'pi'
                            ? 'pi-rpc'
                            : launchedDraft.harness === 'opencode'
                            ? 'opencode-api'
                            : launchedDraft.harness === 'grok'
                            ? 'grok-acp'
                            : launchedDraft.harness === 'acp'
                            ? 'acp-rpc'
                            : launchedDraft.harness === 'claude-tmux'
                            ? 'tmux-send'
                            : 'claude-resume',
                };

                setPendingSessions((prev) => ({ ...prev, [newSid]: optimisticSession }));

                const launchAttachments = launchedDraft.attachments ?? [];
                if (launchedDraft.prompt.trim() || launchAttachments.length > 0) {
                  const launchBlocks: UnifiedBlock[] = [
                    ...launchAttachments.map((a) => ({
                      type: 'image' as const,
                      path: a.path,
                      name: a.name,
                      dataUrl: a.previewDataUrl,
                    })),
                    ...(launchedDraft.prompt.trim()
                      ? [{ type: 'text' as const, text: launchedDraft.prompt.trim() }]
                      : []),
                  ];
                  rendererTranscriptCache.set(
                    newSid,
                    {
                      sessionId: newSid,
                      messages: [
                        {
                          id: `optimistic-launch-${now}`,
                          role: 'user',
                          timestamp: now,
                          blocks: launchBlocks,
                        },
                      ],
                      totalCount: 1,
                      hasMore: false,
                      sourceMtimeMs: now,
                      liveActivity: { isWorking: true, lastEventAt: now },
                    },
                    DEFAULT_TRANSCRIPT_LIMIT
                  );
                }

                setActiveSessionId(newSid);
              }
              void handleRefresh();
              window.setTimeout(() => void handleRefresh(), 1500);
            }}
          />
        ) : (
          <SessionPane
            session={activeSession}
            initialLoading={initialLoading}
            subagents={activeSubagents}
            folders={folders}
            catalog={catalog}
            isStreamingGlobal={streamingIds.has(activeSessionId)}
            queuedMessages={queuedBySession[activeSessionId] ?? EMPTY_QUEUE}
            onQueueChange={handleQueueChange}
            hasSplitOpen={Boolean(splitSessionId)}
            masterMessages={masterMessages}
            onSelectSession={handleSelectSession}
            onOrganize={handleOrganize}
            onArchiveSession={handleArchiveSession}
            onOpenPath={handleOpenPath}
            onOpenSessionLink={handleOpenSessionLinkPrimary}
            onOpenSidecarLink={handleOpenSidecarLinkPrimary}
            onToggleSplit={handleToggleSplitPrimary}
            onClearMaster={handleClearMaster}
            masterConfig={state?.settings.master}
            harnesses={harnesses}
            enabledHarnesses={state?.settings.enabledHarnesses}
            onChangeMasterEngine={handleChangeMasterEngine}
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            onNavigateBack={handleNavigateBack}
            onNavigateForward={handleNavigateForward}
          />
        )}
        </WindowEdgeContext.Provider>

        {splitSessionId && (
          <WindowEdgeContext.Provider value={!previewTarget && !swarmDrawerSession}>
          <SessionPane
            session={splitSession}
            initialLoading={initialLoading}
            subagents={splitSubagents}
            folders={folders}
            catalog={catalog}
            isStreamingGlobal={streamingIds.has(splitSessionId)}
            queuedMessages={queuedBySession[splitSessionId] ?? EMPTY_QUEUE}
            onQueueChange={handleQueueChange}
            isSplitPane
            hasSplitOpen
            masterMessages={masterMessages}
            onSelectSession={handleOpenInSplit}
            onOrganize={handleOrganize}
            onArchiveSession={handleArchiveSession}
            onOpenPath={handleOpenPath}
            onOpenSessionLink={handleOpenSessionLinkSplit}
            onOpenSidecarLink={handleOpenSidecarLinkSplit}
            onToggleSplit={handleCloseSplit}
            onCloseSplit={handleCloseSplit}
            onClearMaster={handleClearMaster}
            masterConfig={state?.settings.master}
            harnesses={harnesses}
            enabledHarnesses={state?.settings.enabledHarnesses}
            onChangeMasterEngine={handleChangeMasterEngine}
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            onNavigateBack={handleNavigateBack}
            onNavigateForward={handleNavigateForward}
          />
          </WindowEdgeContext.Provider>
        )}

        {(previewTarget || swarmDrawerSession) && (
          <>
            {/* Extends right into the drawer edge only so the left chat scrollbar remains 100% clickable */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={previewTarget ? 'Resize preview panel' : 'Resize Swarm Board panel'}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                setResizingPreview(true);
              }}
              onDoubleClick={() => {
                setPreviewWidth(520);
                try {
                  localStorage.setItem('sh:previewWidth', '520');
                } catch {
                  // ignore
                }
              }}
              className={`sh-no-drag w-1.5 -mr-1.5 shrink-0 cursor-col-resize transition-colors z-10 ${
                resizingPreview ? 'bg-zinc-400/50' : 'bg-transparent hover:bg-white/[0.14]'
              }`}
            />
            <WindowEdgeContext.Provider value>
              {previewTarget ? (
                <FilePreviewDrawer
                  target={previewTarget}
                  width={previewWidth}
                  canGoBack={canPreviewGoBack}
                  canGoForward={canPreviewGoForward}
                  onNavigateBack={handleNavigatePreviewBack}
                  onNavigateForward={handleNavigatePreviewForward}
                  onPointerEnter={() => {
                    isPointerInPreviewRef.current = true;
                  }}
                  onPointerLeave={() => {
                    isPointerInPreviewRef.current = false;
                  }}
                  onClose={closePreviewDrawer}
                  onNavigate={openPreviewTarget}
                  onLaunchExternal={(p, mode, line) =>
                    void handleOpenPath(p, { mode, startLine: line })
                  }
                />
              ) : (
                swarmDrawerSession && (
                  <SwarmBoardDrawer
                    session={swarmDrawerSession}
                    width={previewWidth}
                    onClose={() => setSwarmDrawerSessionId(null)}
                    onSelectSession={handleSelectSession}
                    onOpenPath={(fp, opts) => void handleOpenPath(fp, opts)}
                    onOpenSessionLink={handleOpenSessionLinkPrimary}
                    onOpenInAntigravity={(s) => void handleOpenSessionInAntigravity(s)}
                  />
                )
              )}
            </WindowEdgeContext.Provider>
          </>
        )}

        {toast && (
          <div className="fixed top-14 right-5 z-50 max-w-md flex items-center gap-2.5 px-3.5 py-2 rounded-xl border border-line-subtle bg-surface-popover text-caption text-ink-primary shadow-2xl">
            <span className="truncate">{toast}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
              className="text-ink-faint hover:text-ink-primary transition-colors cursor-pointer shrink-0 leading-none px-0.5"
            >
              ×
            </button>
          </div>
        )}
        <WindowCloseButton />
      </main>

      {/* Transparent pointer shield during pane resize so embedded iframes (HTML/PDF previews) cannot swallow mouseup */}
      {(resizingSidebar || resizingPreview) && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-[90] cursor-col-resize select-none"
        />
      )}

      {showSettings && state && (
        <SettingsModal
          harnesses={harnesses}
          state={state}
          controlPort={controlPort}
          initialTab={settingsTab}
          onClose={() => {
            setShowSettings(false);
            setSettingsTab(undefined);
          }}
          onRefresh={() => void handleRefresh()}
          onUpdateSettings={(p) => void handleUpdateSettings(p)}
          onOrganize={(a) => void handleOrganize(a)}
        />
      )}
    </div>
    </SystemTitleBarContext.Provider>
    </DictationProvider>
  );
};

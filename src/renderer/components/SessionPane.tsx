import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HARNESS_TITLES } from '../utils/harnessMeta';
import { ArrowDown, ChevronDown, ChevronRight, FileText, GitFork, SquareTerminal, Terminal } from 'lucide-react';
import type {
  HarnessCatalog,
  HarnessDetection,
  HarnessGroup,
  ImageAttachment,
  LiveActivityState,
  MasterEngineConfig,
  OrganizeAction,
  QueuedMessageItem,
  SessionFolder,
  SessionTranscriptResult,
  UnifiedBlock,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import {
  Badge,
  Button,
  Modal,
  SessionPaneSkeleton,
  TranscriptSkeleton,
  WorkingIndicator,
  WorkingOrb,
} from '../ui';
import { saveTranscriptSnapshot } from '../utils/bootstrapCache';
import { workingToneColor } from '../ui/WorkingOrb';
import { isBusyDispatchError } from '../utils/queueStorage';
import {
  captureStreamTurnBaseline,
  appendStreamDelta,
  endingStreamParagraph,
  DEFAULT_TRANSCRIPT_LIMIT,
  isTranscriptEquivalent,
  rendererTranscriptCache,
  resolveVisibleStreamingOverlay,
  type StreamTurnBaseline,
} from '../utils/transcriptCache';
import {
  AssistantMessageView,
  CoalescedBlockView,
  CollapsedTraceGroup,
  InteractiveQuestionCard,
  isTraceBlock,
  UserMessageView,
} from './CoalescedBlockView';
import { ImageLightbox, type PreviewImageItem } from './ImageLightbox';
import { LiveStepsBar } from './LiveStepsBar';
import { QueuedMessagesTray } from './QueuedMessagesTray';
import { SessionComposer } from './SessionComposer';
import { SessionHeader } from './SessionHeader';
import { reconcileById, reuseIfEqual } from '../utils/reconcile';
import { filesToAttachments, isImageAttachment } from '../utils/attachments';
import { useStableCallback } from '../utils/useStableCallback';
import { setComposerDraft, useComposerDraft } from '../utils/composerDraftStore';

interface FailedUserEntry {
  msg: UnifiedMessage;
  prompt: string;
  attachments: ImageAttachment[];
}

const FAILED_MESSAGES_STORAGE_KEY = 'sh:failedUserMessages';

function loadFailedMessagesCache(): Map<string, FailedUserEntry[]> {
  const map = new Map<string, FailedUserEntry[]>();
  try {
    const raw = localStorage.getItem(FAILED_MESSAGES_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, FailedUserEntry[]>;
    if (parsed && typeof parsed === 'object') {
      for (const [sid, list] of Object.entries(parsed)) {
        if (Array.isArray(list) && list.length > 0) map.set(sid, list);
      }
    }
  } catch {
    // ignore storage read errors
  }
  return map;
}

function saveFailedMessagesCache(map: Map<string, FailedUserEntry[]>): void {
  try {
    const obj: Record<string, FailedUserEntry[]> = {};
    for (const [sid, list] of map.entries()) {
      if (list.length === 0) continue;
      // Strip bulky base64 previewDataUrl/dataUrl so localStorage stays lean; files reload via sh-media://path
      obj[sid] = list.map((e) => ({
        prompt: e.prompt,
        attachments: e.attachments.map(({ previewDataUrl: _drop, ...rest }) => rest),
        msg: {
          ...e.msg,
          blocks: e.msg.blocks.map((b) =>
            b.type === 'image' && b.path ? { type: 'image', path: b.path, name: b.name } : b
          ),
        },
      }));
    }
    if (Object.keys(obj).length === 0) {
      localStorage.removeItem(FAILED_MESSAGES_STORAGE_KEY);
    } else {
      localStorage.setItem(FAILED_MESSAGES_STORAGE_KEY, JSON.stringify(obj));
    }
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Persists failed user messages per session across transcript reloads, session
 * switches, and app restarts so unsent prompts stay visible with a `!` indicator
 * until retried or dismissed.
 */
const failedUserMessagesBySession = loadFailedMessagesCache();

export type { ComposerDraft } from '../utils/composerDraftStore';

interface Props {
  session: UnifiedSession | undefined;
  initialLoading?: boolean;
  subagents: UnifiedSession[];
  folders: SessionFolder[];
  catalog?: HarnessCatalog | null;
  isStreamingGlobal?: boolean;
  queuedMessages: QueuedMessageItem[];
  onQueueChange: (
    sessionId: string,
    updater: QueuedMessageItem[] | ((prev: QueuedMessageItem[]) => QueuedMessageItem[])
  ) => void;
  isSplitPane?: boolean;
  hasSplitOpen: boolean;
  masterMessages: UnifiedMessage[];
  onSelectSession: (id: string) => void;
  onOrganize: (actions: OrganizeAction[]) => void;
  onArchiveSession: (session: UnifiedSession, killTmux?: boolean) => void;
  onOpenPath: (
    filePath: string,
    opts?: {
      startLine?: number;
      endLine?: number;
      mode?: 'auto' | 'internal' | 'editor' | 'file-manager' | 'terminal';
      tmuxSession?: string;
    }
  ) => void;
  onOpenSessionLink?: (href: string) => void;
  onOpenSidecarLink?: (href: string) => void;
  onToggleSplit: () => void;
  onCloseSplit?: () => void;
  onClearMaster: () => void;
  /** Master Orchestrator engine (harness + model) shown and changed from the composer chip. */
  masterConfig?: MasterEngineConfig;
  harnesses?: HarnessDetection[];
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>;
  onChangeMasterEngine?: (patch: { harness?: HarnessGroup; model?: string }) => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
}

/**
 * Primary or split conversation pane. Coordinates stale-while-revalidate
 * transcript caching, real-time inotify updates, live streaming, universal
 * message queueing, and image paste/drop while delegating chrome to
 * SessionHeader, LiveStepsBar, QueuedMessagesTray, and SessionComposer.
 */
export const SessionPane: React.FC<Props> = ({
  session,
  initialLoading = false,
  subagents,
  folders,
  catalog,
  isStreamingGlobal = false,
  queuedMessages,
  onQueueChange,
  isSplitPane,
  hasSplitOpen,
  masterMessages,
  onSelectSession,
  onOrganize,
  onArchiveSession,
  onOpenPath,
  onOpenSessionLink,
  onOpenSidecarLink,
  onToggleSplit,
  onCloseSplit,
  onClearMaster,
  masterConfig,
  harnesses,
  enabledHarnesses,
  onChangeMasterEngine,
  canGoBack,
  canGoForward,
  onNavigateBack,
  onNavigateForward,
}) => {
  const [stats, setStats] = useState<SessionTranscriptResult['stats']>();
  const [messages, setMessages] = useState<UnifiedMessage[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [liveActivity, setLiveActivity] = useState<LiveActivityState | undefined>(undefined);
  const [limit, setLimit] = useState(DEFAULT_TRANSCRIPT_LIMIT);
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const pendingPrependScrollRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);

  const [sending, setSending] = useState(false);
  const [dispatchNote, setDispatchNote] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState('');
  const [streamingBlocks, setStreamingBlocks] = useState<UnifiedBlock[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [lightbox, setLightbox] = useState<{
    images: PreviewImageItem[];
    index: number;
  } | null>(null);
  const [confirmRestartInTmux, setConfirmRestartInTmux] = useState(false);
  const [restartInTmuxBusy, setRestartInTmuxBusy] = useState(false);
  const [submittedQuestionKeys, setSubmittedQuestionKeys] = useState<Set<string>>(() => new Set());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickyBottomRef = useRef(true);
  const lastResultRef = useRef<SessionTranscriptResult | null>(null);
  const messagesRef = useRef<UnifiedMessage[]>([]);
  messagesRef.current = messages;
  const streamBaselineRef = useRef<StreamTurnBaseline | null>(null);
  const streamingItemIdRef = useRef<string | null>(null);
  const pendingOptimisticRef = useRef<{
    sessionId: string;
    msg: UnifiedMessage;
    promptText: string;
    attachments: ImageAttachment[];
    sentAt: number;
  } | null>(null);
  const currentSessionRef = useRef(session?.id ?? '');
  currentSessionRef.current = session?.id ?? '';

  const mergeWithOptimistic = useCallback(
    (
      reqId: string,
      incoming: UnifiedMessage[],
      incomingActivity?: LiveActivityState
    ): UnifiedMessage[] => {
      let result = incoming;
      const failedList = failedUserMessagesBySession.get(reqId);
      if (failedList && failedList.length > 0) {
        const existingIds = new Set(result.map((m) => m.id));
        const toAppend = failedList
          .map((e) => e.msg)
          .filter((m) => !existingIds.has(m.id));
        if (toAppend.length > 0) {
          result = [...result, ...toAppend];
        }
      }

      const pending = pendingOptimisticRef.current;
      if (!pending || pending.sessionId !== reqId) return result;
      // Expire after 25s if the harness never wrote it
      if (Date.now() - pending.sentAt > 25_000) {
        pendingOptimisticRef.current = null;
        return result;
      }
      // If the harness routed the message into its native queue (e.g. Codex active-writer fallback),
      // drop the optimistic transcript bubble so it isn't shown twice.
      const matchedInNativeQueue = (incomingActivity?.queuedMessages ?? []).some(
        (q) =>
          (pending.promptText && q.text.trim() === pending.promptText) ||
          q.createdAt >= pending.sentAt - 2000
      );
      if (matchedInNativeQueue) {
        pendingOptimisticRef.current = null;
        return result;
      }
      // Once the real transcript contains this user message (or any newer user message,
      // or an answered AskUserQuestion block matching the reply), drop the optimistic copy
      const matched = incoming.some((m) => {
        if (m.role === 'assistant' && m.timestamp >= pending.sentAt - 120_000) {
          const answeredQ = m.blocks.some(
            (b) =>
              b.type === 'question' &&
              Boolean(b.answered) &&
              b.questions.some(
                (q) =>
                  Boolean(q.answer) &&
                  (pending.promptText.includes(q.question) || pending.promptText.includes(q.answer!))
              )
          );
          if (answeredQ) return true;
        }
        if (m.role !== 'user') return false;
        if (m.timestamp >= pending.sentAt - 2000) return true;
        if (!pending.promptText) return false;
        return m.blocks.some(
          (b) => b.type === 'text' && b.text.trim() === pending.promptText
        );
      });
      if (matched) {
        pendingOptimisticRef.current = null;
        return result;
      }
      return [...result, pending.msg];
    },
    []
  );

  const markPendingFailed = useCallback((targetSid: string, errorText: string): boolean => {
    const pending = pendingOptimisticRef.current;
    if (!pending || pending.sessionId !== targetSid) return false;
    const failedMsg: UnifiedMessage = { ...pending.msg, error: errorText };
    const existing = failedUserMessagesBySession.get(targetSid) ?? [];
    failedUserMessagesBySession.set(targetSid, [
      ...existing.filter((e) => e.msg.id !== failedMsg.id),
      { msg: failedMsg, prompt: pending.promptText, attachments: pending.attachments },
    ]);
    saveFailedMessagesCache(failedUserMessagesBySession);
    pendingOptimisticRef.current = null;
    if (currentSessionRef.current === targetSid) {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === failedMsg.id);
        if (idx !== -1) {
          const next = [...prev];
          next[idx] = failedMsg;
          return next;
        }
        return [...prev, failedMsg];
      });
    }
    return true;
  }, []);

  const isMaster = session?.harness === 'master';
  const sessionId = session?.id ?? '';
  const paneId = isSplitPane ? 'split' : 'primary';

  // The draft lives in an external store: typing re-renders this pane only, never App or the sidebar.
  const draft = useComposerDraft(sessionId);
  const onDraftChange = setComposerDraft;
  const input = draft.text;
  const attachments = draft.attachments;

  const setInput = useCallback(
    (updater: string | ((prev: string) => string)) => {
      const targetId = currentSessionRef.current;
      if (!targetId) return;
      onDraftChange(targetId, (prev) => ({
        ...prev,
        text: typeof updater === 'function' ? updater(prev.text) : updater,
      }));
    },
    [onDraftChange]
  );

  const setAttachments = useCallback(
    (updater: ImageAttachment[] | ((prev: ImageAttachment[]) => ImageAttachment[])) => {
      const targetId = currentSessionRef.current;
      if (!targetId) return;
      onDraftChange(targetId, (prev) => ({
        ...prev,
        attachments: typeof updater === 'function' ? updater(prev.attachments) : updater,
      }));
    },
    [onDraftChange]
  );

  // Hydrate instantly from renderer LRU cache on session switch (stale-while-revalidate)
  // so revisiting or clicking a prefetched chat has zero loading flash.
  useEffect(() => {
    setDispatchNote(null);
    setStreamError(null);
    setStreamingText('');
    setStreamingBlocks([]);
    setIsStreaming(false);
    streamBaselineRef.current = null;
    streamingItemIdRef.current = null;
    setTasksExpanded(false);
    setLightbox(null);
    stickyBottomRef.current = true;

    if (!sessionId) {
      lastResultRef.current = null;
      setMessages([]);
      setTotalCount(0);
      setStats(undefined);
      setLiveActivity(undefined);
      setLimit(DEFAULT_TRANSCRIPT_LIMIT);
      setLoading(false);
      return;
    }

    if (isMaster) {
      lastResultRef.current = null;
      setMessages(masterMessages);
      setTotalCount(masterMessages.length);
      setStats(undefined);
      setLiveActivity(undefined);
      setLimit(DEFAULT_TRANSCRIPT_LIMIT);
      setLoading(false);
      return;
    }

    const cached = rendererTranscriptCache.get(sessionId);
    if (cached) {
      lastResultRef.current = cached.result;
      setMessages(mergeWithOptimistic(sessionId, cached.result.messages, cached.result.liveActivity));
      setTotalCount(cached.result.totalCount);
      setStats(cached.result.stats);
      setLiveActivity(cached.result.liveActivity);
      setLimit(Math.max(DEFAULT_TRANSCRIPT_LIMIT, cached.fetchedLimit));
      setLoading(false);
    } else {
      lastResultRef.current = null;
      setMessages(mergeWithOptimistic(sessionId, []));
      setTotalCount(0);
      setStats(undefined);
      setLiveActivity(undefined);
      setLimit(DEFAULT_TRANSCRIPT_LIMIT);
    }
  }, [sessionId, isMaster]);

  const loadTranscript = useCallback(
    async (silent = false, targetLimit?: number) => {
      const reqId = sessionId;
      const reqLimit = targetLimit ?? limit;
      if (!reqId) return;
      if (isMaster) {
        setMessages(masterMessages);
        setTotalCount(masterMessages.length);
        return;
      }
      const hasCached = rendererTranscriptCache.has(reqId);
      if (!silent && !hasCached) setLoading(true);
      try {
        const res = await window.superHarness.getTranscript(reqId, reqLimit);
        // Preserve a freshly seeded optimistic launch prompt until the harness flushes its first turn
        const prevOpt = lastResultRef.current;
        const preserveLaunchSeed =
          res.messages.length === 0 &&
          prevOpt?.sessionId === reqId &&
          prevOpt.messages.some((m) => m.id.startsWith('optimistic-launch-')) &&
          Date.now() - prevOpt.sourceMtimeMs < 25_000;
        if (preserveLaunchSeed) return;

        rendererTranscriptCache.set(reqId, res, reqLimit);
        if (!isSplitPane && res.messages.length > 0) {
          saveTranscriptSnapshot(reqId, res);
        }
        // Guard against out-of-order async responses after switching sessions
        if (currentSessionRef.current !== reqId) return;
        if (!isTranscriptEquivalent(lastResultRef.current, res)) {
          lastResultRef.current = res;
          const merged = mergeWithOptimistic(reqId, res.messages, res.liveActivity);
          setMessages((prev) => reconcileById(prev, merged));
          setTotalCount(res.totalCount);
          setStats(res.stats);
          setLiveActivity(res.liveActivity);
        }
      } finally {
        if (currentSessionRef.current === reqId) {
          setLoading(false);
          setLoadingEarlier(false);
          const pendingScroll = pendingPrependScrollRef.current;
          if (pendingScroll) {
            pendingPrependScrollRef.current = null;
            requestAnimationFrame(() => {
              const el = scrollRef.current;
              if (!el) return;
              const delta = el.scrollHeight - pendingScroll.prevHeight;
              if (delta > 0) {
                el.scrollTop = pendingScroll.prevTop + delta;
              }
            });
          }
        }
      }
    },
    [sessionId, isMaster, masterMessages, limit]
  );

  useEffect(() => {
    const cached = sessionId && !isMaster ? rendererTranscriptCache.get(sessionId) : null;
    const silent = Boolean(cached && cached.fetchedLimit >= limit);
    void loadTranscript(silent, limit);
  }, [sessionId, limit, isMaster, loadTranscript]);

  useEffect(() => {
    if (isMaster) {
      setMessages(masterMessages);
      setTotalCount(masterMessages.length);
    }
  }, [isMaster, masterMessages]);

  // Real-time Linux inotify live push subscription
  useEffect(() => {
    if (!sessionId || isMaster) {
      void window.superHarness.watchSession(paneId, null);
      return;
    }
    void window.superHarness.watchSession(paneId, sessionId, limit);
    const off = window.superHarness.onTranscriptUpdated((res) => {
      rendererTranscriptCache.set(res.sessionId, res, Math.max(limit, res.messages.length));
      if (res.sessionId !== sessionId) return;
      if (!isTranscriptEquivalent(lastResultRef.current, res)) {
        lastResultRef.current = res;
        // Keep unchanged messages' identity so memoized message views skip re-rendering.
        const merged = mergeWithOptimistic(sessionId, res.messages, res.liveActivity);
        setMessages((prev) => reconcileById(prev, merged));
        setTotalCount(res.totalCount);
        setStats(res.stats);
        setLiveActivity((prev) => reuseIfEqual(prev, res.liveActivity));
      }
    });
    return () => {
      off();
      void window.superHarness.watchSession(paneId, null);
    };
  }, [paneId, sessionId, limit, isMaster]);

  // Direct IPC stream listener (never drops error/delta/done events)
  useEffect(() => {
    if (!sessionId) return;
    return window.superHarness.onStreamEvent((ev) => {
      if (ev.sessionId !== sessionId) return;
      if (ev.kind === 'start') {
        streamBaselineRef.current = captureStreamTurnBaseline(messagesRef.current);
        streamingItemIdRef.current = null;
        setIsStreaming(true);
        setStreamError(null);
        setStreamingText('');
        setStreamingBlocks([]);
      } else if (ev.kind === 'delta' && ev.text) {
        if (!streamBaselineRef.current) {
          streamBaselineRef.current = captureStreamTurnBaseline(messagesRef.current);
        }
        setIsStreaming(true);
        const previousItemId = streamingItemIdRef.current;
        if (ev.itemId) streamingItemIdRef.current = ev.itemId;
        setStreamingText((prev) => appendStreamDelta(prev, ev.text!, previousItemId, ev.itemId));
      } else if (ev.kind === 'block' && ev.block) {
        if (!streamBaselineRef.current) {
          streamBaselineRef.current = captureStreamTurnBaseline(messagesRef.current);
        }
        setIsStreaming(true);
        if (ev.block.type === 'text') {
          const text = ev.block.text;
          setStreamingText((prev) => endingStreamParagraph(prev) + text);
        } else {
          setStreamingBlocks((prev) => [...prev, ev.block!]);
          setStreamingText(endingStreamParagraph);
        }
      } else if (ev.kind === 'error' && ev.error) {
        // Attach the error directly to the user message so it stays in the transcript with a `!` indicator
        const attached = markPendingFailed(sessionId, ev.error);
        if (!attached) {
          setStreamError(ev.error);
        }
      } else if (ev.kind === 'done') {
        streamBaselineRef.current = null;
        streamingItemIdRef.current = null;
        setIsStreaming(false);
        setStreamingText('');
        setStreamingBlocks([]);
        void loadTranscript(true);
        setTimeout(() => void loadTranscript(true), 1200);
      }
    });
  }, [sessionId, loadTranscript]);

  // Smooth sticky bottom scroll (re-runs whenever messages, streaming, or Working indicator height changes)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickyBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    const raf = window.requestAnimationFrame(() => {
      if (scrollRef.current && stickyBottomRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    messages,
    streamingText,
    streamingBlocks.length,
    isStreaming,
    isStreamingGlobal,
    liveActivity?.isWorking,
    liveActivity?.focus,
  ]);

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const activeQuestion = useMemo(() => {
    for (let mi = messages.length - 1; mi >= 0; mi--) {
      const msg = messages[mi];
      if (msg.role === 'user') return null;
      if (msg.role !== 'assistant') continue;
      for (let bi = msg.blocks.length - 1; bi >= 0; bi--) {
        const block = msg.blocks[bi];
        if (block.type !== 'question') continue;
        const isAnswered =
          Boolean(block.answered) ||
          block.questions.some((q) => Boolean(q.answer && q.answer.trim().length > 0));
        if (isAnswered || block.questions.length === 0) continue;
        const sig = block.questions.map((q) => q.question).join('|');
        return {
          key: `${msg.id}::${sig}`,
          messageId: msg.id,
          blockIndex: bi,
          questions: block.questions,
        };
      }
    }
    return null;
  }, [messages]);

  const showActiveQuestion = Boolean(
    activeQuestion && !submittedQuestionKeys.has(activeQuestion.key)
  );

  useEffect(() => {
    setShowScrollToBottom(false);
    setSubmittedQuestionKeys(new Set());
  }, [session?.id]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickyBottomRef.current = distFromBottom < 90;
    const shouldShow = distFromBottom > 180;
    setShowScrollToBottom((prev) => (prev === shouldShow ? prev : shouldShow));
  };

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickyBottomRef.current = true;
    setShowScrollToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  // File paste / drop helper (captures targetSessionId + uses functional draft updates)
  const ingestFiles = useCallback(
    async (files: FileList | File[]) => {
      const targetSessionId = currentSessionRef.current;
      if (!targetSessionId) return;
      const saved = await filesToAttachments(files);
      if (saved.length === 0) return;
      onDraftChange(targetSessionId, (prev) => ({
        ...prev,
        attachments: [...prev.attachments, ...saved],
      }));
    },
    [onDraftChange]
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const targetSessionId = currentSessionRef.current;
      if (!targetSessionId) return;

      const pastedFiles: File[] = [];
      const seen = new Set<string>();
      const pushFile = (f: File | null) => {
        if (!f) return;
        const key = `${f.name}:${f.size}:${f.type}`;
        if (seen.has(key)) return;
        seen.add(key);
        pastedFiles.push(f);
      };

      const items = e.clipboardData?.items;
      if (items) {
        for (const item of Array.from(items)) {
          if (item.kind === 'file') pushFile(item.getAsFile());
        }
      }
      if (pastedFiles.length === 0 && e.clipboardData?.files?.length) {
        for (const f of Array.from(e.clipboardData.files)) pushFile(f);
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        await ingestFiles(pastedFiles);
        return;
      }

      // Fallback for Wayland/Electron clipboards where clipboardData omits image items
      const plainText = e.clipboardData?.getData('text/plain') || '';
      if (!plainText) {
        const nativeImg = await window.superHarness.readClipboardImage();
        if (nativeImg) {
          onDraftChange(targetSessionId, (prev) => ({
            ...prev,
            attachments: [...prev.attachments, nativeImg],
          }));
        }
      }
    },
    [ingestFiles, onDraftChange]
  );

  const handlePickImages = useCallback(async () => {
    const picked = await window.superHarness.pickAttachmentFiles();
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked]);
    }
  }, [setAttachments]);

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      setAttachments((prev) => prev.filter((x) => x.id !== id));
    },
    [setAttachments]
  );

  const effectiveStreaming = isStreaming || isStreamingGlobal;
  const isAgentBusy =
    !isMaster &&
    (effectiveStreaming || Boolean(liveActivity?.isWorking) || session?.status === 'running');

  const dispatchMessageNow = useCallback(
    async (
      prompt: string,
      msgAttachments: ImageAttachment[],
      opts?: { force?: boolean }
    ) => {
      if (!session) return;
      if (!prompt && msgAttachments.length === 0) return;

      setSending(true);
      setDispatchNote(null);
      setStreamError(null);
      stickyBottomRef.current = true;

      let optimisticId: string | null = null;
      const compact = session.harnessGroup === 'pi' && /^\/compact(?:\s|$)/.test(prompt.trim());
      if (!isMaster && !compact) {
        const fileRefs = msgAttachments
          .filter((a) => !isImageAttachment(a))
          .map((a) => `[Attached file: ${a.path}]`)
          .join('\n');
        const shownText = [fileRefs, prompt].filter(Boolean).join('\n\n');
        const optimisticBlocks: UnifiedBlock[] = [
          ...msgAttachments.filter(isImageAttachment).map((a) => ({
            type: 'image' as const,
            path: a.path,
            name: a.name,
            dataUrl: a.previewDataUrl,
          })),
          ...(shownText ? [{ type: 'text' as const, text: shownText }] : []),
        ];
        const sentAt = Date.now();
        const optMsg: UnifiedMessage = {
          id: `opt-${sentAt}`,
          role: 'user',
          timestamp: sentAt,
          blocks: optimisticBlocks,
        };
        optimisticId = optMsg.id;
        pendingOptimisticRef.current = {
          sessionId: session.id,
          msg: optMsg,
          promptText: prompt.trim(),
          attachments: msgAttachments,
          sentAt,
        };
        setMessages((prev) => [...prev, optMsg]);
      }

      try {
        const res = await window.superHarness.sendMessage(
          session.id,
          prompt,
          msgAttachments.length > 0 ? msgAttachments : undefined,
          opts
        );
        if (!res.ok) {
          const errText = res.error || 'Dispatch failed';
          // Never fail a user's prompt with a red "Not delivered" banner when the harness
          // is mid-turn (unless the user explicitly forced Send Now and it genuinely errored)
          if (!opts?.force && isBusyDispatchError(errText)) {
            if (pendingOptimisticRef.current?.msg.id === optimisticId) {
              pendingOptimisticRef.current = null;
            }
            if (optimisticId) {
              setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
            }
            if (session.harnessGroup === 'codex') {
              try {
                const qRes = await window.superHarness.queueMessage(
                  session.id,
                  prompt,
                  msgAttachments.length > 0 ? msgAttachments : undefined
                );
                if (qRes.ok) {
                  void loadTranscript(true);
                  return;
                }
              } catch {
                // Fall back to Superharness persistent queue below
              }
            }
            const queuedItem: QueuedMessageItem = {
              id: `sh-q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              text: prompt,
              attachments: msgAttachments.length > 0 ? msgAttachments : undefined,
              createdAt: Date.now(),
              source: 'super-harness',
            };
            onQueueChange(session.id, (prev) => [...prev, queuedItem]);
            return;
          }
          const attached = markPendingFailed(session.id, errText);
          if (!attached) setStreamError(errText);
        } else {
          // A message that went through says nothing: how it was delivered (tmux typing,
          // app-server…) is internal and only belongs in the host log.
          setDispatchNote(null);
          if (compact) void loadTranscript(true);
          if (session.dispatchMode === 'tmux-send') {
            setTimeout(() => void loadTranscript(true), 1200);
          }
        }
      } finally {
        setSending(false);
      }
    },
    [session, isMaster, loadTranscript, onQueueChange]
  );

  const handleDismissFailed = useCallback(
    (msgId: string) => {
      if (!sessionId) return;
      const list = failedUserMessagesBySession.get(sessionId);
      if (list) {
        const next = list.filter((e) => e.msg.id !== msgId);
        if (next.length > 0) failedUserMessagesBySession.set(sessionId, next);
        else failedUserMessagesBySession.delete(sessionId);
        saveFailedMessagesCache(failedUserMessagesBySession);
      }
      setMessages((prev) => prev.filter((m) => m.id !== msgId));
    },
    [sessionId]
  );

  const handleRetryFailed = useCallback(
    (msg: UnifiedMessage) => {
      if (!sessionId) return;
      const list = failedUserMessagesBySession.get(sessionId) ?? [];
      const entry = list.find((e) => e.msg.id === msg.id);
      const fallbackText = msg.blocks
        .filter((b): b is Extract<UnifiedBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      handleDismissFailed(msg.id);
      void dispatchMessageNow(entry?.prompt ?? fallbackText, entry?.attachments ?? []);
    },
    [sessionId, handleDismissFailed, dispatchMessageNow]
  );

  const handleQueue = useCallback(async () => {
    if (!session || isMaster) return;
    const prompt = input.trim();
    const currentAttachments = attachments;
    if (!prompt && currentAttachments.length === 0) return;

    onDraftChange(session.id, { text: '', attachments: [] });

    if (session.harnessGroup === 'codex') {
      try {
        const qRes = await window.superHarness.queueMessage(
          session.id,
          prompt,
          currentAttachments.length > 0 ? currentAttachments : undefined
        );
        if (qRes.ok) {
          void loadTranscript(true);
          setTimeout(() => void loadTranscript(true), 600);
          return;
        }
      } catch {
        // Fall back to Superharness's persistent queue below
      }
    }

    const queuedItem: QueuedMessageItem = {
      id: `sh-q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: prompt,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
      createdAt: Date.now(),
      source: 'super-harness',
    };
    onQueueChange(session.id, (prev) => [...prev, queuedItem]);
  }, [session, isMaster, input, attachments, onDraftChange, onQueueChange, loadTranscript]);

  const handleSend = useCallback(
    async (customText?: string) => {
      if (!session) return;
      const prompt = (customText ?? input).trim();
      const currentAttachments = customText ? [] : attachments;
      if (!prompt && currentAttachments.length === 0) return;

      if (!customText) {
        onDraftChange(session.id, { text: '', attachments: [] });
      }

      // Default Enter always sends/steers immediately (even while working);
      // Ctrl+Enter / Option+Enter explicitly queues for after the current turn.
      await dispatchMessageNow(
        prompt,
        currentAttachments,
        isAgentBusy ? { force: true } : undefined
      );
    },
    [session, input, attachments, isAgentBusy, onDraftChange, dispatchMessageNow]
  );

  // Auto-dequeue is coordinated globally in App.tsx so queued messages drain across
  // all sessions (active, split, and background tabs) and persist across restarts.

  const manageHostQueue = useCallback(async (id: string, action: 'send' | 'remove') => {
    if (!session) return false;
    const reqId = session.id;
    setDispatchNote(null);
    try {
      const result = await window.superHarness.manageQueuedMessage(reqId, id, action);
      if (currentSessionRef.current !== reqId) return result.ok;
      if (!result.ok) setDispatchNote(result.error || 'Could not update the queued message.');
      else setLiveActivity((prev) => prev && ({ ...prev, queuedMessages: prev.queuedMessages?.filter((q) => q.id !== id) }));
      void loadTranscript(true);
      return result.ok;
    } catch (err) {
      if (currentSessionRef.current === reqId) setDispatchNote(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [session, loadTranscript]);

  const handleQueueSendNow = useCallback(
    async (id: string) => {
      if (!session) return;
      const item = queuedMessages.find((q) => q.id === id);
      if (!item) { await manageHostQueue(id, 'send'); return; }
      onQueueChange(session.id, (prev) => prev.filter((q) => q.id !== id));
      await dispatchMessageNow(item.text, item.attachments ?? [], { force: true });
    },
    [session, queuedMessages, onQueueChange, dispatchMessageNow, manageHostQueue]
  );

  const handleQueueEdit = useCallback(
    async (id: string) => {
      if (!session) return;
      const local = queuedMessages.find((q) => q.id === id);
      const item =
        local ??
        liveActivity?.queuedMessages?.find(
          (q) =>
            q.id === id &&
            (q.source === 'super-harness' || (session.harnessGroup === 'codex' && q.id.startsWith('codex-q-')))
        );
      if (!item) return;
      if (local) onQueueChange(session.id, (prev) => prev.filter((q) => q.id !== id));
      else if (!(await manageHostQueue(id, 'remove'))) return;
      onDraftChange(session.id, (prev) => ({
        text: prev.text ? `${item.text}\n${prev.text}` : item.text,
        attachments: [...(item.attachments ?? []), ...prev.attachments],
      }));
      setTimeout(() => textareaRef.current?.focus(), 20);
    },
    [session, queuedMessages, liveActivity?.queuedMessages, onQueueChange, onDraftChange, manageHostQueue]
  );

  const handleQueueRemove = useCallback(
    async (id: string) => {
      if (!session) return;
      if (queuedMessages.some((q) => q.id === id)) onQueueChange(session.id, (prev) => prev.filter((q) => q.id !== id));
      else await manageHostQueue(id, 'remove');
    },
    [session, queuedMessages, onQueueChange, manageHostQueue]
  );

  const combinedQueue = useMemo<QueuedMessageItem[]>(() => {
    const nativeItems = liveActivity?.queuedMessages ?? [];
    return [...nativeItems, ...queuedMessages];
  }, [liveActivity?.queuedMessages, queuedMessages]);

  const visibleStreaming = useMemo(
    () =>
      isStreaming
        ? resolveVisibleStreamingOverlay(
            messages,
            streamBaselineRef.current,
            streamingBlocks,
            streamingText
          )
        : { showBlocks: [], showText: '' },
    [isStreaming, messages, streamingBlocks, streamingText]
  );

  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    setStopping(false);
    setDispatchNote(null);
  }, [session?.id]);

  useEffect(() => {
    if (!isAgentBusy) {
      setStopping(false);
    }
  }, [isAgentBusy]);

  const handleAbort = useCallback(async () => {
    if (!session || stopping) return;
    setStopping(true);
    setDispatchNote(null);
    try {
      const res = await window.superHarness.abortRun(session.id);
      if (res && res.ok === false) {
        setDispatchNote(res.error || 'Could not stop this turn.');
        setStopping(false);
        return;
      }
      setIsStreaming(false);
    } catch (err) {
      setDispatchNote(err instanceof Error ? err.message : 'Could not stop this turn.');
      setStopping(false);
    }
  }, [session, stopping]);

  const handleMessageOpenPath = useCallback(
    (fp: string, opts?: { startLine?: number; endLine?: number }) => {
      onOpenPath(fp, opts);
    },
    [onOpenPath]
  );

  const handleQuickReply = useCallback(
    (txt: string) => {
      void handleSend(txt);
    },
    [handleSend]
  );

  const handleReloadTranscript = useCallback(() => {
    void loadTranscript(false);
  }, [loadTranscript]);

  const handleDropFiles = useCallback(
    (files: FileList) => {
      void ingestFiles(files);
    },
    [ingestFiles]
  );

  const handlePreviewImage = useCallback((images: PreviewImageItem[], index: number) => {
    if (images.length === 0) return;
    setLightbox({ images, index });
  }, []);

  // Stable identities for the memoized message views: these handlers close over `session`,
  // which changes on every status refresh and would otherwise re-render the whole transcript.
  const stableOpenPath = useStableCallback(handleMessageOpenPath);
  const stableQuickReply = useStableCallback(handleQuickReply);
  const stablePreviewImage = useStableCallback(handlePreviewImage);
  const stableRetryFailed = useStableCallback(handleRetryFailed);
  const stableDismissFailed = useStableCallback(handleDismissFailed);
  const stableOpenSessionLink = useStableCallback((...args: Parameters<NonNullable<typeof onOpenSessionLink>>) =>
    onOpenSessionLink?.(...args)
  );
  const stableOpenSidecarLink = useStableCallback((...args: Parameters<NonNullable<typeof onOpenSidecarLink>>) =>
    onOpenSidecarLink?.(...args)
  );

  const runPromoteToTmux = useCallback(async () => {
    if (!session) return;
    setRestartInTmuxBusy(true);
    try {
      const res = await window.superHarness.promoteToTmux(session.id);
      if (res.ok) {
        setDispatchNote(
          session.harnessGroup === 'muse'
            ? `Restarted in tmux (${res.tmuxSession || 'live'}) — Superharness can now type into that terminal`
            : `Moved to tmux (${res.tmuxSession || 'live'})`
        );
        setStreamError(null);
      } else {
        setStreamError(res.error || 'Failed to move session to tmux');
      }
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : 'Failed to move session to tmux');
    } finally {
      setRestartInTmuxBusy(false);
      setConfirmRestartInTmux(false);
    }
  }, [session]);

  if (!session) {
    if (initialLoading) {
      return <SessionPaneSkeleton isSplitPane={isSplitPane} />;
    }
    return (
      <div className="flex-1 flex items-center justify-center text-ink-faint text-body bg-surface-canvas">
        Select a conversation
      </div>
    );
  }

  return (
    <section
      className={`flex-1 min-w-0 h-full flex flex-col bg-surface-canvas ${
        isSplitPane ? 'border-l border-line-hairline' : ''
      }`}
    >
      <SessionHeader
        stats={stats}
        contextCapacity={
          session.harnessGroup === 'pi'
            ? catalog?.models.pi?.find((m) => m.id === session.model)?.contextWindowTokens
            : undefined
        }
        session={session}
        isMaster={isMaster}
        subagents={subagents}
        folders={folders}
        isSplitPane={isSplitPane}
        hasSplitOpen={hasSplitOpen}
        onSelectSession={onSelectSession}
        onOrganize={onOrganize}
        onReloadTranscript={handleReloadTranscript}
        onPromoteToTmux={
          session.harnessGroup === 'claude' && session.dispatchMode !== 'tmux-send'
            ? () => void runPromoteToTmux()
            : session.harnessGroup === 'muse' && session.isTerminalHeld
              ? () => setConfirmRestartInTmux(true)
              : undefined
        }
        onArchiveSession={onArchiveSession}
        onClearMaster={onClearMaster}
        onOpenPath={onOpenPath}
        onToggleSplit={onToggleSplit}
        onCloseSplit={onCloseSplit}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onNavigateBack={onNavigateBack}
        onNavigateForward={onNavigateForward}
      />

      {/* Main Scroll Canvas */}
      <div
        ref={scrollRef}
        tabIndex={-1}
        data-select-scope="transcript"
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-6 py-6 focus:outline-none focus-visible:shadow-none"
      >
        <div className="max-w-[740px] mx-auto space-y-6 pb-12">
          {totalCount > messages.length && (
            <div className="flex justify-center">
              <Button
                size="xs"
                variant="ghost"
                disabled={loadingEarlier}
                onClick={() => {
                  const el = scrollRef.current;
                  if (el) {
                    stickyBottomRef.current = false;
                    pendingPrependScrollRef.current = {
                      prevHeight: el.scrollHeight,
                      prevTop: el.scrollTop,
                    };
                  }
                  setLoadingEarlier(true);
                  setLimit((prev) => prev + 60);
                }}
              >
                {loadingEarlier
                  ? 'Loading earlier…'
                  : totalCount > messages.length
                    ? `Load earlier (${totalCount - messages.length})`
                    : 'Load earlier'}
              </Button>
            </div>
          )}

          {loading && messages.length === 0 ? (
            <TranscriptSkeleton />
          ) : messages.length === 0 ? (
            <div className="py-20 text-center text-body text-ink-muted">
              Start a conversation below. Paste or drop images anytime.
            </div>
          ) : (
            messages.map((msg) => {
              if (msg.role === 'user') {
                return (
                  <UserMessageView
                    key={msg.id}
                    msg={msg}
                    onOpenPath={stableOpenPath}
                    onOpenSessionLink={stableOpenSessionLink}
                    onPreviewImage={stablePreviewImage}
                    onRetryFailed={stableRetryFailed}
                    onDismissFailed={stableDismissFailed}
                  />
                );
              }

              if (msg.role === 'system' && msg.id.startsWith('sh-fork-')) {
                const notice = msg.blocks[0]?.type === 'notice' ? msg.blocks[0] : undefined;
                const sourceId = notice?.detail;
                const sourceTitle = notice?.title.replace(/^Forked from /, '') ?? '';
                return (
                  <div
                    key={msg.id}
                    className="flex items-center gap-3 py-1 text-caption text-ink-muted select-none"
                  >
                    <div className="h-px flex-1 bg-line-hairline" />
                    <GitFork className="w-3.5 h-3.5 shrink-0 text-ink-faint" />
                    <span className="min-w-0 truncate">
                      Forked from{' '}
                      {sourceId ? (
                        <button
                          type="button"
                          onClick={() => stableOpenSessionLink(`session://${encodeURIComponent(sourceId)}`)}
                          className="text-ink-secondary hover:text-ink-primary hover:underline cursor-pointer"
                        >
                          {sourceTitle}
                        </button>
                      ) : (
                        sourceTitle
                      )}
                    </span>
                    <div className="h-px flex-1 bg-line-hairline" />
                  </div>
                );
              }

              if (msg.role === 'system') {
                return (
                  <div key={msg.id} className="flex justify-center">
                    {msg.blocks.map((b, i) => (
                      <CoalescedBlockView
                        key={i}
                        block={b}
                        onOpenPath={stableOpenPath}
                        onOpenSessionLink={stableOpenSessionLink}
                        onOpenSidecarLink={stableOpenSidecarLink}
                        onPreviewImage={stablePreviewImage}
                      />
                    ))}
                  </div>
                );
              }

              return (
                <AssistantMessageView
                  key={msg.id}
                  msg={msg}
                  suppressedQuestionBlockIndex={
                    activeQuestion?.messageId === msg.id ? activeQuestion.blockIndex : undefined
                  }
                  onOpenPath={stableOpenPath}
                  onOpenSessionLink={stableOpenSessionLink}
                  onOpenSidecarLink={stableOpenSidecarLink}
                  onQuickReply={stableQuickReply}
                  onPreviewImage={stablePreviewImage}
                />
              );
            })
          )}

          {/* Live streaming assistant reply (deduped against live-synced persisted turns) */}
          {!isMaster && isStreaming && (
            <div className="space-y-2.5">
              {visibleStreaming.showBlocks.length > 0 && (
                <CollapsedTraceGroup blocks={visibleStreaming.showBlocks.filter(isTraceBlock)} />
              )}
              {visibleStreaming.showText && (
                <CoalescedBlockView
                  block={{ type: 'text', text: visibleStreaming.showText }}
                  onOpenPath={stableOpenPath}
                  onOpenSessionLink={stableOpenSessionLink}
                  onOpenSidecarLink={stableOpenSidecarLink}
                />
              )}
            </div>
          )}

          {/* Working indicator + running background tasks (stacked cleanly) */}
          {!isMaster && (() => {
            const showWorking =
              isStreaming ||
              effectiveStreaming ||
              Boolean(liveActivity?.isWorking) ||
              session?.status === 'running';
            const tasks = liveActivity?.runningTasks ?? [];
            const hasTasks = tasks.length > 0;
            if (!showWorking && !hasTasks) return null;

            const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user' && m.timestamp);
            const turnStartedAt =
              lastUserMsg?.timestamp && Date.now() - lastUserMsg.timestamp < 2 * 60 * 60 * 1000
                ? lastUserMsg.timestamp
                : undefined;

            return (
              <div className="pt-0.5 space-y-1.5">
                {showWorking && (
                  <WorkingIndicator
                    tone={session.harnessGroup}
                    focus={liveActivity?.focus}
                    startedAt={turnStartedAt}
                  />
                )}
                {hasTasks && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setTasksExpanded((v) => !v)}
                      className="inline-flex items-center gap-2 text-caption font-medium select-none cursor-pointer py-0.5 px-1 -mx-1 rounded-md outline-none focus:outline-none focus-visible:shadow-none focus-visible:bg-white/[0.05]"
                    >
                      {/* Same layout as the Working line above, with a terminal glyph in place of the mark */}
                      <span
                        aria-hidden="true"
                        style={{ color: workingToneColor(session.harnessGroup), width: 18, height: 18 }}
                        className="inline-flex items-center justify-center shrink-0 -translate-y-[1px]"
                      >
                        <SquareTerminal className="w-[15px] h-[15px]" strokeWidth={2} />
                      </span>
                      <span className="sh-working-shimmer">
                        {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'} running
                      </span>
                      {tasksExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-ink-faint" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-ink-faint" />
                      )}
                    </button>
                    {tasksExpanded && (
                      <div className="mt-1.5 rounded-xl border border-line-hairline bg-surface-subtle/80 divide-y divide-line-hairline overflow-hidden">
                        {tasks.map((task) => (
                          <div
                            key={task.id}
                            className="px-3 pt-2 pb-1.5 flex items-start justify-between gap-2.5 text-caption"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <Terminal className="w-3 h-3 text-ink-faint shrink-0" />
                                <span className="text-ink-secondary font-medium truncate">
                                  {task.summary}
                                </span>
                                {task.isDaemon && <Badge tone="neutral">daemon</Badge>}
                              </div>
                              {task.command && (
                                <div className="text-micro font-mono leading-snug text-ink-faint truncate">
                                  {task.command}
                                </div>
                              )}
                            </div>
                            {task.logPath && (
                              <button
                                type="button"
                                onClick={() => handleMessageOpenPath(task.logPath!)}
                                className="inline-flex items-center gap-1 text-micro text-ink-muted hover:text-ink-primary px-1.5 py-0.5 rounded hover:bg-white/[0.06] shrink-0 cursor-pointer outline-none focus:outline-none"
                                title="Inspect task log"
                              >
                                <FileText className="w-3 h-3" />
                                <span>Log</span>
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {streamError && (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-4 py-3 text-caption text-rose-300 font-mono whitespace-pre-wrap">
              {streamError}
            </div>
          )}

          {/* Active interactive question pinned as the very last item in the scroll canvas */}
          {!isMaster && showActiveQuestion && activeQuestion && (
            <InteractiveQuestionCard
              key={activeQuestion.key}
              questions={activeQuestion.questions}
              onQuickReply={(reply) => {
                setSubmittedQuestionKeys((prev) => {
                  const next = new Set(prev);
                  next.add(activeQuestion.key);
                  return next;
                });
                stableQuickReply(reply);
              }}
            />
          )}
        </div>
      </div>

      {/* Bottom Composer Dock */}
      <div className="relative z-10 px-6 pb-5 pt-2 shrink-0 bg-surface-canvas">
        <div className="pointer-events-none absolute -top-8 left-0 right-2 h-8 sh-scroll-fade-bottom" />
        {showScrollToBottom && (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
            className="absolute -top-11 left-1/2 -translate-x-1/2 z-20 w-8 h-8 rounded-full bg-surface-raised/95 hover:bg-surface-bubble text-ink-secondary hover:text-ink-primary sh-shadow-card flex items-center justify-center transition-all cursor-pointer focus:outline-none focus-visible:shadow-none"
          >
            <ArrowDown className="w-4 h-4" />
          </button>
        )}
        <div className="max-w-[740px] mx-auto space-y-2">
          {!isMaster && <LiveStepsBar key={session.id} steps={liveActivity?.steps} />}

          <QueuedMessagesTray
            items={combinedQueue}
            canManageNative={session.harnessGroup === 'codex'}
            isAgentBusy={isAgentBusy}
            harnessLabel={session.harnessGroup === 'master' ? undefined : HARNESS_TITLES[session.harnessGroup]}
            onSendNow={handleQueueSendNow}
            onEdit={handleQueueEdit}
            onRemove={handleQueueRemove}
            onPreviewImage={handlePreviewImage}
          />

          <SessionComposer
            session={session}
            isMaster={isMaster}
            catalog={catalog}
            masterConfig={masterConfig}
            harnesses={harnesses}
            enabledHarnesses={enabledHarnesses}
            onChangeMasterEngine={onChangeMasterEngine}
            onChangeModel={(patch) => {
              onOrganize([
                {
                  type: 'set_model',
                  sessionId: session.id,
                  ...(patch.model !== undefined ? { model: patch.model } : {}),
                  ...(patch.reasoningEffort !== undefined
                    ? { reasoningEffort: patch.reasoningEffort }
                    : {}),
                },
              ]);
            }}
            input={input}
            attachments={attachments}
            sending={sending}
            stopping={stopping}
            isStreaming={effectiveStreaming}
            isAgentBusy={isAgentBusy}
            dispatchNote={dispatchNote}
            onDismissDispatchNote={() => setDispatchNote(null)}
            textareaRef={textareaRef}
            onInputChange={setInput}
            onRemoveAttachment={handleRemoveAttachment}
            onPreviewImage={handlePreviewImage}
            onPaste={(e) => void handlePaste(e)}
            onDropFiles={handleDropFiles}
            onPickImages={() => void handlePickImages()}
            onSend={() => void handleSend()}
            onQueue={() => void handleQueue()}
            onAbort={() => void handleAbort()}
          />
        </div>
      </div>

      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}

      {confirmRestartInTmux && (
        <Modal
          onClose={() => {
            if (!restartInTmuxBusy) setConfirmRestartInTmux(false);
          }}
          title="Restart this Muse session in tmux?"
          subtitle={session.title}
          width="sm"
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => setConfirmRestartInTmux(false)}
                disabled={restartInTmuxBusy}
              >
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void runPromoteToTmux()} disabled={restartInTmuxBusy}>
                {restartInTmuxBusy ? 'Restarting…' : 'Close terminal and restart in tmux'}
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-body text-ink-secondary">
            <p>
              This session is open in a Muse terminal that Superharness cannot type into (it has
              no attach endpoint and is not inside tmux), which is why messages sent from here are
              not delivered.
            </p>
            <p>
              Superharness will close that exact Muse terminal process and relaunch the same
              session with <code>muse resume</code> inside a new tmux session. The conversation
              is preserved. Closing the old terminal can take up to half a minute. If the session
              is mid-turn, Superharness will refuse rather than kill active work.
            </p>
            <p>
              Afterwards Superharness can type into that tmux terminal for you, and you can watch
              or take over any time with <code>tmux attach</code>.
            </p>
          </div>
        </Modal>
      )}
    </section>
  );
};

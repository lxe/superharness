import type { SessionTranscriptResult, UnifiedBlock, UnifiedMessage } from '../../shared/types';

export const DEFAULT_TRANSCRIPT_LIMIT = 40;

interface RendererCacheEntry {
  result: SessionTranscriptResult;
  fetchedLimit: number;
  cachedAt: number;
}

/**
 * Renderer-side LRU transcript cache enabling instant stale-while-revalidate
 * chat switching (zero Loading flash on revisit) plus hover/idle prefetching.
 */
export class RendererTranscriptCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, RendererCacheEntry>();
  private readonly inFlight = new Map<string, Promise<SessionTranscriptResult | null>>();

  constructor(maxEntries = 32) {
    this.maxEntries = Math.max(4, maxEntries);
  }

  get(sessionId: string): RendererCacheEntry | null {
    const entry = this.map.get(sessionId);
    if (!entry) return null;
    // Promote to MRU
    this.map.delete(sessionId);
    this.map.set(sessionId, entry);
    return entry;
  }

  set(sessionId: string, result: SessionTranscriptResult, fetchedLimit: number): void {
    const existing = this.map.get(sessionId);
    const effectiveLimit = existing
      ? Math.max(fetchedLimit, result.messages.length)
      : Math.max(fetchedLimit, result.messages.length);
    this.map.delete(sessionId);
    this.map.set(sessionId, {
      result,
      fetchedLimit: effectiveLimit,
      cachedAt: Date.now(),
    });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  has(sessionId: string): boolean {
    return this.map.has(sessionId);
  }

  delete(sessionId: string): void {
    this.map.delete(sessionId);
  }

  clear(): void {
    this.map.clear();
    this.inFlight.clear();
  }

  size(): number {
    return this.map.size;
  }

  /**
   * Deduplicated prefetch helper — warms both the main-process cache and
   * renderer cache without triggering duplicate IPC calls.
   */
  prefetch(
    sessionId: string,
    fetcher: (id: string, limit: number) => Promise<SessionTranscriptResult>,
    limit = DEFAULT_TRANSCRIPT_LIMIT
  ): Promise<SessionTranscriptResult | null> {
    if (!sessionId || sessionId === 'master:root' || sessionId.startsWith('draft:')) {
      return Promise.resolve(null);
    }
    const existing = this.map.get(sessionId);
    if (existing && existing.fetchedLimit >= limit && Date.now() - existing.cachedAt < 15_000) {
      return Promise.resolve(existing.result);
    }
    const inflight = this.inFlight.get(sessionId);
    if (inflight) return inflight;

    const p = fetcher(sessionId, limit)
      .then((res) => {
        this.set(sessionId, res, limit);
        return res;
      })
      .catch(() => null)
      .finally(() => {
        if (this.inFlight.get(sessionId) === p) {
          this.inFlight.delete(sessionId);
        }
      });
    this.inFlight.set(sessionId, p);
    return p;
  }
}

/**
 * Checks whether a freshly fetched transcript result actually differs from
 * the one currently rendered, avoiding redundant React state updates and
 * scroll jumps during silent stale-while-revalidate refreshes.
 */
export function isTranscriptEquivalent(
  a: SessionTranscriptResult | null | undefined,
  b: SessionTranscriptResult
): boolean {
  if (!a) return false;
  if (a.sessionId !== b.sessionId) return false;
  if (a.sourceMtimeMs !== b.sourceMtimeMs) return false;
  if (a.totalCount !== b.totalCount) return false;
  if (a.sessionId.startsWith('pi:') && JSON.stringify(a.stats) !== JSON.stringify(b.stats)) return false;
  if (a.hasMore !== b.hasMore) return false;
  if (a.messages.length !== b.messages.length) return false;
  if (Boolean(a.liveActivity?.isWorking) !== Boolean(b.liveActivity?.isWorking)) return false;
  if (a.liveActivity?.focus !== b.liveActivity?.focus) return false;
  const queueSig = (items: SessionTranscriptResult['liveActivity'] | undefined) =>
    items?.queuedMessages
      ?.map((q) => `${q.id}:${q.text}:${q.attachments?.length ?? 0}`)
      .join('\u001f') ?? '';
  if (queueSig(a.liveActivity) !== queueSig(b.liveActivity)) return false;
  const aTasks = a.liveActivity?.runningTasks?.map((t) => t.id).join(',') ?? '';
  const bTasks = b.liveActivity?.runningTasks?.map((t) => t.id).join(',') ?? '';
  if (aTasks !== bTasks) return false;
  if (a.messages.length > 0) {
    const aLast = a.messages[a.messages.length - 1];
    const bLast = b.messages[b.messages.length - 1];
    if (aLast.id !== bLast.id || aLast.blocks.length !== bLast.blocks.length) return false;
  }
  return true;
}

export interface StreamTurnBaseline {
  lastAssistantId: string | null;
  lastAssistantBlockCount: number;
}

export function captureStreamTurnBaseline(messages: UnifiedMessage[]): StreamTurnBaseline {
  let lastAssistantId: string | null = null;
  let lastAssistantBlockCount = 0;
  for (const m of messages) {
    if (m.role === 'assistant') {
      lastAssistantId = m.id;
      lastAssistantBlockCount = m.blocks.length;
    }
  }
  return { lastAssistantId, lastAssistantBlockCount };
}

/** A Codex item boundary (or a tool step) must end the streaming paragraph. */
export function endingStreamParagraph(text: string): string {
  return !text || text.endsWith('\n\n') ? text : `${text}\n\n`;
}

export function appendStreamDelta(text: string, delta: string, previousItemId: string | null, itemId?: string): string {
  const startsNewItem = Boolean(itemId && previousItemId && itemId !== previousItemId);
  return (startsNewItem ? endingStreamParagraph(text) : text) + delta;
}

/**
 * Prevents live IPC stream previews from doubling up with persisted transcript
 * messages that LiveSyncService has already pushed for the active turn.
 */
export function resolveVisibleStreamingOverlay(
  messages: UnifiedMessage[],
  baseline: StreamTurnBaseline | null,
  streamingBlocks: UnifiedBlock[],
  streamingText: string
): { showBlocks: UnifiedBlock[]; showText: string } {
  // Steering adds a user message without ending the native turn. That splits the persisted
  // assistant into multiple messages, but the live buffer still belongs to the entire turn.
  // Reconcile against every block written since the start, not just the last assistant.
  const baselineIndex = baseline?.lastAssistantId
    ? messages.findIndex((m) => m.id === baseline.lastAssistantId)
    : -1;
  const activeBlocks = baseline
    ? messages.slice(Math.max(0, baselineIndex)).flatMap((m, i) =>
        m.role !== 'assistant' ? [] : baselineIndex >= 0 && i === 0
          ? m.blocks.slice(baseline.lastAssistantBlockCount)
          : m.blocks
      )
    : messages.at(-1)?.role === 'assistant' ? messages.at(-1)!.blocks : [];

  if (!activeBlocks.length) {
    return { showBlocks: streamingBlocks, showText: streamingText.trim() };
  }

  const normalizeWs = (s: string) => s.replace(/\s+/g, ' ').trim();
  const persistedNorm = normalizeWs(
    activeBlocks
      .filter((b): b is Extract<UnifiedBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n\n')
  );

  const trimmedStream = streamingText.trim();
  if (!trimmedStream) {
    return { showBlocks: [], showText: '' };
  }

  let matchedThrough = 0;
  const remainingChunks = trimmedStream
    .split(/\n{2,}/)
    .map((c) => c.trim())
    .filter((chunk) => {
      if (!chunk) return false;
      const norm = normalizeWs(chunk);
      if (!norm) return false;
      // Consume matches in order: identical text in a genuinely new item should not be
      // hidden just because an earlier item contained the same words.
      const match = persistedNorm.indexOf(norm, matchedThrough);
      if (match < 0) return true;
      matchedThrough = match + norm.length;
      return false;
    });

  return {
    showBlocks: [],
    showText: remainingChunks.join('\n\n'),
  };
}

export const rendererTranscriptCache = new RendererTranscriptCache(32);

export function prefetchSessionTranscript(
  sessionId: string,
  limit = DEFAULT_TRANSCRIPT_LIMIT
): void {
  if (typeof window === 'undefined' || !window.superHarness?.getTranscript) return;
  void rendererTranscriptCache.prefetch(
    sessionId,
    (id, lim) => window.superHarness.getTranscript(id, lim),
    limit
  );
}

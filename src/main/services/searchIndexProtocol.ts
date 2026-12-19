import type {
  SessionSearchOptions,
  SessionSearchResult,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';

/**
 * Messages between the main process and the search worker. The index (SQLite reads and
 * writes, transcript parsing, queries) runs entirely in the worker so a slow query or a
 * large cold index can never freeze the desktop window.
 */
export type SearchWorkerRequest =
  | { type: 'noteSessions'; sessions: UnifiedSession[] }
  | { type: 'noteTranscript'; sessionId: string; messages: UnifiedMessage[]; sourceMtimeMs: number }
  | {
      type: 'search';
      id: number;
      query: string;
      opts?: SessionSearchOptions;
      /** A newer search on the same channel supersedes an older one still waiting. */
      channel?: string;
    }
  | { type: 'transcript'; id: number; ok: boolean; messages?: UnifiedMessage[] }
  | { type: 'close' };

export type SearchWorkerResponse =
  | { type: 'search'; id: number; ok: true; result: SessionSearchResult | null }
  | { type: 'search'; id: number; ok: false; error: string }
  | { type: 'loadTranscript'; id: number; sessionId: string; limit: number };

export interface SearchWorkerData {
  dbPath: string;
}

/** Only the fields the index reads, so each discovery refresh clones little. */
export function slimSessionForIndex(s: UnifiedSession): UnifiedSession {
  return {
    id: s.id,
    nativeId: s.nativeId,
    harness: s.harness,
    harnessGroup: s.harnessGroup,
    title: s.title,
    customTitle: s.customTitle,
    summary: s.summary,
    preview: s.preview,
    lastUserText: s.lastUserText,
    projectName: s.projectName,
    nativeSection: s.nativeSection,
    cwd: s.cwd,
    tmuxSessionName: s.tmuxSessionName,
    transcriptPath: s.transcriptPath,
    hostAddress: s.hostAddress,
    isLive: s.isLive,
    isRemote: s.isRemote,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    tags: [],
  } as unknown as UnifiedSession;
}

/** Only user/assistant text, the part the index keeps. */
export function slimMessagesForIndex(messages: ReadonlyArray<UnifiedMessage>): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.harnessMeta?.sourceKind === 'system_meta') continue;
    const blocks = m.blocks.filter((b) => b.type === 'text' && (b as { text?: string }).text);
    if (blocks.length === 0) continue;
    out.push({
      id: m.id,
      role: m.role,
      timestamp: m.timestamp,
      blocks,
      harnessMeta: m.harnessMeta?.sourceKind ? { sourceKind: m.harnessMeta.sourceKind } : undefined,
    });
  }
  return out;
}

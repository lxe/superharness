import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type {
  SessionSearchOptions,
  SessionSearchResult,
  UnifiedMessage,
  UnifiedSession,
} from '../../shared/types';
import { SearchIndexService } from './searchIndex';
import {
  slimMessagesForIndex,
  slimSessionForIndex,
  type SearchWorkerData,
  type SearchWorkerRequest,
  type SearchWorkerResponse,
} from './searchIndexProtocol';

export interface SearchIndexClientOptions {
  dbPath: string;
  loadTranscript?: (sessionId: string, limit: number) => Promise<{ messages: UnifiedMessage[] }>;
  /** Compiled worker script; defaults to dist/main/main/workers/searchWorker.js. */
  workerPath?: string;
  log?: (line: string) => void;
}

const MAX_RESPAWNS = 3;

function emptyResult(query: string): SessionSearchResult {
  return { query, hits: [], indexing: false, indexedCount: 0, totalCount: 0 };
}

/**
 * Main-process handle on the transcript search index. The index itself lives in a
 * worker thread: every SQLite call, JSONL parse and FTS query happens there, so the
 * Electron main thread (and with it the window) never waits on search.
 *
 * Tests run from .ts sources where the compiled worker doesn't exist; then the index
 * runs inline, same behavior, just on the calling thread.
 */
export class SearchIndexClient {
  private worker: Worker | null = null;
  private inline: SearchIndexService | null = null;
  private respawns = 0;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, (r: SessionSearchResult | null) => void>();
  private lastSessions: UnifiedSession[] | null = null;
  /** Sessions whose transcript the worker reads from a local JSONL itself. */
  private jsonlIds = new Set<string>();

  constructor(private readonly opts: SearchIndexClientOptions) {
    const workerPath = opts.workerPath ?? path.join(__dirname, '..', 'workers', 'searchWorker.js');
    if (fs.existsSync(workerPath)) {
      this.spawn(workerPath);
    } else {
      this.inline = new SearchIndexService({
        dbPath: opts.dbPath,
        loadTranscript: opts.loadTranscript,
      });
    }
  }

  get hasSessions(): boolean {
    return (this.lastSessions?.length ?? 0) > 0;
  }

  private spawn(workerPath: string): void {
    const data: SearchWorkerData = { dbPath: this.opts.dbPath };
    const worker = new Worker(workerPath, { workerData: data });
    worker.unref();
    worker.on('message', (msg: SearchWorkerResponse) => this.onMessage(worker, msg));
    const onDead = (why: string) => {
      if (this.worker !== worker) return;
      this.worker = null;
      for (const resolve of this.pending.values()) resolve(null);
      this.pending.clear();
      if (this.closed) return;
      this.opts.log?.(`search worker stopped (${why})`);
      if (this.respawns >= MAX_RESPAWNS) return;
      this.respawns++;
      setTimeout(() => {
        if (this.closed || this.worker) return;
        try {
          this.spawn(workerPath);
          if (this.lastSessions) this.send({ type: 'noteSessions', sessions: this.lastSessions });
        } catch (err) {
          this.opts.log?.(`search worker respawn failed: ${String(err)}`);
        }
      }, 1000 * this.respawns);
    };
    worker.on('error', (err) => onDead(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code) => onDead(`exit ${code}`));
    this.worker = worker;
  }

  private send(msg: SearchWorkerRequest): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  private onMessage(worker: Worker, msg: SearchWorkerResponse): void {
    if (msg.type === 'search') {
      const resolve = this.pending.get(msg.id);
      if (!resolve) return;
      this.pending.delete(msg.id);
      if (!msg.ok) this.opts.log?.(`search failed: ${msg.error}`);
      resolve(msg.ok ? msg.result : null);
      return;
    }
    if (msg.type === 'loadTranscript') {
      const reply = (ok: boolean, messages?: UnifiedMessage[]) => {
        try {
          worker.postMessage({ type: 'transcript', id: msg.id, ok, messages } satisfies SearchWorkerRequest);
        } catch {
          // worker gone
        }
      };
      const load = this.opts.loadTranscript;
      if (!load) {
        reply(false);
        return;
      }
      load(msg.sessionId, msg.limit).then(
        (res) => reply(true, slimMessagesForIndex(res.messages)),
        () => reply(false)
      );
    }
  }

  noteSessions(sessions: ReadonlyArray<UnifiedSession>): void {
    if (this.closed) return;
    if (this.inline) {
      this.inline.noteSessions(sessions);
      this.lastSessions = sessions as UnifiedSession[];
      return;
    }
    const slim: UnifiedSession[] = [];
    const jsonl = new Set<string>();
    for (const s of sessions) {
      if (s.harness === 'master') continue;
      slim.push(slimSessionForIndex(s));
      if (s.transcriptPath?.endsWith('.jsonl')) jsonl.add(s.id);
    }
    this.lastSessions = slim;
    this.jsonlIds = jsonl;
    this.send({ type: 'noteSessions', sessions: slim });
  }

  noteTranscript(sessionId: string, messages: ReadonlyArray<UnifiedMessage>, sourceMtimeMs = 0): void {
    if (this.closed || !sessionId || sessionId.startsWith('master:')) return;
    if (this.inline) {
      this.inline.noteTranscript(sessionId, messages, sourceMtimeMs);
      return;
    }
    // The worker indexes local JSONL transcripts straight from disk; don't clone them over.
    if (this.jsonlIds.has(sessionId)) return;
    this.send({
      type: 'noteTranscript',
      sessionId,
      messages: slimMessagesForIndex(messages),
      sourceMtimeMs,
    });
  }

  /**
   * Resolves with the ranked hits. `channel` lets a newer search replace an older one
   * from the same caller that hasn't started yet; the replaced one resolves with an
   * empty result, which callers already drop as stale.
   */
  search(query: string, opts?: SessionSearchOptions, channel?: string): Promise<SessionSearchResult> {
    if (this.inline) {
      try {
        return Promise.resolve(this.inline.search(query, opts));
      } catch {
        return Promise.resolve(emptyResult(query));
      }
    }
    if (!this.worker || this.closed) return Promise.resolve(emptyResult(query));
    const id = this.nextId++;
    return new Promise<SessionSearchResult>((resolve) => {
      this.pending.set(id, (r) => resolve(r ?? emptyResult(query)));
      if (!this.send({ type: 'search', id, query, opts, channel })) {
        this.pending.delete(id);
        resolve(emptyResult(query));
      }
    });
  }

  close(): void {
    this.closed = true;
    this.inline?.close();
    this.inline = null;
    if (this.worker) {
      this.send({ type: 'close' });
      const w = this.worker;
      this.worker = null;
      setTimeout(() => void w.terminate(), 2000).unref();
    }
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
  }
}

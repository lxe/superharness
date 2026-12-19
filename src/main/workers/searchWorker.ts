import { parentPort, workerData } from 'node:worker_threads';
import { SearchIndexService } from '../services/searchIndex';
import type {
  SearchWorkerData,
  SearchWorkerRequest,
  SearchWorkerResponse,
} from '../services/searchIndexProtocol';
import type { UnifiedMessage } from '../../shared/types';

const port = parentPort;
const data = workerData as SearchWorkerData;

let nextTranscriptId = 1;
const transcriptWaiters = new Map<number, (messages: UnifiedMessage[] | null) => void>();

function post(msg: SearchWorkerResponse): void {
  port?.postMessage(msg);
}

const index = new SearchIndexService({
  dbPath: data.dbPath,
  // Transcripts without a local JSONL (Antigravity .pb, ACP) are loaded by the main
  // process's registry; ask it and wait for the answer.
  loadTranscript: (sessionId, limit) =>
    new Promise((resolve) => {
      const id = nextTranscriptId++;
      const timer = setTimeout(() => {
        transcriptWaiters.delete(id);
        resolve({ messages: [] });
      }, 30_000);
      transcriptWaiters.set(id, (messages) => {
        clearTimeout(timer);
        resolve({ messages: messages ?? [] });
      });
      post({ type: 'loadTranscript', id, sessionId, limit });
    }),
});

// Searches wait in a queue so indexing work between them can't reorder results. A newer
// search on the same channel (the sidebar's keystrokes) replaces an older one still waiting.
const searchQueue: Array<Extract<SearchWorkerRequest, { type: 'search' }>> = [];
let searchScheduled = false;

function runSearches(): void {
  searchScheduled = false;
  while (searchQueue.length > 0) {
    const req = searchQueue.shift()!;
    try {
      post({ type: 'search', id: req.id, ok: true, result: index.search(req.query, req.opts) });
    } catch (err) {
      post({
        type: 'search',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

port?.on('message', (msg: SearchWorkerRequest) => {
  switch (msg.type) {
    case 'noteSessions':
      index.noteSessions(msg.sessions);
      break;
    case 'noteTranscript':
      index.noteTranscript(msg.sessionId, msg.messages, msg.sourceMtimeMs);
      break;
    case 'search': {
      if (msg.channel) {
        for (let i = searchQueue.length - 1; i >= 0; i--) {
          const old = searchQueue[i];
          if (old.channel === msg.channel) {
            searchQueue.splice(i, 1);
            post({ type: 'search', id: old.id, ok: true, result: null });
          }
        }
      }
      searchQueue.push(msg);
      if (!searchScheduled) {
        searchScheduled = true;
        setImmediate(runSearches);
      }
      break;
    }
    case 'transcript': {
      const waiter = transcriptWaiters.get(msg.id);
      if (waiter) {
        transcriptWaiters.delete(msg.id);
        waiter(msg.ok ? (msg.messages ?? []) : null);
      }
      break;
    }
    case 'close':
      index.close();
      port?.close();
      break;
  }
});

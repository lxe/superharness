import { loadClaudeTranscript } from '../adapters/claudeAdapter';
import { buildCatalogSnapshot } from '../services/catalogService';

/**
 * Pure, CPU-heavy or blocking-I/O functions that run on a worker thread instead
 * of the Electron main thread (which is also Chromium's browser UI thread, so
 * any long synchronous task there freezes the window). Each task must depend
 * only on its arguments and the filesystem/subprocesses, and return
 * structured-cloneable data.
 */
export const offloadTasks = {
  // Wrapped so bindings are read at call time: callers import the pool, which
  // imports this module, so an eager reference could see the cycle half-initialized.
  loadClaudeTranscript: (...a: Parameters<typeof loadClaudeTranscript>) => loadClaudeTranscript(...a),
  buildCatalog: (...a: Parameters<typeof buildCatalogSnapshot>) => buildCatalogSnapshot(...a),
};

export type OffloadTaskName = keyof typeof offloadTasks;

import fs from 'node:fs';
import path from 'node:path';
import type { SessionTranscriptResult } from '../../shared/types';
import type { HarnessRegistry } from '../adapters/registry';

interface PaneWatch {
  paneId: string;
  sessionId: string;
  limit: number;
  watchers: fs.FSWatcher[];
  debounceTimer: NodeJS.Timeout | null;
  lastFingerprint: string;
  lastDriverFingerprint: string | null;
  checkingDriverFp: boolean;
  watchedFiles: string[];
  pushInFlight: boolean;
  pushPending: boolean;
  lastPushEndAt: number;
  lastPushDurationMs: number;
}

/**
 * Event-driven real-time FS watcher (Linux inotify via fs.watch) that reacts
 * within ~65ms whenever any registered HarnessDriver's transcripts, rollouts,
 * or SQLite WAL files change — pushing updates live over IPC and SSE.
 *
 * All harness-specific paths live inside each HarnessDriver's
 * `getGlobalWatchDirs()` and `getSessionWatchFiles()` methods.
 */
export class LiveSyncService {
  private globalWatchers: fs.FSWatcher[] = [];
  private globalDebounce: NodeJS.Timeout | null = null;
  private paneWatches = new Map<string, PaneWatch>();
  private paneWatchTokens = new Map<string, number>();
  private safetyTimer: NodeJS.Timeout | null = null;
  private globalRescanTimer: NodeJS.Timeout | null = null;
  private globalWatchedSig = '';
  private lastGlobalRefreshAt = 0;
  private lastExternalGlobalAt = 0;

  constructor(
    private readonly registry: HarnessRegistry,
    private readonly onSessionsDirty: () => void,
    private readonly onTranscriptPushed: (result: SessionTranscriptResult) => void
  ) {}

  start(): void {
    this.setupGlobalWatchers();
    // Drivers' watch dirs change over time (a harness's data dir appears after install, new Claude
    // project dirs become the most recent); re-check once a minute and rebuild only on a change.
    this.globalRescanTimer = setInterval(() => {
      if (this.globalWatchSignature() !== this.globalWatchedSig) this.rebuildGlobalWatchers();
    }, 60_000);
    this.globalRescanTimer.unref?.();
    // Lightweight stat fallback every 1.2s for active panes (covers mmap/WAL writes
    // and live tmux TUI states such as Claude AskUserQuestion before JSONL flush)
    this.safetyTimer = setInterval(() => {
      for (const pw of this.paneWatches.values()) {
        const fp = this.computeFilesFingerprint(pw.watchedFiles);
        if (fp !== pw.lastFingerprint) {
          pw.lastFingerprint = fp;
          this.schedulePanePush(pw, 20);
          continue;
        }
        const session = this.registry.getSession(pw.sessionId);
        if (session?.isLive && session.tmuxTarget && session.harnessGroup !== 'master' && !pw.checkingDriverFp) {
          const driver = this.registry.getDriver(session.harnessGroup);
          if (driver) {
            pw.checkingDriverFp = true;
            driver
              .getTranscriptFingerprint(session)
              .then((driverFp) => {
                if (this.paneWatches.get(pw.paneId) !== pw) return;
                if (pw.lastDriverFingerprint !== null && driverFp !== pw.lastDriverFingerprint) {
                  pw.lastDriverFingerprint = driverFp;
                  this.schedulePanePush(pw, 20);
                  this.scheduleGlobalRefresh();
                } else {
                  pw.lastDriverFingerprint = driverFp;
                }
              })
              .catch(() => {})
              .finally(() => {
                pw.checkingDriverFp = false;
              });
          }
        }
      }
    }, 1200);
  }

  stop(): void {
    if (this.globalRescanTimer) {
      clearInterval(this.globalRescanTimer);
      this.globalRescanTimer = null;
    }
    if (this.safetyTimer) {
      clearInterval(this.safetyTimer);
      this.safetyTimer = null;
    }
    if (this.globalDebounce) {
      clearTimeout(this.globalDebounce);
      this.globalDebounce = null;
    }
    for (const w of this.globalWatchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.globalWatchers = [];
    for (const paneId of Array.from(this.paneWatches.keys())) {
      this.unwatchPane(paneId);
    }
  }

  private globalWatchSignature(): string {
    return this.registry
      .getDrivers()
      .flatMap((d) => d.getGlobalWatchDirs())
      .filter((t) => fs.existsSync(t.dir))
      .map((t) => t.dir)
      .sort()
      .join('\n');
  }

  private rebuildGlobalWatchers(): void {
    for (const w of this.globalWatchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.globalWatchers = [];
    this.setupGlobalWatchers();
  }

  private setupGlobalWatchers(): void {
    const targets = this.registry.getDrivers().flatMap((d) => d.getGlobalWatchDirs());
    this.globalWatchedSig = targets
      .filter((t) => fs.existsSync(t.dir))
      .map((t) => t.dir)
      .sort()
      .join('\n');

    for (const t of targets) {
      if (!fs.existsSync(t.dir)) continue;
      try {
        const w = fs.watch(t.dir, { persistent: false }, (_event, filename) => {
          if (t.filter && filename && !t.filter(String(filename))) return;
          this.scheduleGlobalRefresh();
        });
        w.on('error', () => {
          // ignore watcher errors on transient directories
        });
        this.globalWatchers.push(w);
      } catch {
        // ignore watch failures
      }
    }
  }

  private scheduleGlobalRefresh(): void {
    if (this.globalDebounce) clearTimeout(this.globalDebounce);
    // Keep fast 250ms leading response after quiet periods, while capping sustained
    // fs.watch storms during active agent writes to at most one full discovery per 2.5s.
    const elapsed = Date.now() - this.lastGlobalRefreshAt;
    const delayMs = elapsed >= 2500 ? 250 : Math.max(250, 2500 - elapsed);
    this.globalDebounce = setTimeout(() => {
      this.globalDebounce = null;
      this.lastGlobalRefreshAt = Date.now();
      this.onSessionsDirty();
    }, delayMs);
  }

  async watchPane(paneId: string, sessionId: string | null, limit = 60): Promise<void> {
    this.unwatchPane(paneId);
    // A later watchPane/unwatchPane for the same pane supersedes this call, even mid-await.
    const token = (this.paneWatchTokens.get(paneId) ?? 0) + 1;
    this.paneWatchTokens.set(paneId, token);
    if (!sessionId || sessionId === 'master:root') return;

    let session = this.registry.getSession(sessionId);
    if (!session) {
      await this.registry.discover({ force: true });
      if (this.paneWatchTokens.get(paneId) !== token) return;
      session = this.registry.getSession(sessionId);
    }
    if (!session || session.harnessGroup === 'master') return;

    const driver = this.registry.getDriver(session.harnessGroup);
    if (!driver) return;

    const watchedFiles: string[] = [];
    const dirsToWatch = new Map<string, Set<string>>();

    for (const filePath of driver.getSessionWatchFiles(session)) {
      if (!filePath) continue;
      watchedFiles.push(filePath);
      let isDir = false;
      try {
        isDir = fs.existsSync(filePath) && fs.statSync(filePath).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) {
        // Watch the directory itself for any added/modified/removed files (e.g. queued messages)
        if (!dirsToWatch.has(filePath)) dirsToWatch.set(filePath, new Set());
        dirsToWatch.get(filePath)!.add('*');
      } else {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        if (!dirsToWatch.has(dir)) dirsToWatch.set(dir, new Set());
        dirsToWatch.get(dir)!.add(base);
      }
    }

    const pw: PaneWatch = {
      paneId,
      sessionId,
      limit,
      watchers: [],
      debounceTimer: null,
      watchedFiles,
      lastFingerprint: this.computeFilesFingerprint(watchedFiles),
      lastDriverFingerprint: null,
      checkingDriverFp: false,
      pushInFlight: false,
      pushPending: false,
      lastPushEndAt: 0,
      lastPushDurationMs: 0,
    };

    // Watch parent directories so atomic renames/appends & WAL writes always fire reliably
    for (const [dir, allowedBases] of dirsToWatch.entries()) {
      if (!fs.existsSync(dir)) continue;
      const watchAll = allowedBases.has('*');
      try {
        const w = fs.watch(dir, { persistent: false }, (_event, filename) => {
          const name = filename ? String(filename) : '';
          if (!watchAll && name && !allowedBases.has(name) && !name.endsWith('-wal')) return;
          pw.lastFingerprint = this.computeFilesFingerprint(pw.watchedFiles);
          this.schedulePanePush(pw, 65);
        });
        w.on('error', () => {
          // ignore
        });
        pw.watchers.push(w);
      } catch {
        // ignore
      }
    }

    // Also attach direct file watchers where possible for instant inotify IN_MODIFY
    for (const fp of watchedFiles) {
      if (!fs.existsSync(fp)) continue;
      try {
        if (fs.statSync(fp).isDirectory()) continue;
        const w = fs.watch(fp, { persistent: false }, () => {
          pw.lastFingerprint = this.computeFilesFingerprint(pw.watchedFiles);
          this.schedulePanePush(pw, 65);
        });
        w.on('error', () => {
          // ignore
        });
        pw.watchers.push(w);
      } catch {
        // ignore
      }
    }

    // Never orphan watchers: drop whatever this pane held before installing the new set.
    this.unwatchPane(paneId, { keepToken: true });
    this.paneWatches.set(paneId, pw);
  }

  /**
   * Native push activity for a session (e.g. Codex daemon notifications).
   * Pane pushes are debounced; the expensive global rediscovery is
   * rate-limited to once per 5s so high-frequency daemon streams can
   * never saturate the main thread (sidebar liveness also has FS watchers).
   */
  notifyExternalActivity(sessionId: string): void {
    const now = Date.now();
    if (now - this.lastExternalGlobalAt >= 5000) {
      this.lastExternalGlobalAt = now;
      this.scheduleGlobalRefresh();
    }
    for (const pw of this.paneWatches.values()) {
      if (pw.sessionId === sessionId) this.schedulePanePush(pw, 150);
    }
  }

  /** Sessions currently open in a pane, optionally filtered by pane id. */
  getWatchedSessionIds(includePane: (paneId: string) => boolean = () => true): Set<string> {
    const ids = new Set<string>();
    for (const pw of this.paneWatches.values()) if (includePane(pw.paneId)) ids.add(pw.sessionId);
    return ids;
  }

  unwatchPane(paneId: string, opts?: { keepToken?: boolean }): void {
    // Cancels a watchPane for this pane that is still awaiting discovery.
    if (!opts?.keepToken && this.paneWatchTokens.has(paneId)) {
      this.paneWatchTokens.set(paneId, (this.paneWatchTokens.get(paneId) ?? 0) + 1);
    }
    const existing = this.paneWatches.get(paneId);
    if (!existing) return;
    if (existing.debounceTimer) clearTimeout(existing.debounceTimer);
    for (const w of existing.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.paneWatches.delete(paneId);
  }

  private schedulePanePush(pw: PaneWatch, delayMs: number): void {
    if (pw.pushInFlight) {
      pw.pushPending = true;
      return;
    }
    if (pw.debounceTimer) clearTimeout(pw.debounceTimer);
    // Keep normal fast transcripts snappy (65-150ms), while adaptively cooling down
    // heavy threads so rapid streaming events never pin the main thread.
    const minIntervalMs = Math.min(1500, Math.max(delayMs, Math.round(pw.lastPushDurationMs * 5)));
    const elapsed = Date.now() - pw.lastPushEndAt;
    const effectiveDelay = Math.max(delayMs, minIntervalMs - elapsed);
    pw.debounceTimer = setTimeout(async () => {
      pw.debounceTimer = null;
      if (this.paneWatches.get(pw.paneId) !== pw) return;
      pw.pushInFlight = true;
      pw.pushPending = false;
      const t0 = Date.now();
      try {
        const res = await this.registry.getTranscript(pw.sessionId, pw.limit);
        this.onTranscriptPushed(res);
      } catch {
        // ignore transient read errors mid-write
      } finally {
        pw.lastPushDurationMs = Date.now() - t0;
        pw.lastPushEndAt = Date.now();
        pw.pushInFlight = false;
        if (pw.pushPending && this.paneWatches.get(pw.paneId) === pw) {
          pw.pushPending = false;
          this.schedulePanePush(pw, 150);
        }
      }
    }, effectiveDelay);
  }

  private computeFilesFingerprint(files: string[]): string {
    return files
      .map((f) => {
        try {
          const st = fs.statSync(f);
          if (st.isDirectory()) {
            const count = fs.readdirSync(f).length;
            return `dir:${count}:${Math.floor(st.mtimeMs)}`;
          }
          return `${st.size}:${Math.floor(st.mtimeMs)}`;
        } catch {
          return '0:0';
        }
      })
      .join('|');
  }
}

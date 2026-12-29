import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionTranscriptResult, UnifiedBlock, UnifiedMessage } from '../../shared/types';

const SNAPSHOT_IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.svg',
]);

const EXT_BY_IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
};

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per image
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MB total blob cache
const DEFAULT_MAX_SLOTS = 8_000;
const INDEX_VERSION = 1;

interface SnapshotSlotRecord {
  blobName: string;
  originalPath: string;
  size: number;
  mtimeMs: number;
  capturedAt: number;
  lastUsedAt: number;
}

interface SnapshotIndexDisk {
  version: number;
  slots: Record<string, SnapshotSlotRecord>;
  latestByPath: Record<string, string>;
}

export interface MediaSnapshotCacheOptions {
  baseDir?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxSlots?: number;
  /** Paths under these directories are already immutable and skipped. */
  immutableDirs?: string[];
}

function expandPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
}

/**
 * Persistent, content-addressed snapshot cache for image thumbnails referenced by chat
 * transcripts.
 *
 * Agents frequently write temporary images (e.g. `/tmp/contact_sheet.png`) and later
 * overwrite the same path on subsequent iterations or delete the file. Pinning each
 * `(sessionId, messageId, occurrence, originalPath)` slot to a content-addressed blob under
 * `~/.cache/super-harness/media-snapshots/blobs/` guarantees:
 *   1. Older thumbnails keep showing the exact image from that turn even after the file is
 *      overwritten at the same path.
 *   2. Newer iterations pointing to the same rewritten path get a distinct hash URL so
 *      neither Chromium nor iOS serves a stale cached thumbnail.
 *   3. Thumbnails, lightbox previews, and right-click Copy Image keep working even after
 *      temporary files are deleted.
 */
export class MediaSnapshotCache {
  readonly baseDir: string;
  readonly blobsDir: string;
  private readonly indexPath: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxSlots: number;
  private readonly immutablePrefixes: string[];

  private slots = new Map<string, SnapshotSlotRecord>();
  private latestByPath = new Map<string, string>();
  private statHashCache = new Map<string, { size: number; mtimeMs: number; blobName: string }>();
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private loaded = false;

  constructor(opts: MediaSnapshotCacheOptions = {}) {
    this.baseDir =
      opts.baseDir ?? path.join(os.homedir(), '.cache', 'super-harness', 'media-snapshots');
    this.blobsDir = path.join(this.baseDir, 'blobs');
    this.indexPath = path.join(this.baseDir, 'index.json');
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxSlots = opts.maxSlots ?? DEFAULT_MAX_SLOTS;

    const defaultImmutable = [
      this.blobsDir,
      path.join(os.homedir(), '.config', 'super-harness', 'attachments'),
    ];
    this.immutablePrefixes = (opts.immutableDirs ?? defaultImmutable).map(normalizeForCompare);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.indexPath)) return;
      const raw = fs.readFileSync(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SnapshotIndexDisk>;
      if (parsed.version !== INDEX_VERSION) return;
      if (parsed.slots && typeof parsed.slots === 'object') {
        for (const [k, v] of Object.entries(parsed.slots)) {
          if (v && typeof v.blobName === 'string' && v.blobName) {
            this.slots.set(k, v);
          }
        }
      }
      if (parsed.latestByPath && typeof parsed.latestByPath === 'object') {
        for (const [k, v] of Object.entries(parsed.latestByPath)) {
          if (typeof v === 'string' && v) this.latestByPath.set(k, v);
        }
      }
    } catch {
      // Corrupt or unreadable index — start clean without breaking transcript loading.
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 500);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.pruneIfNeeded();
      fs.mkdirSync(this.baseDir, { recursive: true });
      const payload: SnapshotIndexDisk = {
        version: INDEX_VERSION,
        slots: Object.fromEntries(this.slots.entries()),
        latestByPath: Object.fromEntries(this.latestByPath.entries()),
      };
      const tmp = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.indexPath);
    } catch {
      // ignore persistence errors
    }
  }

  isSnapshotBlobPath(filePath: string): boolean {
    if (!filePath) return false;
    const norm = path.resolve(filePath);
    const blobsPrefix = normalizeForCompare(this.blobsDir);
    return norm.startsWith(blobsPrefix);
  }

  private isAlreadyImmutable(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    return this.immutablePrefixes.some((prefix) => resolved.startsWith(prefix));
  }

  private blobPath(blobName: string): string {
    return path.join(this.blobsDir, blobName);
  }

  /**
   * Returns the most recently cached snapshot blob path for `rawPath`, if any exists on disk.
   * Used as a fallback when a temporary image file has been deleted from its original path.
   */
  getLatestSnapshotPath(rawPath: string): string | null {
    this.ensureLoaded();
    const expanded = expandPath(rawPath);
    if (!expanded) return null;
    const blobName = this.latestByPath.get(expanded);
    if (!blobName) return null;
    const candidate = this.blobPath(blobName);
    if (fs.existsSync(candidate)) return candidate;
    return null;
  }

  /**
   * Persists a base64 `data:image/...` URL (such as Codex's native `thread/queue/list` inline
   * image entries) into the content-addressed blob store so clients receive a lightweight file
   * path instead of repeating hundreds of KB of base64 over SSE.
   */
  saveDataUrlBlob(
    dataUrl: string
  ): { path: string; mimeType: string; name: string; sizeBytes: number } | null {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) return null;
    const mimeType = match[1].toLowerCase();
    const ext = EXT_BY_IMAGE_MIME[mimeType] ?? '.png';
    const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buf.length === 0 || buf.length > this.maxFileBytes) return null;

    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const blobName = `${hash}${ext}`;
    const dest = this.blobPath(blobName);
    try {
      fs.mkdirSync(this.blobsDir, { recursive: true });
      if (!fs.existsSync(dest)) {
        const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, buf);
        try {
          fs.renameSync(tmp, dest);
        } catch {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // ignore cleanup failure
          }
          if (!fs.existsSync(dest)) return null;
        }
      }
      return {
        path: dest,
        mimeType,
        name: `image${ext}`,
        sizeBytes: buf.length,
      };
    } catch {
      return null;
    }
  }

  private captureFileBlob(expandedPath: string, ext: string): { blobName: string; size: number; mtimeMs: number } | null {
    let st: fs.Stats;
    try {
      st = fs.statSync(expandedPath);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size <= 0 || st.size > this.maxFileBytes) {
      return null;
    }

    const statCached = this.statHashCache.get(expandedPath);
    if (
      statCached &&
      statCached.size === st.size &&
      statCached.mtimeMs === st.mtimeMs &&
      fs.existsSync(this.blobPath(statCached.blobName))
    ) {
      return { blobName: statCached.blobName, size: st.size, mtimeMs: st.mtimeMs };
    }

    let buf: Buffer;
    try {
      buf = fs.readFileSync(expandedPath);
    } catch {
      return null;
    }
    if (buf.length === 0 || buf.length > this.maxFileBytes) {
      return null;
    }

    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const blobName = `${hash}${ext}`;
    const dest = this.blobPath(blobName);

    try {
      fs.mkdirSync(this.blobsDir, { recursive: true });
      if (!fs.existsSync(dest)) {
        const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, buf);
        try {
          fs.renameSync(tmp, dest);
        } catch {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // ignore cleanup failure
          }
          if (!fs.existsSync(dest)) return null;
        }
      }
    } catch {
      return null;
    }

    if (this.statHashCache.size > 2_000) this.statHashCache.clear();
    this.statHashCache.set(expandedPath, { size: st.size, mtimeMs: st.mtimeMs, blobName });
    return { blobName, size: st.size, mtimeMs: st.mtimeMs };
  }

  /**
   * Resolves a single image block slot to its pinned snapshot blob path.
   * Returns `null` when the path should be kept untouched (remote URL, non-image, already
   * immutable, oversize, or unreadable with no prior snapshot).
   */
  resolveSlotSnapshot(
    sessionId: string,
    messageId: string,
    occurrence: number,
    rawPath: string
  ): string | null {
    this.ensureLoaded();
    const expanded = expandPath(rawPath);
    if (!expanded) return null;
    if (
      expanded.startsWith('http://') ||
      expanded.startsWith('https://') ||
      expanded.startsWith('data:')
    ) {
      return null;
    }
    const ext = path.extname(expanded).toLowerCase();
    if (!SNAPSHOT_IMAGE_EXTS.has(ext)) return null;
    if (this.isAlreadyImmutable(expanded)) return null;

    const slotKey = `${sessionId}\0${messageId}\0${occurrence}\0${expanded}`;
    const now = Date.now();
    const existing = this.slots.get(slotKey);
    if (existing) {
      const existingBlob = this.blobPath(existing.blobName);
      if (fs.existsSync(existingBlob)) {
        // Refresh LRU timestamp occasionally without excessive index writes
        if (now - existing.lastUsedAt > 60_000) {
          existing.lastUsedAt = now;
          this.scheduleSave();
        }
        return existingBlob;
      }
      // Blob was evicted from disk — drop stale slot record so we can re-capture if file exists
      this.slots.delete(slotKey);
      this.scheduleSave();
    }

    const captured = this.captureFileBlob(expanded, ext);
    if (captured) {
      this.slots.set(slotKey, {
        blobName: captured.blobName,
        originalPath: expanded,
        size: captured.size,
        mtimeMs: captured.mtimeMs,
        capturedAt: now,
        lastUsedAt: now,
      });
      this.latestByPath.set(expanded, captured.blobName);
      this.scheduleSave();
      return this.blobPath(captured.blobName);
    }

    // Source file is already gone on disk: fall back to the most recent cached snapshot for this path.
    const fallback = this.getLatestSnapshotPath(expanded);
    if (fallback) {
      const blobName = path.basename(fallback);
      this.slots.set(slotKey, {
        blobName,
        originalPath: expanded,
        size: 0,
        mtimeMs: 0,
        capturedAt: now,
        lastUsedAt: now,
      });
      this.scheduleSave();
      return fallback;
    }

    return null;
  }

  /**
   * Rewrites local image blocks in `result.messages` to point at their pinned, content-addressed
   * snapshot blobs while preserving each image's original display `name`.
   */
  snapshotTranscript(
    sessionId: string,
    result: SessionTranscriptResult
  ): SessionTranscriptResult {
    if (!result.messages || result.messages.length === 0) return result;
    let changedMessages = false;
    const nextMessages: UnifiedMessage[] = new Array(result.messages.length);

    for (let mIdx = 0; mIdx < result.messages.length; mIdx++) {
      const msg = result.messages[mIdx];
      let changedBlocks = false;
      const occurrencesByPath = new Map<string, number>();
      let nextBlocks: UnifiedBlock[] | null = null;

      for (let bIdx = 0; bIdx < msg.blocks.length; bIdx++) {
        const block = msg.blocks[bIdx];
        if (block.type !== 'image' || !block.path) continue;
        const expanded = expandPath(block.path);
        const occ = occurrencesByPath.get(expanded) ?? 0;
        occurrencesByPath.set(expanded, occ + 1);

        const snapPath = this.resolveSlotSnapshot(sessionId, msg.id, occ, block.path);
        if (snapPath && snapPath !== block.path) {
          if (!nextBlocks) nextBlocks = msg.blocks.slice();
          nextBlocks[bIdx] = {
            ...block,
            path: snapPath,
            name: block.name || path.basename(expanded),
          };
          changedBlocks = true;
        }
      }

      if (changedBlocks && nextBlocks) {
        nextMessages[mIdx] = { ...msg, blocks: nextBlocks };
        changedMessages = true;
      } else {
        nextMessages[mIdx] = msg;
      }
    }

    if (!changedMessages) return result;
    return { ...result, messages: nextMessages };
  }

  private pruneIfNeeded(): void {
    // 1. Cap total slot entries (drop oldest lastUsedAt first)
    if (this.slots.size > this.maxSlots) {
      const entries = Array.from(this.slots.entries()).sort(
        (a, b) => a[1].lastUsedAt - b[1].lastUsedAt
      );
      const dropCount = this.slots.size - this.maxSlots;
      for (let i = 0; i < dropCount; i++) {
        this.slots.delete(entries[i][0]);
      }
    }

    // 2. Enforce total blob disk budget via LRU eviction
    if (!fs.existsSync(this.blobsDir)) return;
    let files: string[];
    try {
      files = fs.readdirSync(this.blobsDir);
    } catch {
      return;
    }

    const blobLastUsed = new Map<string, number>();
    for (const slot of this.slots.values()) {
      const prev = blobLastUsed.get(slot.blobName) ?? 0;
      if (slot.lastUsedAt > prev) blobLastUsed.set(slot.blobName, slot.lastUsedAt);
    }

    const stats: Array<{ name: string; fullPath: string; size: number; lastUsed: number }> = [];
    let totalBytes = 0;
    for (const name of files) {
      if (name.endsWith('.tmp')) continue;
      const fullPath = path.join(this.blobsDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        totalBytes += st.size;
        stats.push({
          name,
          fullPath,
          size: st.size,
          lastUsed: blobLastUsed.get(name) ?? st.mtimeMs,
        });
      } catch {
        // ignore
      }
    }

    if (totalBytes <= this.maxTotalBytes) return;

    stats.sort((a, b) => a.lastUsed - b.lastUsed);
    const evicted = new Set<string>();
    const targetBytes = Math.floor(this.maxTotalBytes * 0.8);
    for (const item of stats) {
      if (totalBytes <= targetBytes) break;
      try {
        fs.unlinkSync(item.fullPath);
        totalBytes -= item.size;
        evicted.add(item.name);
      } catch {
        // ignore
      }
    }

    if (evicted.size > 0) {
      for (const [key, slot] of this.slots.entries()) {
        if (evicted.has(slot.blobName)) this.slots.delete(key);
      }
      for (const [p, blobName] of this.latestByPath.entries()) {
        if (evicted.has(blobName)) this.latestByPath.delete(p);
      }
    }
  }
}

let sharedInstance: MediaSnapshotCache | null = null;

export function getMediaSnapshotCache(): MediaSnapshotCache {
  if (!sharedInstance) {
    sharedInstance = new MediaSnapshotCache();
  }
  return sharedInstance;
}

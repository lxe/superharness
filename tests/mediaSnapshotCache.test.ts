import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MediaSnapshotCache } from '../src/main/services/mediaSnapshotCache';
import type { SessionTranscriptResult } from '../src/shared/types';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MediaSnapshotCache', () => {
  it('preserves historical snapshots when a temporary image is overwritten at the same path and later deleted', () => {
    const workDir = makeTempDir('sh-snap-work-');
    const cacheDir = makeTempDir('sh-snap-cache-');
    const cache = new MediaSnapshotCache({ baseDir: cacheDir });

    const tempImg = path.join(workDir, 'contact_sheet.png');
    const bytesV1 = Buffer.from('PNG_V1_CONTACT_SHEET_CONTENT');
    fs.writeFileSync(tempImg, bytesV1);

    // Iteration 1: agent displays contact_sheet.png (v1)
    const turn1: SessionTranscriptResult = {
      sessionId: 'codex:t1',
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 1000,
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          timestamp: 1000,
          blocks: [{ type: 'image', path: tempImg, name: 'contact_sheet.png' }],
        },
      ],
    };
    const snapped1 = cache.snapshotTranscript('codex:t1', turn1);
    const snapPathV1 = snapped1.messages[0].blocks[0].type === 'image' ? snapped1.messages[0].blocks[0].path : '';
    expect(cache.isSnapshotBlobPath(snapPathV1)).toBe(true);
    expect(fs.readFileSync(snapPathV1)).toEqual(bytesV1);

    // Iteration 2: agent OVERWRITES contact_sheet.png in-place with v2 and shows it again in the SAME turn
    const bytesV2 = Buffer.from('PNG_V2_UPDATED_CONTACT_SHEET_DIFFERENT_BYTES');
    fs.writeFileSync(tempImg, bytesV2);

    const turn1Updated: SessionTranscriptResult = {
      sessionId: 'codex:t1',
      totalCount: 1,
      hasMore: false,
      sourceMtimeMs: 2000,
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          timestamp: 1000,
          blocks: [
            { type: 'command', command: 'python render_v1.py' },
            { type: 'image', path: tempImg, name: 'contact_sheet.png' },
            { type: 'command', command: 'python render_v2.py' },
            { type: 'image', path: tempImg, name: 'contact_sheet.png' },
          ],
        },
      ],
    };
    const snapped2 = cache.snapshotTranscript('codex:t1', turn1Updated);
    const imgBlocks = snapped2.messages[0].blocks.filter((b) => b.type === 'image');
    expect(imgBlocks).toHaveLength(2);

    // First thumbnail STILL points to v1 (not mutated by overwrite, and unaffected by prepended command block)
    expect(imgBlocks[0].path).toBe(snapPathV1);
    expect(fs.readFileSync(imgBlocks[0].path)).toEqual(bytesV1);

    // Second thumbnail points to a distinct content-addressed blob containing v2
    expect(imgBlocks[1].path).not.toBe(snapPathV1);
    expect(cache.isSnapshotBlobPath(imgBlocks[1].path)).toBe(true);
    expect(fs.readFileSync(imgBlocks[1].path)).toEqual(bytesV2);
    expect(imgBlocks[1].name).toBe('contact_sheet.png');

    // Now DELETE the original temp file and reload a fresh cache instance from disk
    fs.unlinkSync(tempImg);
    cache.flushSync();

    const reloaded = new MediaSnapshotCache({ baseDir: cacheDir });
    const snappedAfterDelete = reloaded.snapshotTranscript('codex:t1', turn1Updated);
    const imgAfterDelete = snappedAfterDelete.messages[0].blocks.filter((b) => b.type === 'image');
    expect(imgAfterDelete[0].path).toBe(snapPathV1);
    expect(fs.readFileSync(imgAfterDelete[0].path)).toEqual(bytesV1);
    expect(imgAfterDelete[1].path).toBe(imgBlocks[1].path);
    expect(fs.readFileSync(imgAfterDelete[1].path)).toEqual(bytesV2);

    // Latest-by-path fallback resolves deleted temp path to the newest snapshot (v2)
    expect(reloaded.getLatestSnapshotPath(tempImg)).toBe(imgBlocks[1].path);
  });

  it('deduplicates identical image content across turns and respects LRU disk cap', () => {
    const workDir = makeTempDir('sh-snap-dedup-');
    const cacheDir = makeTempDir('sh-snap-lru-');
    const cache = new MediaSnapshotCache({ baseDir: cacheDir, maxTotalBytes: 120 });

    const imgA = path.join(workDir, 'a.png');
    const imgB = path.join(workDir, 'b.png');
    const imgC = path.join(workDir, 'c.png');
    fs.writeFileSync(imgA, Buffer.alloc(60, 0x11));
    fs.writeFileSync(imgB, Buffer.alloc(60, 0x11)); // identical bytes to imgA -> deduplicated
    fs.writeFileSync(imgC, Buffer.alloc(90, 0x22)); // pushes total to 150 > 120 -> evicts oldest

    const pA = cache.resolveSlotSnapshot('s1', 'm1', 0, imgA);
    const pB = cache.resolveSlotSnapshot('s1', 'm2', 0, imgB);
    expect(pA).toBeTruthy();
    expect(pB).toBe(pA);

    const pC = cache.resolveSlotSnapshot('s1', 'm3', 0, imgC);
    expect(pC).toBeTruthy();
    expect(pC).not.toBe(pA);
    cache.flushSync();

    // After LRU prune, total blob bytes stay within cap
    const remaining = fs.readdirSync(cache.blobsDir).filter((f) => !f.endsWith('.tmp'));
    const totalBytes = remaining.reduce(
      (sum, f) => sum + fs.statSync(path.join(cache.blobsDir, f)).size,
      0
    );
    expect(totalBytes).toBeLessThanOrEqual(120);
  });

  it('skips already-immutable attachment directories, remote URLs, and empty files', () => {
    const workDir = makeTempDir('sh-snap-skip-');
    const immutableDir = makeTempDir('sh-snap-att-');
    const cacheDir = makeTempDir('sh-snap-skip-cache-');
    const cache = new MediaSnapshotCache({ baseDir: cacheDir, immutableDirs: [immutableDir] });

    const attImg = path.join(immutableDir, 'uuid.png');
    const emptyImg = path.join(workDir, 'empty.png');
    fs.writeFileSync(attImg, Buffer.from('ATT_BYTES'));
    fs.writeFileSync(emptyImg, Buffer.alloc(0));

    expect(cache.resolveSlotSnapshot('s1', 'm1', 0, attImg)).toBeNull();
    expect(cache.resolveSlotSnapshot('s1', 'm1', 0, emptyImg)).toBeNull();
    expect(cache.resolveSlotSnapshot('s1', 'm1', 0, 'https://example.com/a.png')).toBeNull();
    expect(cache.resolveSlotSnapshot('s1', 'm1', 0, 'data:image/png;base64,AAAA')).toBeNull();
  });
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const deflateRawAsync = promisify(zlib.deflateRaw);

export const DEFAULT_MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_FILES = 10_000;

const ALREADY_COMPRESSED_EXTS = new Set([
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif',
  '.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.mp3', '.aac', '.m4a', '.ogg',
  '.pdf', '.npz', '.woff', '.woff2', '.ipa', '.dmg', '.deb', '.appimage',
]);

export class FolderZipError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'FolderZipError';
    this.statusCode = statusCode;
  }
}

export interface FolderZipResult {
  zipPath: string;
  fileName: string;
  sizeBytes: number;
  fileCount: number;
  cleanup: () => void;
}

export interface FolderZipOptions {
  maxArchiveBytes?: number;
  maxUncompressedBytes?: number;
  maxFiles?: number;
}

let fallbackCrcTable: Uint32Array | null = null;

function computeCrc32(buf: Buffer): number {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  if (!fallbackCrcTable) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    fallbackCrcTable = table;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = fallbackCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

interface CentralDirEntry {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  externalAttrs: number;
}

function sanitizeZipEntryRoot(dirPath: string): string {
  const raw = path.basename(dirPath.replace(/[\\/]+$/, '')) || 'folder';
  const cleaned = raw.replace(/[\r\n\0/\\]+/g, '_').replace(/^\.+$/, 'folder');
  return cleaned || 'folder';
}

/**
 * Zips a directory into a temporary `.zip` file using Node's built-in `zlib`
 * (zero external binary dependencies). Skips `.git` directories and symlinks,
 * nests everything under `<folderName>/...`, and enforces file-count and byte caps.
 */
export async function zipDirectoryToTempFile(
  dirPath: string,
  opts: FolderZipOptions = {}
): Promise<FolderZipResult> {
  const maxArchiveBytes = opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_ZIP_FILES;

  const rootName = sanitizeZipEntryRoot(dirPath);
  const tmpDir = path.join(os.tmpdir(), 'sh-folder-zips');
  await fs.promises.mkdir(tmpDir, { recursive: true });
  const zipPath = path.join(
    tmpDir,
    `${rootName.replace(/[^a-zA-Z0-9._-]/g, '_')}-${crypto.randomBytes(6).toString('hex')}.zip`
  );

  const fh = await fs.promises.open(zipPath, 'w');
  let closed = false;
  const closeAndDelete = async () => {
    if (!closed) {
      closed = true;
      try {
        await fh.close();
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(zipPath);
    } catch {
      // ignore
    }
  };

  try {
    const centralDir: CentralDirEntry[] = [];
    let offset = 0;
    let totalUncompressed = 0;
    let fileCount = 0;

    const writeChunk = async (buf: Buffer): Promise<void> => {
      if (offset + buf.length > maxArchiveBytes) {
        throw new FolderZipError(
          `Zipped folder exceeds download size limit (${Math.round(maxArchiveBytes / (1024 * 1024))} MB)`,
          413
        );
      }
      await fh.write(buf, 0, buf.length, offset);
      offset += buf.length;
    };

    const addEntry = async (
      zipRelPath: string,
      data: Buffer,
      mtime: Date,
      isDir: boolean,
      unixMode: number
    ): Promise<void> => {
      if (centralDir.length >= 65_535) {
        throw new FolderZipError('Folder contains too many entries to zip', 413);
      }
      const nameBuf = Buffer.from(zipRelPath, 'utf8');
      const { dosTime, dosDate } = toDosDateTime(mtime);
      const crc = isDir || data.length === 0 ? 0 : computeCrc32(data);
      const ext = path.extname(zipRelPath).toLowerCase();
      let method = 0;
      let payload = data;

      if (!isDir && data.length > 0 && !ALREADY_COMPRESSED_EXTS.has(ext)) {
        const deflated = await deflateRawAsync(data, { level: 6 });
        if (deflated.length < data.length) {
          method = 8;
          payload = deflated;
        }
      }

      const localHeaderOffset = offset;
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
      localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
      localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag: UTF-8 filename
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(data.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28); // extra field length

      await writeChunk(localHeader);
      await writeChunk(nameBuf);
      if (payload.length > 0) {
        await writeChunk(payload);
      }

      const dosAttrs = isDir ? 0x10 : 0x00;
      const externalAttrs = (((unixMode & 0xffff) << 16) | dosAttrs) >>> 0;
      centralDir.push({
        nameBuf,
        method,
        dosTime,
        dosDate,
        crc,
        compressedSize: payload.length,
        uncompressedSize: data.length,
        localHeaderOffset,
        externalAttrs,
      });
    };

    const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
      const dirents = await fs.promises.readdir(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      let addedChild = false;
      for (const dirent of dirents) {
        if (dirent.name === '.git') continue;
        const fullPath = path.join(currentDir, dirent.name);
        let st: fs.Stats;
        try {
          st = await fs.promises.lstat(fullPath);
        } catch {
          continue;
        }
        // Skip symlinks, sockets, FIFOs, device nodes
        if (st.isSymbolicLink()) continue;

        const zipRel = `${relPrefix}/${dirent.name}`;
        if (st.isDirectory()) {
          addedChild = true;
          await walk(fullPath, zipRel);
        } else if (st.isFile()) {
          fileCount += 1;
          if (fileCount > maxFiles) {
            throw new FolderZipError(
              `Folder contains too many files to zip (limit: ${maxFiles.toLocaleString()})`,
              413
            );
          }
          totalUncompressed += st.size;
          if (totalUncompressed > maxUncompressedBytes) {
            throw new FolderZipError(
              `Folder exceeds uncompressed size limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB)`,
              413
            );
          }
          let buf: Buffer;
          try {
            buf = await fs.promises.readFile(fullPath);
          } catch {
            continue;
          }
          addedChild = true;
          await addEntry(zipRel, buf, st.mtime, false, st.mode || 0o100644);
        }
      }

      if (!addedChild) {
        const st = await fs.promises.stat(currentDir).catch(() => null);
        await addEntry(`${relPrefix}/`, Buffer.alloc(0), st?.mtime ?? new Date(), true, 0o040755);
      }
    };

    await walk(dirPath, rootName);

    const centralDirOffset = offset;
    for (const entry of centralDir) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0); // central file header signature
      header.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3), spec 2.0
      header.writeUInt16LE(20, 6); // version needed to extract
      header.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.dosTime, 12);
      header.writeUInt16LE(entry.dosDate, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.uncompressedSize, 24);
      header.writeUInt16LE(entry.nameBuf.length, 28);
      header.writeUInt16LE(0, 30); // extra length
      header.writeUInt16LE(0, 32); // comment length
      header.writeUInt16LE(0, 34); // disk number start
      header.writeUInt16LE(0, 36); // internal file attrs
      header.writeUInt32LE(entry.externalAttrs, 38);
      header.writeUInt32LE(entry.localHeaderOffset, 42);

      await writeChunk(header);
      await writeChunk(entry.nameBuf);
    }

    const centralDirSize = offset - centralDirOffset;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // disk where central dir starts
    eocd.writeUInt16LE(centralDir.length, 8);
    eocd.writeUInt16LE(centralDir.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20); // comment length
    await writeChunk(eocd);

    closed = true;
    await fh.close();

    const safeZipName = `${rootName.replace(/["\r\n\\]/g, '_')}.zip`;
    let cleanedUp = false;
    return {
      zipPath,
      fileName: safeZipName,
      sizeBytes: offset,
      fileCount,
      cleanup: () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
          fs.unlinkSync(zipPath);
        } catch {
          // ignore
        }
      },
    };
  } catch (err) {
    await closeAndDelete();
    throw err;
  }
}

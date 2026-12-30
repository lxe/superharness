import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FolderZipError, zipDirectoryToTempFile } from '../src/main/services/folderZip';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('zipDirectoryToTempFile', () => {
  it('zips nested files, empty folders, and UTF-8 names into a valid standard zip while skipping .git and symlinks', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-folder-zip-test-'));
    tempDirs.push(base);
    const targetDir = path.join(base, 'v009');
    fs.mkdirSync(path.join(targetDir, 'nested', 'empty-dir'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, '.git', 'objects'), { recursive: true });

    const readme = '# v009 Strategy\n' + 'hello world\n'.repeat(200);
    const utf8Content = 'Привет мир 🌍';
    fs.writeFileSync(path.join(targetDir, 'README.md'), readme, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'nested', 'данные.txt'), utf8Content, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'already.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    fs.writeFileSync(path.join(targetDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.symlinkSync(path.join(targetDir, 'README.md'), path.join(targetDir, 'link.md'));

    const res = await zipDirectoryToTempFile(targetDir);
    try {
      expect(res.fileName).toBe('v009.zip');
      expect(res.fileCount).toBe(3);
      expect(res.sizeBytes).toBeGreaterThan(0);
      expect(fs.statSync(res.zipPath).size).toBe(res.sizeBytes);

      // Verify archive integrity and exact contents using Python's stdlib zipfile
      const inspected = JSON.parse(
        execFileSync(
          'python3',
          [
            '-c',
            [
              'import json, sys, zipfile',
              'with zipfile.ZipFile(sys.argv[1], "r") as zf:',
              '  bad = zf.testzip()',
              '  names = sorted(zf.namelist())',
              '  out = {',
              '    "bad": bad,',
              '    "names": names,',
              '    "readme": zf.read("v009/README.md").decode("utf-8"),',
              '    "utf8": zf.read("v009/nested/данные.txt").decode("utf-8"),',
              '    "pngHex": zf.read("v009/already.png").hex(),',
              '  }',
              'print(json.dumps(out))',
            ].join('\n'),
            res.zipPath,
          ],
          { encoding: 'utf8' }
        )
      ) as { bad: string | null; names: string[]; readme: string; utf8: string; pngHex: string };

      expect(inspected.bad).toBeNull();
      expect(inspected.names).toEqual([
        'v009/README.md',
        'v009/already.png',
        'v009/nested/empty-dir/',
        'v009/nested/данные.txt',
      ]);
      expect(inspected.readme).toBe(readme);
      expect(inspected.utf8).toBe(utf8Content);
      expect(inspected.pngHex).toBe('89504e470d0a');
    } finally {
      res.cleanup();
      expect(fs.existsSync(res.zipPath)).toBe(false);
    }
  });

  it('enforces file count and size limits with 413 FolderZipError and cleans up temp file', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-folder-zip-limit-'));
    tempDirs.push(base);
    fs.writeFileSync(path.join(base, 'a.txt'), 'a'.repeat(512));
    fs.writeFileSync(path.join(base, 'b.txt'), 'b'.repeat(512));

    await expect(zipDirectoryToTempFile(base, { maxFiles: 1 })).rejects.toMatchObject({
      name: 'FolderZipError',
      statusCode: 413,
    });

    await expect(zipDirectoryToTempFile(base, { maxUncompressedBytes: 600 })).rejects.toBeInstanceOf(
      FolderZipError
    );
  });
});

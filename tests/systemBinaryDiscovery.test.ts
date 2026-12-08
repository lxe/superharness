import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ensureRichPath, whichBinary, withoutNpmRunScriptPath } from '../src/main/utils/system';

it.skipIf(process.platform === 'win32')('rediscovers a harness installed after a failed lookup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-discovery-'));
  const name = `sh-test-${path.basename(dir)}`;
  const binary = path.join(dir, name);
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = `${dir}${path.delimiter}${originalPath || ''}`;
    expect(await whichBinary(name)).toBeNull();
    fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
    expect(await whichBinary(name)).toBe(binary);
    fs.unlinkSync(binary);
    expect(await whichBinary(name)).toBeNull();
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('drops npm run-script bin folders so a stray ~/node_modules CLI cannot shadow the real one', () => {
  const p = [
    '/repo/node_modules/.bin',
    '/home/me/node_modules/.bin',
    '/node_modules/.bin',
    '/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin',
    '/home/me/.local/share/pnpm/bin',
    '/usr/bin',
    '/home/me/.local/share/pnpm/bin',
  ].join(path.delimiter);
  expect(withoutNpmRunScriptPath(p, { npm_lifecycle_event: 'dev' })).toBe(
    ['/home/me/.local/share/pnpm/bin', '/usr/bin'].join(path.delimiter)
  );
  // Started outside `npm run`, PATH is the user's own and stays as it is.
  expect(withoutNpmRunScriptPath(p, {})).toBe(p);
});

it.skipIf(process.platform === 'win32')('ensureRichPath includes ~/.opencode/bin so opencode upgrade resolves', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-rich-path-'));
  const opencodeBin = path.join(fakeHome, '.opencode', 'bin');
  fs.mkdirSync(opencodeBin, { recursive: true });
  const originalPath = process.env.PATH;
  const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  try {
    process.env.PATH = '/usr/bin:/bin';
    ensureRichPath();
    expect((process.env.PATH || '').split(path.delimiter)).toContain(opencodeBin);
  } finally {
    homeSpy.mockRestore();
    process.env.PATH = originalPath;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

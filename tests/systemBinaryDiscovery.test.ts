import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { whichBinary } from '../src/main/utils/system';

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

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Publish only complete files. Both the temporary file and its destination stay private. */
function replace(file: string, text: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writePrivateJson(file: string, value: unknown, backup = true): void {
  const text = JSON.stringify(value, null, 2) + '\n';
  replace(file, text);
  // Mirror the committed snapshot. Keeping the previous generation here would restore
  // revoked phones, rotated keys or deleted secrets when recovering a corrupt primary.
  if (backup) replace(file + '.bak', text);
  if (process.platform !== 'win32') {
    const fd = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

export function readPrivateJson<T>(file: string, valid: (value: unknown) => boolean): T | undefined {
  const backup = file + '.bak';
  for (const candidate of [file, backup]) {
    if (process.platform !== 'win32' && fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600);
  }
  for (const candidate of [file, backup]) {
    if (!fs.existsSync(candidate)) continue;
    const text = fs.readFileSync(candidate, 'utf8');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    if (!valid(value)) continue;
    if (candidate === backup) {
      replace(file, text);
      console.warn(`[storage] Recovered ${path.basename(file)} from its backup`);
    } else if (!fs.existsSync(backup)) {
      replace(backup, text);
    }
    return value as T;
  }
  if (fs.existsSync(file) || fs.existsSync(backup)) {
    throw new Error(`No valid copy of ${path.basename(file)}`);
  }
  return undefined;
}

export const isJsonObject = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

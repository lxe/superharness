import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readPrivateJson, writePrivateJson, isJsonObject } from '../src/main/store/privateJson';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-save-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  fs.rmSync(home, { recursive: true, force: true });
});

it('leaves a valid primary and backup and no temporary file on interrupted publication', () => {
  const file = path.join(home, 'data.json');
  writePrivateJson(file, { count: 1 });
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Error('interrupted'); });
  expect(() => writePrivateJson(file, { count: 2 })).toThrow('interrupted');
  expect(fs.readdirSync(home).sort()).toEqual(['data.json', 'data.json.bak']);
  expect(readPrivateJson(file, isJsonObject)).toEqual({ count: 1 });
  fs.unlinkSync(file);
  expect(readPrivateJson(file, isJsonObject)).toEqual({ count: 1 });
});

it('tightens existing state and recovers the latest settings, history and retirement after corruption', async () => {
  const { ConfigStore, createDefaultState } = await import('../src/main/store/configStore');
  const { PairingService } = await import('../src/main/services/pairing');
  const file = path.join(home, '.config/super-harness/state.json');
  const initial = createDefaultState();
  initial.settings.mobileApi!.token = 'old-phone';
  initial.overrides = { 'pi:test': { pinned: true } };
  initial.readMarks = { 'pi:test': 123 };
  initial.folders[0].name = 'Saved folder';
  initial.masterMessages[0].id = 'retained';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(initial));
  fs.chmodSync(file, 0o644);
  const store = new ConfigStore();
  const service = new PairingService(store);
  expect(service.retireLegacyToken()).toBe(true);
  store.updateSettings({ showHidden: true });
  for (const candidate of [file, file + '.bak']) {
    if (process.platform !== 'win32') expect(fs.statSync(candidate).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(candidate, 'utf8')).not.toContain('old-phone');
  }
  fs.writeFileSync(file, '{"settings":');
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const restored = new ConfigStore();
  expect(restored.getState()).toEqual(store.getState());
  expect(new PairingService(restored).authenticate('old-phone')).toBeNull();
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/Recovered state.json/));
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).settings.showHidden).toBe(true);
});

it('does not restore rotated credentials from an older backup', () => {
  const file = path.join(home, 'web.json');
  writePrivateJson(file, { token: 'before' });
  writePrivateJson(file, { token: 'after' });
  fs.writeFileSync(file, 'null');
  expect(readPrivateJson(file, isJsonObject)).toEqual({ token: 'after' });
});

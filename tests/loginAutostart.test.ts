import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureLoginAutostart,
  isLinuxAutostartEnabled,
  linuxAutostartEntryPath,
  linuxSystemdAutostartUnitPath,
  linuxSystemdAutostartWantsLinkPath,
  removeLinuxAutostart,
  writeLinuxAutostart,
} from '../src/main/services/loginAutostart';

describe('Linux login autostart', () => {
  let dir: string;
  let home: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-autostart-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-home-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('turns on and off', () => {
    expect(isLinuxAutostartEnabled(dir)).toBe(false);
    writeLinuxAutostart('/usr/bin/electron /app', dir, home);
    expect(isLinuxAutostartEnabled(dir)).toBe(true);
    expect(fs.readFileSync(linuxAutostartEntryPath(dir), 'utf8')).toContain(
      'Exec=/usr/bin/electron /app'
    );
    removeLinuxAutostart(dir);
    expect(isLinuxAutostartEnabled(dir)).toBe(false);
    // Removing twice is fine.
    removeLinuxAutostart(dir);
  });

  it('reuses the installed launcher command', () => {
    const apps = path.join(home, '.local', 'share', 'applications');
    fs.mkdirSync(apps, { recursive: true });
    fs.writeFileSync(
      path.join(apps, 'super-harness.desktop'),
      '[Desktop Entry]\nExec=/usr/bin/electron --ozone-platform=wayland /repo\nPath=/repo\n'
    );
    writeLinuxAutostart('/fallback', dir, home);
    const text = fs.readFileSync(linuxAutostartEntryPath(dir), 'utf8');
    expect(text).toContain('Exec=/usr/bin/electron --ozone-platform=wayland /repo');
    expect(text).toContain('Path=/repo');
  });

  it('treats an entry switched off inside the file as off', () => {
    writeLinuxAutostart('/x', dir, home);
    const entry = linuxAutostartEntryPath(dir);
    fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8') + 'Hidden=true\n');
    expect(isLinuxAutostartEnabled(dir)).toBe(false);
  });

  it('first-run install never re-adds an entry the user turned off', () => {
    ensureLoginAutostart({ execLine: '/x', configDir: dir, homeDir: home });
    expect(isLinuxAutostartEnabled(dir)).toBe(true);
    expect(fs.existsSync(linuxSystemdAutostartUnitPath(dir))).toBe(true);
    expect(fs.existsSync(linuxSystemdAutostartWantsLinkPath(dir))).toBe(true);
    removeLinuxAutostart(dir);
    expect(fs.existsSync(linuxSystemdAutostartUnitPath(dir))).toBe(false);
    expect(fs.existsSync(linuxSystemdAutostartWantsLinkPath(dir))).toBe(false);
    ensureLoginAutostart({ execLine: '/x', configDir: dir, homeDir: home });
    expect(isLinuxAutostartEnabled(dir)).toBe(false);
  });

  it('syncs the systemd graphical-session unit when upgrading an existing enabled XDG entry', () => {
    const entry = linuxAutostartEntryPath(dir);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '[Desktop Entry]\nType=Application\nExec=/usr/bin/electron /repo\n');
    expect(fs.existsSync(linuxSystemdAutostartWantsLinkPath(dir))).toBe(false);

    ensureLoginAutostart({ execLine: '/usr/bin/electron /repo', configDir: dir, homeDir: home });
    expect(fs.existsSync(linuxSystemdAutostartUnitPath(dir))).toBe(true);
    expect(fs.existsSync(linuxSystemdAutostartWantsLinkPath(dir))).toBe(true);
    const unit = fs.readFileSync(linuxSystemdAutostartUnitPath(dir), 'utf8');
    expect(unit).toContain('WantedBy=graphical-session.target');
    expect(unit).toContain('ExecStart=/usr/bin/electron /repo');
    expect(unit).toContain('KillMode=none');
  });
});

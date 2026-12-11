import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Login autostart on Linux:
 * 1. XDG autostart entry: `~/.config/autostart/super-harness.desktop` (GNOME, KDE, XFCE, etc.)
 * 2. systemd user service wanted by `graphical-session.target`:
 *    `~/.config/systemd/user/super-harness.service` +
 *    `~/.config/systemd/user/graphical-session.target.wants/super-harness.service`
 *    (required for Wayland compositors like Hyprland/Sway/Niri that activate
 *    `graphical-session.target` rather than `xdg-desktop-autostart.target`).
 *
 * The app adds the entry once on first run, so Claude tmux sessions come back after a reboot
 * without opening the app by hand. Settings → Start at login turns both on or off afterwards.
 * A marker file records that the first-run install happened, so an entry the user removed
 * (by hand or with the setting) never comes back on its own.
 *
 * `configDir` defaults to $XDG_CONFIG_HOME or ~/.config; tests pass a temp dir.
 */
function configRoot(configDir?: string): string {
  return configDir || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

export function linuxAutostartEntryPath(configDir?: string): string {
  return path.join(configRoot(configDir), 'autostart', 'super-harness.desktop');
}

export function linuxSystemdAutostartUnitPath(configDir?: string): string {
  return path.join(configRoot(configDir), 'systemd', 'user', 'super-harness.service');
}

export function linuxSystemdAutostartWantsLinkPath(configDir?: string): string {
  return path.join(
    configRoot(configDir),
    'systemd',
    'user',
    'graphical-session.target.wants',
    'super-harness.service'
  );
}

function markerPath(configDir?: string): string {
  return path.join(configRoot(configDir), 'super-harness', 'login-autostart-installed');
}

function writeMarker(configDir?: string): void {
  const marker = markerPath(configDir);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
}

function reloadSystemdUserBestEffort(configDir?: string): void {
  // Never touch the host's live systemd instance when tests pass an isolated configDir.
  if (configDir || process.platform !== 'linux') return;
  try {
    execFile('systemctl', ['--user', 'daemon-reload'], { timeout: 3000 }, () => {});
  } catch {
    // ignore systems without systemd user session
  }
}

function stripDesktopFieldCodes(execLine: string): string {
  return execLine.replace(/\s+%[fFuUdDnNickvm]\b/g, '').trim();
}

function writeSystemdAutostartUnit(
  exec: string,
  workDir: string | undefined,
  configDir?: string
): void {
  const unitPath = linuxSystemdAutostartUnitPath(configDir);
  const linkPath = linuxSystemdAutostartWantsLinkPath(configDir);
  const execStart = stripDesktopFieldCodes(exec);
  const unitLines = [
    '[Unit]',
    'Description=Superharness',
    'After=graphical-session.target',
    'PartOf=graphical-session.target',
    'StartLimitIntervalSec=30',
    'StartLimitBurst=3',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    ...(workDir ? [`WorkingDirectory=${workDir}`] : []),
    'KillMode=none',
    'Restart=on-failure',
    'RestartSec=2',
    'SuccessExitStatus=0 15 SIGTERM',
    '',
    '[Install]',
    'WantedBy=graphical-session.target',
    '',
  ];
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, unitLines.join('\n'));
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.symlinkSync('../super-harness.service', linkPath);
}

function removeSystemdAutostartUnit(configDir?: string): void {
  for (const p of [
    linuxSystemdAutostartWantsLinkPath(configDir),
    linuxSystemdAutostartUnitPath(configDir),
  ]) {
    try {
      fs.unlinkSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/** True when the autostart entry exists and isn't switched off inside the file. */
export function isLinuxAutostartEnabled(configDir?: string): boolean {
  const entry = linuxAutostartEntryPath(configDir);
  let text: string;
  try {
    text = fs.readFileSync(entry, 'utf8');
  } catch {
    return false;
  }
  if (/^Hidden\s*=\s*true\s*$/im.test(text)) return false;
  if (/^X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(text)) return false;
  return true;
}

/** Writes the XDG autostart entry and systemd graphical-session user unit. */
export function writeLinuxAutostart(
  execLine: string,
  configDir?: string,
  homeDir = os.homedir()
): string {
  const entry = linuxAutostartEntryPath(configDir);
  const installed = path.join(homeDir, '.local', 'share', 'applications', 'super-harness.desktop');
  let exec = execLine;
  let workDir: string | undefined;
  if (fs.existsSync(installed)) {
    const text = fs.readFileSync(installed, 'utf8');
    exec = text.match(/^Exec=(.+)$/m)?.[1]?.trim() || exec;
    workDir = text.match(/^Path=(.+)$/m)?.[1]?.trim();
  }
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Superharness',
    'Comment=Start Superharness at login and bring back Claude tmux sessions',
    `Exec=${exec}`,
    ...(workDir ? [`Path=${workDir}`] : []),
    'Icon=super-harness',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ];
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, lines.join('\n'));
  writeSystemdAutostartUnit(exec, workDir, configDir);
  writeMarker(configDir);
  reloadSystemdUserBestEffort(configDir);
  return entry;
}

/** Removes both the XDG autostart entry and systemd user unit, recording that choice. */
export function removeLinuxAutostart(configDir?: string): void {
  try {
    fs.unlinkSync(linuxAutostartEntryPath(configDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  removeSystemdAutostartUnit(configDir);
  writeMarker(configDir);
  reloadSystemdUserBestEffort(configDir);
}

/**
 * First run on Linux: add the autostart entry unless it exists or was removed before.
 * If an enabled XDG autostart entry already exists without the companion systemd
 * `graphical-session.target` unit (e.g. upgrading on Hyprland), sync the systemd unit too.
 */
export function ensureLoginAutostart(opts: {
  execLine: string;
  log?: (m: string) => void;
  configDir?: string;
  homeDir?: string;
}): void {
  if (process.platform !== 'linux' && !opts.configDir) return;
  try {
    const hasEntry = fs.existsSync(linuxAutostartEntryPath(opts.configDir));
    if (hasEntry) {
      if (
        isLinuxAutostartEnabled(opts.configDir) &&
        !fs.existsSync(linuxSystemdAutostartWantsLinkPath(opts.configDir))
      ) {
        writeLinuxAutostart(opts.execLine, opts.configDir, opts.homeDir);
        opts.log?.(`[autostart] synced systemd graphical-session unit`);
      }
      return;
    }
    if (fs.existsSync(markerPath(opts.configDir))) {
      return;
    }
    const entry = writeLinuxAutostart(opts.execLine, opts.configDir, opts.homeDir);
    opts.log?.(`[autostart] added ${entry}`);
  } catch (err) {
    opts.log?.(
      `[autostart] could not add login entry: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

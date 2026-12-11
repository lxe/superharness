import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Login autostart on Linux (XDG): ~/.config/autostart/super-harness.desktop.
 *
 * The app adds the entry once on first run, so Claude tmux sessions come back after a reboot
 * without opening the app by hand. Settings → Start at login turns it on or off afterwards.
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

function markerPath(configDir?: string): string {
  return path.join(configRoot(configDir), 'super-harness', 'login-autostart-installed');
}

function writeMarker(configDir?: string): void {
  const marker = markerPath(configDir);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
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

/** Writes the autostart entry, reusing the installed launcher's command when there is one. */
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
  writeMarker(configDir);
  return entry;
}

/** Removes the autostart entry and records that, so first-run install never re-adds it. */
export function removeLinuxAutostart(configDir?: string): void {
  try {
    fs.unlinkSync(linuxAutostartEntryPath(configDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  writeMarker(configDir);
}

/** First run on Linux: add the autostart entry unless it exists or was removed before. */
export function ensureLoginAutostart(opts: {
  execLine: string;
  log?: (m: string) => void;
  configDir?: string;
}): void {
  if (process.platform !== 'linux' && !opts.configDir) return;
  try {
    if (
      fs.existsSync(linuxAutostartEntryPath(opts.configDir)) ||
      fs.existsSync(markerPath(opts.configDir))
    ) {
      return;
    }
    const entry = writeLinuxAutostart(opts.execLine, opts.configDir);
    opts.log?.(`[autostart] added ${entry}`);
  } catch (err) {
    opts.log?.(
      `[autostart] could not add login entry: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

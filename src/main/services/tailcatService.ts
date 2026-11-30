import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TailcatStatus } from '../../shared/types';
import { whichBinary } from '../utils/system';

const execFileAsync = promisify(execFile);

const TAILCAT_RELEASE_TAG = process.env.SUPER_HARNESS_TAILCAT_TAG || 'v0.8.0';
const TAILCAT_RELEASE_VERSION = TAILCAT_RELEASE_TAG.replace(/^v/, '');
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'super-harness');

export interface TailcatServiceOptions {
  /** Override base config directory (for unit tests). */
  configDir?: string;
  /** Override tailcat binary path (for unit tests). */
  binaryPath?: string;
  /** Called whenever Tailcat status changes (phase, address, error). */
  onChange?: (status: TailcatStatus) => void;
}

/**
 * Manages the Desktop's persistent `tailcat` tunnel forwarding the mobile ControlServer
 * (`127.0.0.1:<port>`) over Tailscale's zero-account WireGuard + DERP data plane.
 *
 * A persistent keypair is created once via `tailcat genkey --fixed-region` and stored
 * under `~/.config/super-harness/tailcat/server.private.json` so the `tc...` address
 * stays stable across Desktop restarts.
 */
export class TailcatService {
  private readonly configDir: string;
  private readonly binDir: string;
  private readonly keyPath: string;
  private readonly binaryOverride?: string;
  private readonly onChange?: (status: TailcatStatus) => void;

  private child: ChildProcess | null = null;
  private targetPort = 0;
  private desiredEnabled = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartAttempts = 0;
  private startingPromise: Promise<TailcatStatus> | null = null;
  private readyWaiters: Array<(status: TailcatStatus) => void> = [];

  private status: TailcatStatus = {
    enabled: false,
    phase: 'stopped',
  };

  constructor(opts: TailcatServiceOptions = {}) {
    this.configDir = opts.configDir || DEFAULT_CONFIG_DIR;
    this.binDir = path.join(this.configDir, 'bin');
    this.keyPath = path.join(this.configDir, 'tailcat', 'server.private.json');
    this.binaryOverride = opts.binaryPath;
    this.onChange = opts.onChange;
  }

  getStatus(): TailcatStatus {
    return { ...this.status };
  }

  getAddress(): string | undefined {
    return this.status.phase === 'running' ? this.status.address : undefined;
  }

  private setStatus(next: TailcatStatus): void {
    const changed =
      this.status.enabled !== next.enabled ||
      this.status.phase !== next.phase ||
      this.status.address !== next.address ||
      this.status.error !== next.error;
    this.status = next;
    if (next.phase === 'running' || next.phase === 'error' || next.phase === 'stopped') {
      const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
      for (const resolve of waiters) resolve({ ...next });
    }
    if (changed) {
      this.onChange?.({ ...next });
    }
  }

  /** Resolves an existing tailcat binary or downloads v0.8.0 into `~/.config/super-harness/bin/`. */
  async resolveOrInstallBinary(): Promise<string> {
    const envBin = this.binaryOverride || process.env.SUPER_HARNESS_TAILCAT_BIN;
    if (envBin && fs.existsSync(envBin)) return envBin;

    const exeName = process.platform === 'win32' ? 'tailcat.exe' : 'tailcat';
    const localBin = path.join(this.binDir, exeName);
    if (fs.existsSync(localBin)) return localBin;

    const onPath = await whichBinary('tailcat');
    if (onPath) return onPath;

    // Auto-download prebuilt tailcat release binary on supported platforms.
    const assetName = this.releaseAssetName();
    if (assetName) {
      await this.downloadReleaseBinary(assetName, localBin);
      if (fs.existsSync(localBin)) return localBin;
    }

    // Fallback: build via `go install` if Go is available on the host (e.g. macOS without release tarball).
    const goBin = await whichBinary('go');
    if (goBin) {
      fs.mkdirSync(this.binDir, { recursive: true });
      await execFileAsync(goBin, ['install', `github.com/tailscale/tailcat/cmd/tailcat@${TAILCAT_RELEASE_TAG}`], {
        env: { ...process.env, GOBIN: this.binDir },
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (fs.existsSync(localBin)) return localBin;
    }

    throw new Error(
      'tailcat binary not found. Install tailcat into ~/.config/super-harness/bin/tailcat or PATH.'
    );
  }

  private releaseAssetName(): string | null {
    const plat = process.platform;
    const arch = process.arch;
    if (plat === 'linux' && arch === 'x64') return `tailcat_${TAILCAT_RELEASE_VERSION}_linux_amd64.tar.gz`;
    if (plat === 'linux' && arch === 'arm64') return `tailcat_${TAILCAT_RELEASE_VERSION}_linux_arm64.tar.gz`;
    if (plat === 'win32' && arch === 'x64') return `tailcat_${TAILCAT_RELEASE_VERSION}_windows_amd64.zip`;
    if (plat === 'win32' && arch === 'arm64') return `tailcat_${TAILCAT_RELEASE_VERSION}_windows_arm64.zip`;
    return null;
  }

  private async downloadReleaseBinary(assetName: string, destPath: string): Promise<void> {
    const url = `https://github.com/tailscale/tailcat/releases/download/${TAILCAT_RELEASE_TAG}/${assetName}`;
    fs.mkdirSync(this.binDir, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-tailcat-'));
    try {
      const archivePath = path.join(tmpDir, assetName);
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${assetName}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(archivePath, buf);

      if (assetName.endsWith('.tar.gz')) {
        await execFileAsync('tar', ['-xzf', archivePath, '-C', tmpDir], { timeout: 30_000 });
      } else if (assetName.endsWith('.zip')) {
        if (process.platform === 'win32') {
          await execFileAsync(
            'powershell',
            ['-NoProfile', '-Command', `Expand-Archive -Path '${archivePath}' -DestinationPath '${tmpDir}' -Force`],
            { timeout: 30_000 }
          );
        } else {
          await execFileAsync('unzip', ['-o', archivePath, '-d', tmpDir], { timeout: 30_000 });
        }
      }

      const exeName = process.platform === 'win32' ? 'tailcat.exe' : 'tailcat';
      const extracted = this.findFileRecursive(tmpDir, exeName);
      if (!extracted) throw new Error(`Archive ${assetName} did not contain ${exeName}`);
      fs.copyFileSync(extracted, destPath);
      if (process.platform !== 'win32') {
        fs.chmodSync(destPath, 0o755);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  private findFileRecursive(dir: string, filename: string): string | null {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === filename) return full;
      if (entry.isDirectory()) {
        const hit = this.findFileRecursive(full, filename);
        if (hit) return hit;
      }
    }
    return null;
  }

  /** Ensures a persistent server key with fixed nearest DERP region exists on disk. */
  private async ensureKey(bin: string): Promise<void> {
    if (fs.existsSync(this.keyPath) && fs.statSync(this.keyPath).size > 20) return;
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true, mode: 0o700 });
    await execFileAsync(bin, ['genkey', '--key', this.keyPath, '--fixed-region'], {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
    });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.keyPath, 0o600);
      } catch {
        // ignore chmod errors on non-POSIX mounts
      }
    }
  }

  /** Starts, updates, or stops the Tailcat tunnel to match `{ enabled, port }`. */
  async sync(opts: { enabled: boolean; port: number }): Promise<TailcatStatus> {
    this.desiredEnabled = Boolean(opts.enabled && opts.port > 0);
    if (!this.desiredEnabled) {
      this.stop();
      return this.getStatus();
    }

    if (
      this.child &&
      this.targetPort === opts.port &&
      (this.status.phase === 'running' || this.status.phase === 'starting')
    ) {
      return this.getStatus();
    }

    if (this.startingPromise && this.targetPort === opts.port) {
      return this.startingPromise;
    }

    this.killChild();
    this.clearRestartTimer();
    this.targetPort = opts.port;

    const run = this.startInternal(opts.port);
    this.startingPromise = run;
    try {
      return await run;
    } finally {
      if (this.startingPromise === run) this.startingPromise = null;
    }
  }

  /** Waits up to `timeoutMs` for an active startup to finish (used before generating a pairing QR). */
  async waitUntilReady(timeoutMs = 5000): Promise<TailcatStatus> {
    if (!this.desiredEnabled || this.status.phase !== 'starting') {
      return this.getStatus();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== onDone);
        resolve(this.getStatus());
      }, timeoutMs);
      const onDone = (st: TailcatStatus) => {
        clearTimeout(timer);
        resolve(st);
      };
      this.readyWaiters.push(onDone);
    });
  }

  private async startInternal(port: number): Promise<TailcatStatus> {
    this.setStatus({ enabled: true, phase: 'starting', address: this.status.address });
    let bin: string;
    try {
      bin = await this.resolveOrInstallBinary();
      await this.ensureKey(bin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus({ enabled: true, phase: 'error', error: msg });
      return this.getStatus();
    }

    if (!this.desiredEnabled || this.targetPort !== port) {
      return this.getStatus();
    }

    const args = ['--json', '--key', this.keyPath, 'serve', `${port}:127.0.0.1:${port}`];
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    return new Promise<TailcatStatus>((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrTail = '';

      const finish = (st: TailcatStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimeout);
        resolve(st);
      };

      const readyTimeout = setTimeout(() => {
        if (this.child === child && this.status.phase === 'starting') {
          const msg = stderrTail.trim() || 'Timed out waiting for tailcat address';
          this.setStatus({ enabled: true, phase: 'error', error: msg });
          finish(this.getStatus());
        }
      }, 15_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf('\n');
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { listenAddr?: unknown };
            if (typeof parsed.listenAddr === 'string' && parsed.listenAddr.startsWith('tc')) {
              this.restartAttempts = 0;
              const next: TailcatStatus = {
                enabled: true,
                phase: 'running',
                address: parsed.listenAddr.trim(),
              };
              this.setStatus(next);
              finish(next);
            }
          } catch {
            // Non-JSON line on stdout; ignore
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
      });

      child.on('error', (err) => {
        if (this.child !== child) return;
        this.child = null;
        this.setStatus({ enabled: true, phase: 'error', error: err.message });
        finish(this.getStatus());
        this.scheduleRestart(port);
      });

      child.on('exit', (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        if (!this.desiredEnabled) {
          this.setStatus({ enabled: false, phase: 'stopped' });
          finish(this.getStatus());
          return;
        }
        const reason = stderrTail.trim() || `tailcat exited (${signal ?? code ?? 'unknown'})`;
        this.setStatus({ enabled: true, phase: 'error', error: reason });
        finish(this.getStatus());
        this.scheduleRestart(port);
      });
    });
  }

  private scheduleRestart(port: number): void {
    if (!this.desiredEnabled || this.targetPort !== port) return;
    this.clearRestartTimer();
    const delayMs = Math.min(15_000, 2000 * 2 ** Math.min(this.restartAttempts, 3));
    this.restartAttempts += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.desiredEnabled && this.targetPort === port && !this.child) {
        void this.sync({ enabled: true, port });
      }
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private killChild(): void {
    const proc = this.child;
    this.child = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    const killer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 1500);
    killer.unref?.();
  }

  stop(): void {
    this.desiredEnabled = false;
    this.targetPort = 0;
    this.restartAttempts = 0;
    this.clearRestartTimer();
    this.killChild();
    this.setStatus({ enabled: false, phase: 'stopped' });
  }
}

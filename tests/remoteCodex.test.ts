import { describe, expect, it } from 'vitest';
import { CODEX_ALL_USER_SOURCE_KINDS } from '../src/main/services/codexAppServerClient';
import {
  resolveRemoteCodexUpdatedAt,
  resolveTargetRemoteCodexHosts,
  sameMachineName,
  type CodexRemoteEnvironment,
} from '../src/main/services/remoteCodex';

describe('remoteCodex discovery', () => {
  it('includes exec and appServer in CODEX_ALL_USER_SOURCE_KINDS so remote exec threads are listed', () => {
    expect(CODEX_ALL_USER_SOURCE_KINDS).toContain('vscode');
    expect(CODEX_ALL_USER_SOURCE_KINDS).toContain('cli');
    expect(CODEX_ALL_USER_SOURCE_KINDS).toContain('exec');
    expect(CODEX_ALL_USER_SOURCE_KINDS).toContain('appServer');
  });

  it('connects to configured SSH remote hosts even when cloud /environments omits them', () => {
    const configured = [{ host: '192.168.0.3', label: 'lxebook-2021' }];
    const sshHostnames = new Map<string, string | null>([['192.168.0.3', 'lxebook-2021.local']]);
    // Cloud endpoint only reports the local machine (MacBook omitted or offline)
    const envs: CodexRemoteEnvironment[] = [
      {
        envId: 'env_local',
        name: 'archlinux',
        hostName: 'archlinux',
        online: true,
        busy: false,
      },
    ];

    const targets = resolveTargetRemoteCodexHosts(configured, sshHostnames, envs, 'archlinux');
    expect(targets).toHaveLength(1);
    expect(targets[0].host).toBe('192.168.0.3');
    expect(targets[0].label).toBe('lxebook-2021');
  });

  it('skips any configured SSH host that points back to the local machine', () => {
    const configured = [
      { host: '127.0.0.1', label: 'archlinux' },
      { host: '192.168.0.3', label: 'lxebook-2021' },
    ];
    const sshHostnames = new Map<string, string | null>([
      ['127.0.0.1', 'archlinux.local'],
      ['192.168.0.3', 'lxebook-2021.local'],
    ]);

    const targets = resolveTargetRemoteCodexHosts(configured, sshHostnames, [], 'archlinux');
    expect(targets.map((t) => t.host)).toEqual(['192.168.0.3']);
    expect(sameMachineName('lxebook-2021.local', 'lxebook-2021')).toBe(true);
  });
});

describe('remote Codex tunnel reconnect wait', () => {
  it('reconnects 30 s after a drop even though the session list refreshes every 15 s', async () => {
    const { tunnelFailedAtAfter, tunnelRetryWaiting } = await import('../src/main/services/remoteCodex');
    const dropAt = 1_000_000;
    let failedAt = dropAt; // the SSH tunnel exited
    let reconnectedAt: number | null = null;
    for (let now = dropAt + 15_000; now <= dropAt + 120_000; now += 15_000) {
      if (!tunnelRetryWaiting(failedAt, now)) {
        reconnectedAt = now;
        break;
      }
      // ensureTunnel threw its retry-wait error; refreshOnce records the failure.
      const waitErr = await captureRetryWait();
      failedAt = tunnelFailedAtAfter(failedAt, waitErr, now);
    }
    expect(reconnectedAt).toBe(dropAt + 30_000);
  });

  it('a real failure restarts the wait', async () => {
    const { tunnelFailedAtAfter } = await import('../src/main/services/remoteCodex');
    expect(tunnelFailedAtAfter(1_000, new Error('SSH forwarding did not come up'), 5_000)).toBe(5_000);
    expect(tunnelFailedAtAfter(0, new Error('x'), 5_000)).toBe(5_000);
  });
});

describe('remote Codex recency timestamps', () => {
  it('prefers recencyAt over rollout-mtime updatedAt for idle remote threads', () => {
    // Untouched 3-month-old thread whose rollout mtime (updatedAt) was touched to "now"
    const idleTouched = {
      createdAt: 1789754860,
      updatedAt: 1798313766,
      recencyAt: 1790525841,
    };
    expect(resolveRemoteCodexUpdatedAt(idleTouched, false)).toBe(1790525841 * 1000);
  });

  it('uses max(recencyAt, updatedAt) for actively running remote threads', () => {
    const active = {
      createdAt: 1798313866,
      updatedAt: 1798314298,
      recencyAt: 1798313866,
    };
    expect(resolveRemoteCodexUpdatedAt(active, true)).toBe(1798314298 * 1000);
  });

  it('falls back to updatedAt when older remote Codex daemons omit recencyAt', () => {
    expect(resolveRemoteCodexUpdatedAt({ updatedAt: 1795000000 }, false)).toBe(1795000000 * 1000);
    expect(resolveRemoteCodexUpdatedAt({ updatedAt: 1795000000, recencyAt: 0 }, false)).toBe(
      1795000000 * 1000
    );
  });
});

/** The error ensureTunnel throws while waiting, produced the way the app produces it. */
async function captureRetryWait(): Promise<unknown> {
  const { RemoteCodexHosts } = await import('../src/main/services/remoteCodex');
  const hosts = new RemoteCodexHosts(() => [], () => {});
  const h = { label: 'mac', tunnel: null, failedAt: Date.now() } as unknown;
  try {
    await (hosts as unknown as { ensureTunnel(h: unknown): Promise<void> }).ensureTunnel(h);
  } catch (err) {
    return err;
  }
  throw new Error('expected the retry wait');
}

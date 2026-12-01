import { describe, expect, it } from 'vitest';
import { CODEX_ALL_USER_SOURCE_KINDS } from '../src/main/services/codexAppServerClient';
import {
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

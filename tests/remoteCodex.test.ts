import { describe, expect, it } from 'vitest';
import { RemoteCodexHosts, sameMachineName } from '../src/main/services/remoteCodex';
import { canForkSession } from '../src/shared/forking';

describe('Codex threads on other machines', () => {
  it('matches Codex remote-control machine names to SSH hostnames', () => {
    expect(sameMachineName('lxebook-2021.local', 'lxebook-2021')).toBe(true);
    expect(sameMachineName('LXEBOOK-2021.local', 'lxebook-2021.local')).toBe(true);
    expect(sameMachineName('archlinux', 'lxebook-2021')).toBe(false);
    expect(sameMachineName('', 'x')).toBe(false);
  });

  it('a remote thread becomes a codex session tagged with its machine', () => {
    const r = new RemoteCodexHosts(() => [] as never, () => {});
    const s = (r as never as { toSession: (h: unknown, t: unknown) => Record<string, unknown> }).toSession(
      { host: '192.168.0.3', label: 'lxebook-2021' },
      { id: 'T1', name: 'Check Receipt Kitten status', preview: 'Where are we', cwd: '/Users/lxe/x', updatedAt: 100, createdAt: 50, status: { type: 'active' }, model: 'gpt-6.2-sol', forkedFromId: 'T0' }
    );
    expect(s).toMatchObject({
      id: 'codex:T1', nativeId: 'T1', harnessGroup: 'codex', title: 'Check Receipt Kitten status',
      status: 'running', hostAddress: '192.168.0.3', hostLabel: 'lxebook-2021', tags: ['remote-host'],
      updatedAt: 100_000, forkedFrom: { sessionId: 'codex:T0' },
    });
    r.shutdown();
  });

  it('a remote Codex thread can fork (its own Codex forks it); other remote harnesses cannot', () => {
    const base = { tags: ['remote-host'], hostAddress: '192.168.0.3', isSubagent: false, isRemote: false };
    expect(canForkSession({ ...base, harnessGroup: 'codex' } as never)).toBe(true);
    expect(canForkSession({ ...base, harnessGroup: 'claude' } as never)).toBe(false);
  });
});

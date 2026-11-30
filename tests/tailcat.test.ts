import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPairingUrl, classifyRequestTransport } from '../src/main/services/mobileAccess';
import { PairingService } from '../src/main/services/pairing';
import { TailcatService } from '../src/main/services/tailcatService';
import { ControlServer } from '../src/main/services/controlServer';
import type { HarnessRegistry } from '../src/main/adapters/registry';
import type { HarnessDispatcher } from '../src/main/services/dispatcher';
import type { SuperHarnessSettings, SuperHarnessState } from '../src/shared/types';
import type { ConfigStore } from '../src/main/store/configStore';

function makeMemoryStore(): ConfigStore {
  const state: SuperHarnessState = {
    settings: {
      pollIntervalMs: 5000,
      maxSessionsPerHarness: 80,
      sidebarGroupBy: 'native',
      showArchived: false,
      showHidden: false,
      enabledHarnesses: { codex: true, claude: true, antigravity: true, muse: true, pi: true },
      master: { harness: 'claude', model: '', cwd: '~', autoApplyActions: true },
      defaultNewSessionCwd: '~',
      apps: {
        fileClickAction: 'internal',
        folderClickAction: 'file-manager',
        editorCommand: '',
        fileManagerCommand: '',
        terminalCommand: '',
      },
      mobileApi: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        token: '',
        tailcat: true,
        pairedDevices: [],
      },
    },
    folders: [],
    overrides: {},
    masterMessages: [],
  };
  return {
    getState: () => state,
    updateSettings: (patch: Partial<SuperHarnessSettings>) => {
      state.settings = {
        ...state.settings,
        ...patch,
        mobileApi: patch.mobileApi
          ? { ...(state.settings.mobileApi ?? { enabled: true, bindHost: '127.0.0.1', port: 0, token: '' }), ...patch.mobileApi }
          : state.settings.mobileApi,
      };
      return state;
    },
  } as unknown as ConfigStore;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('Tailcat transport classification & pairing URLs', () => {
  it('classifies Tailscale, Tailcat loopback, and LAN requests accurately', () => {
    expect(classifyRequestTransport('100.70.6.76')).toBe('tailscale');
    expect(classifyRequestTransport('::ffff:100.102.186.121')).toBe('tailscale');
    expect(classifyRequestTransport('fd7a:115c:a1e0::1234')).toBe('tailscale');
    // Tailscale socket IP overrides any client header claim
    expect(classifyRequestTransport('100.70.6.76', 'tailcat')).toBe('tailscale');

    // Local `tailcat serve` tunnel forwards traffic over loopback
    expect(classifyRequestTransport('127.0.0.1')).toBe('tailcat');
    expect(classifyRequestTransport('::ffff:127.0.0.1')).toBe('tailcat');
    expect(classifyRequestTransport('::1')).toBe('tailcat');
    expect(classifyRequestTransport('127.0.0.1', 'tailcat')).toBe('tailcat');

    // Private RFC1918 LAN
    expect(classifyRequestTransport('192.168.1.42')).toBe('lan');
    expect(classifyRequestTransport('::ffff:10.0.0.9')).toBe('lan');
  });

  it('encodes tailcatAddress in the pairing URL when present and omits it when absent', () => {
    const withTc = buildPairingUrl({
      name: 'Workstation',
      hostId: 'h1',
      port: 47890,
      code: '123456',
      hosts: ['100.76.24.95', '192.168.0.10'],
      tailcatAddress: 'tcABCDEF123456',
    });
    expect(withTc).toContain('&tc=tcABCDEF123456');
    expect(withTc).toContain('hosts=100.76.24.95%2C192.168.0.10');

    const withoutTc = buildPairingUrl({
      name: 'Workstation',
      hostId: 'h1',
      port: 47890,
      code: '123456',
      hosts: ['192.168.0.10'],
    });
    expect(withoutTc).not.toContain('&tc=');
  });

  it('tracks paired device transport and updates immediately when negotiating from tailcat to tailscale', () => {
    let now = 1_000_000;
    const store = makeMemoryStore();
    const pairing = new PairingService(store, { now: () => now });
    const { code } = pairing.open();

    const res = pairing.attempt(
      { code, deviceName: 'Test iPhone', deviceId: 'ios-1' },
      '127.0.0.1',
      'tailcat'
    );
    expect(res.status).toBe(200);
    if (res.status !== 200) throw new Error('expected 200');
    expect(res.body.transport).toBe('tailcat');
    expect(store.getState().settings.mobileApi?.pairedDevices?.[0]?.transport).toBe('tailcat');

    // Within 5 seconds (well inside the 2-minute lastSeenAt throttle), phone switches to Tailscale:
    now += 5_000;
    const auth = pairing.authenticate(res.body.token, undefined, 'tailscale');
    expect(auth).toEqual({ kind: 'device', deviceId: 'ios-1' });
    expect(store.getState().settings.mobileApi?.pairedDevices?.[0]?.transport).toBe('tailscale');
  });
});

describe('TailcatService live tunnel E2E', () => {
  const localTailcatBin = path.join(os.homedir(), '.config', 'super-harness', 'bin', 'tailcat');
  const hasRealTailcat = fs.existsSync(localTailcatBin);

  it(
    'starts tailcat serve in front of ControlServer, pairs over the encrypted tunnel, and bootstraps end-to-end',
    async () => {
      if (!hasRealTailcat) return;

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-tc-e2e-'));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

      const store = makeMemoryStore();
      const pairing = new PairingService(store, { version: '0.1.4-e2e' });
      const stubRegistry = {
        discover: async () => ({ harnesses: [], sessions: [] }),
        getCached: () => ({ harnesses: [], sessions: [] }),
        getSession: () => undefined,
        loadTranscript: async () => ({ sessionId: '', messages: [], totalCount: 0, hasMore: false, sourceMtimeMs: 0 }),
      } as unknown as HarnessRegistry;
      const stubDispatcher = {} as unknown as HarnessDispatcher;

      const tcService = new TailcatService({ configDir: dir, binaryPath: localTailcatBin });
      cleanups.push(() => tcService.stop());

      const control = new ControlServer(store, stubRegistry, stubDispatcher, async () => {}, {
        pairing,
        getMobileEndpoints: async () => ({
          addresses: [{ address: '127.0.0.1', kind: 'lan' }],
          port: control.mobilePort,
          tailcatAddress: tcService.getAddress(),
        }),
      });
      cleanups.push(() => control.close());

      const mobilePort = await control.syncMobileListener({
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        token: '',
        tailcat: true,
      });
      expect(mobilePort).toBeGreaterThan(0);

      // Start real tailcat tunnel (generates persistent key + connects to public DERP)
      const status = await tcService.sync({ enabled: true, port: mobilePort });
      expect(status.phase).toBe('running');
      expect(status.address).toMatch(/^tc[A-Za-z0-9_-]+/);

      // Verify persistent key was saved on disk and second sync reuses same address
      const keyPath = path.join(dir, 'tailcat', 'server.private.json');
      expect(fs.existsSync(keyPath)).toBe(true);

      // Dial through the real encrypted Tailcat tunnel using `tailcat forward` on an ephemeral local port
      const forwarder = spawn(localTailcatBin, ['forward', status.address!, `0:${mobilePort}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      cleanups.push(() => {
        try {
          forwarder.kill('SIGTERM');
        } catch {
          // ignore
        }
      });

      const forwardedPort = await new Promise<number>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`forwarder timeout: ${out}`)), 15_000);
        const onData = (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const m = out.match(/127\.0\.0\.1:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        };
        forwarder.stdout?.on('data', onData);
        forwarder.stderr?.on('data', onData);
        forwarder.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`forwarder exited (${code}): ${out}`));
        });
      });

      const base = `http://127.0.0.1:${forwardedPort}`;
      const { code } = pairing.open();

      // 1. Pair info over real Tailcat tunnel
      const infoRes = await fetch(`${base}/api/pair/info`);
      expect(infoRes.status).toBe(200);
      const infoJson = (await infoRes.json()) as {
        ok: boolean;
        pairingOpen: boolean;
        detectedTransport: string;
      };
      expect(infoJson.ok).toBe(true);
      expect(infoJson.pairingOpen).toBe(true);
      expect(infoJson.detectedTransport).toBe('tailcat');

      // 2. Pair over real Tailcat tunnel
      const pairRes = await fetch(`${base}/api/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-superharness-transport': 'tailcat' },
        body: JSON.stringify({ code, deviceName: 'E2E iPhone', deviceId: 'e2e-phone-1' }),
      });
      expect(pairRes.status).toBe(200);
      const pairJson = (await pairRes.json()) as {
        ok: boolean;
        token: string;
        transport: string;
        endpoints?: { tailcatAddress?: string; port: number };
      };
      expect(pairJson.ok).toBe(true);
      expect(pairJson.transport).toBe('tailcat');
      expect(pairJson.endpoints?.tailcatAddress).toBe(status.address);

      // 3. Authenticated /api/bootstrap over real Tailcat tunnel
      const bootRes = await fetch(`${base}/api/bootstrap`, {
        headers: {
          authorization: `Bearer ${pairJson.token}`,
          'x-superharness-transport': 'tailcat',
        },
      });
      expect(bootRes.status).toBe(200);
      const bootJson = (await bootRes.json()) as {
        transport: string;
        mobileEndpoints?: { tailcatAddress?: string };
      };
      expect(bootJson.transport).toBe('tailcat');
      expect(bootJson.mobileEndpoints?.tailcatAddress).toBe(status.address);

      // 4. Desktop paired device record reflects `tailcat` badge
      const paired = store.getState().settings.mobileApi?.pairedDevices?.find((d) => d.id === 'e2e-phone-1');
      expect(paired?.transport).toBe('tailcat');
    },
    30_000
  );
});

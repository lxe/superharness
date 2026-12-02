import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessDetection, HarnessGroup, SuperHarnessSettings } from '../src/shared/types';
import {
  getAvailableMasterHarnesses,
  getHarnessEnableSwitchState,
  getNeedsLoginHarnesses,
  getStartableHarnessGroups,
  isHarnessAvailableToStart,
  isHarnessNeedsLogin,
  preferredClaudeStartHarness,
  resolveMasterHarness,
} from '../src/shared/harnessAvailability';
import { MasterEngine } from '../src/main/services/masterEngine';
import type { ConfigStore } from '../src/main/store/configStore';
import type { AdapterRegistry } from '../src/main/adapters/registry';

function makeDetection(
  id: HarnessGroup,
  overrides: Partial<HarnessDetection> = {}
): HarnessDetection {
  return {
    id,
    name: id,
    installed: true,
    binaryPath: `/usr/local/bin/${id}`,
    desktopAppRunning: false,
    daemonRunning: false,
    activeSessionCount: 0,
    totalSessionCount: 0,
    auth: { loggedIn: true },
    capabilities: {
      canList: true,
      canReadTranscript: true,
      canSend: true,
      canStartNew: true,
      canResumeInTerminal: true,
      hasUsage: true,
      supportsRemoteControl: false,
    },
    ...overrides,
  };
}

describe('harnessAvailability helpers', () => {
  it('chooses headless Claude on hosts without tmux while preserving the attachable mode elsewhere', () => {
    const claude = makeDetection('claude', {
      capabilities: { canStartNew: true, canResume: true, canTmuxMirror: false, canControlDaemon: true },
    });
    expect(preferredClaudeStartHarness(claude)).toBe('claude-cli');
    expect(preferredClaudeStartHarness({ ...claude, capabilities: { ...claude.capabilities, canTmuxMirror: true } })).toBe('claude-tmux');
    expect(isHarnessAvailableToStart(claude)).toBe(true);
  });

  it('renders missing harnesses off without disabling their automatic discovery preference', () => {
    const missing = makeDetection('antigravity', { installed: false, binaryPath: null });
    expect(getHarnessEnableSwitchState(missing)).toEqual({ enabled: true, checked: false, disabled: true });
    expect(getHarnessEnableSwitchState({ ...missing, installed: true })).toEqual({ enabled: true, checked: true, disabled: false });
  });

  it('keeps explicitly disabled harness switches available to turn back on', () => {
    const disabled = makeDetection('codex', { installed: false, binaryPath: null });
    expect(getHarnessEnableSwitchState(disabled, { codex: false })).toEqual({ enabled: false, checked: false, disabled: false });
    const loggedOut = makeDetection('claude', { auth: { loggedIn: false } });
    expect(getHarnessEnableSwitchState(loggedOut)).toEqual({ enabled: true, checked: true, disabled: false });
  });

  it('allows Pi without a harness-wide authentication status', () => {
    const pi = makeDetection('pi', { auth: undefined });
    expect(isHarnessAvailableToStart(pi)).toBe(true);
    expect(isHarnessNeedsLogin(pi)).toBe(false);
    expect(getStartableHarnessGroups([pi])).toEqual(['pi']);
    expect(getNeedsLoginHarnesses([pi])).toEqual([]);
    expect(isHarnessAvailableToStart(pi, { pi: false })).toBe(false);
  });

  it('excludes uninstalled, disabled, non-startable, and logged-out harnesses from new threads', () => {
    const harnesses: HarnessDetection[] = [
      makeDetection('claude', { installed: true, auth: { loggedIn: false, loginCommand: 'claude' } }),
      makeDetection('codex', { installed: true, auth: { loggedIn: true } }),
      makeDetection('antigravity', { installed: false, binaryPath: null, auth: undefined }),
      makeDetection('muse', { installed: true, auth: { loggedIn: true } }),
      makeDetection('pi', {
        installed: true,
        capabilities: {
          canList: true,
          canReadTranscript: true,
          canSend: false,
          canStartNew: false,
          canResumeInTerminal: false,
          hasUsage: false,
          supportsRemoteControl: false,
        },
      }),
      makeDetection('opencode', { installed: true, auth: { loggedIn: false, loginCommand: 'opencode' } }),
      makeDetection('grok', { installed: true, auth: { loggedIn: true } }),
    ];

    const enabled: Partial<Record<HarnessGroup, boolean>> = {
      muse: false,
      opencode: false,
    };

    expect(getStartableHarnessGroups(harnesses, enabled)).toEqual(['codex', 'grok']);
    expect(isHarnessAvailableToStart(harnesses[0], enabled)).toBe(false); // logged out
    expect(isHarnessAvailableToStart(harnesses[1], enabled)).toBe(true); // ready
    expect(isHarnessAvailableToStart(harnesses[2], enabled)).toBe(false); // not installed
    expect(isHarnessAvailableToStart(harnesses[3], enabled)).toBe(false); // disabled
    expect(isHarnessAvailableToStart(harnesses[4], enabled)).toBe(false); // cannot start new

    // Needs-login only includes enabled + installed + startable harnesses with auth.loggedIn === false
    const needsLogin = getNeedsLoginHarnesses(harnesses, enabled);
    expect(needsLogin.map((h) => h.id)).toEqual(['claude']);
    expect(isHarnessNeedsLogin(harnesses[0], enabled)).toBe(true);
    expect(isHarnessNeedsLogin(harnesses[5], enabled)).toBe(false); // disabled opencode shouldn't prompt
  });

  it('never chooses Claude for master orchestrator when disabled, unavailable, or logged out', () => {
    const allReady = [
      makeDetection('claude'),
      makeDetection('codex'),
      makeDetection('antigravity'),
      makeDetection('muse'),
    ];
    expect(resolveMasterHarness('claude', allReady)).toBe('claude');

    // Claude disabled -> falls back to codex
    expect(resolveMasterHarness('claude', allReady, { claude: false })).toBe('codex');
    expect(getAvailableMasterHarnesses(allReady, { claude: false })).toEqual([
      'codex',
      'antigravity',
      'muse',
    ]);

    // Claude uninstalled + Codex logged out -> falls back to antigravity
    const partial = [
      makeDetection('claude', { installed: false, binaryPath: null, auth: undefined }),
      makeDetection('codex', { auth: { loggedIn: false, loginCommand: 'codex' } }),
      makeDetection('antigravity'),
      makeDetection('pi'),
    ];
    expect(resolveMasterHarness('claude', partial)).toBe('antigravity');
    expect(getAvailableMasterHarnesses(partial)).toEqual(['antigravity']);

    // Only non-master harnesses available -> resolves to null
    const nonMasterOnly = [
      makeDetection('claude', { installed: false, binaryPath: null, auth: undefined }),
      makeDetection('codex', { auth: { loggedIn: false, loginCommand: 'codex' } }),
      makeDetection('pi'),
      makeDetection('grok'),
    ];
    expect(getAvailableMasterHarnesses(nonMasterOnly)).toEqual([]);
    expect(resolveMasterHarness('claude', nonMasterOnly)).toBeNull();
  });
});

describe('MasterEngine availability fallback', () => {
  function makeMasterHarnessFixture(
    harnesses: HarnessDetection[],
    masterSettings: SuperHarnessSettings['master'],
    enabledHarnesses: Partial<Record<HarnessGroup, boolean>> = {},
    initialSegments: Array<{ engine: HarnessGroup; nativeId?: string; startedAt: number; turns?: number }> = []
  ) {
    const messages: Array<{ role: string; error?: string; blocks: unknown[] }> = [];
    const thread = { segments: [...initialSegments], legacyNativeIds: [] as string[] };
    const settings: SuperHarnessSettings = {
      master: { ...masterSettings },
      enabledHarnesses: { ...enabledHarnesses },
      autoRefreshMs: 5000,
      theme: 'dark',
      sidebarGroupBy: 'native',
      apps: {},
      remote: { enabled: false, port: 47890, hostName: 'test' },
    };

    const store = {
      getState: () => ({ settings }),
      updateSettings: (patch: Partial<SuperHarnessSettings>) => {
        if (patch.master) settings.master = { ...settings.master, ...patch.master };
        if (patch.enabledHarnesses) settings.enabledHarnesses = { ...patch.enabledHarnesses };
        return { settings };
      },
      appendMasterMessage: (msg: { role: string; error?: string; blocks: unknown[] }) => {
        messages.push(msg);
      },
      getMasterThread: () => thread,
      updateMasterThread: (fn: (t: typeof thread) => typeof thread) => {
        const next = fn(thread);
        thread.segments = next.segments;
        thread.legacyNativeIds = next.legacyNativeIds;
      },
      getMasterNativeIds: () => new Set<string>(),
      clearMasterMessages: () => {
        thread.segments = [];
      },
      getSessionMeta: () => undefined,
      setSessionMeta: () => {},
      isArchived: () => false,
    } as unknown as ConfigStore;

    const registry = {
      getCached: () => ({ harnesses, sessions: [] }),
      getLastHarnesses: () => harnesses,
      getLastSessions: () => [],
    } as unknown as AdapterRegistry;

    const engine = new MasterEngine(store, registry, () => {}, () => {});
    return { engine, settings, messages, thread };
  }

  it('falls back from disabled Claude to Codex without compacting or spawning Claude', async () => {
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-master-fb-'));
    try {
      const harnesses = [
        makeDetection('claude', { installed: false, binaryPath: null, auth: undefined }),
        makeDetection('codex', { installed: true, auth: { loggedIn: true } }),
      ];
      const { engine, settings, thread } = makeMasterHarnessFixture(
        harnesses,
        { harness: 'claude', model: 'claude-opus-4-6', cwd: tmpCwd },
        { claude: false },
        [{ engine: 'claude', nativeId: 'old-claude-seg', startedAt: 1, turns: 3 }]
      );

      const spawnedEngines: HarnessGroup[] = [];
      vi.spyOn(
        engine as unknown as {
          runSegmentTurn: (seg: { engine: HarnessGroup }) => Promise<void>;
        },
        'runSegmentTurn'
      ).mockImplementation(async (seg) => {
        spawnedEngines.push(seg.engine);
      });

      const res = await engine.handlePrompt('Check active sessions');
      await (engine as unknown as { turnChain: Promise<void> }).turnChain;

      expect(res.ok).toBe(true);
      expect(res.dispatchedVia).toContain('codex');
      expect(settings.master.harness).toBe('codex');
      expect(settings.master.model).toBe('');
      // Crucial: Claude was never spawned even for compaction of the prior segment.
      expect(spawnedEngines).toEqual(['codex']);
      expect(thread.segments[thread.segments.length - 1].engine).toBe('codex');
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  });

  it('refuses cleanly when no orchestrator harness is signed in or available', async () => {
    const harnesses = [
      makeDetection('claude', { installed: true, auth: { loggedIn: false, loginCommand: 'claude' } }),
      makeDetection('codex', { installed: false, binaryPath: null, auth: undefined }),
    ];
    const { engine, messages } = makeMasterHarnessFixture(harnesses, {
      harness: 'claude',
      model: '',
      cwd: os.tmpdir(),
    });

    const res = await engine.handlePrompt('Hello master');
    expect(res.ok).toBe(false);
    expect(res.error?.toLowerCase()).toContain('sign in');
    expect(messages.some((m) => m.role === 'assistant' && m.error?.toLowerCase().includes('claude'))).toBe(true);
  });

  it('rejects /engine switch to a disabled or logged-out harness', async () => {
    const harnesses = [
      makeDetection('claude', { installed: true, auth: { loggedIn: false, loginCommand: 'claude' } }),
      makeDetection('codex', { installed: true, auth: { loggedIn: true } }),
    ];
    const { engine, settings, messages } = makeMasterHarnessFixture(harnesses, {
      harness: 'codex',
      model: '',
      cwd: os.tmpdir(),
    });

    const res = await engine.handlePrompt('/engine claude');
    expect(res.ok).toBe(true);
    expect(settings.master.harness).toBe('codex');
    const reply = messages[messages.length - 1];
    expect(reply.role).toBe('assistant');
    expect(JSON.stringify(reply.blocks)).toContain('not signed in');
  });
});

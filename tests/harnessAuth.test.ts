import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectHarnessAuth } from '../src/main/services/harnessAuth';

function makeTmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sh-auth-test-'));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

describe('detectHarnessAuth', () => {
  it('returns undefined when a harness is not installed or lacks a binary', () => {
    const home = makeTmpHome();
    try {
      expect(
        detectHarnessAuth('claude', { installed: false, binaryPath: null, homeDir: home, env: {} })
      ).toBeUndefined();
      expect(
        detectHarnessAuth('codex', { installed: true, binaryPath: null, homeDir: home, env: {} })
      ).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects Claude login state across credentials, env, expiry, and macOS Keychain', () => {
    const home = makeTmpHome();
    try {
      const base = {
        installed: true,
        binaryPath: '/usr/bin/claude',
        homeDir: home,
        env: {},
        platform: 'linux' as const,
        nowMs: 1_700_000_000_000,
        hasKeychainEntry: () => false,
      };

      // Empty home -> logged out with login command
      const loggedOut = detectHarnessAuth('claude', base);
      expect(loggedOut?.loggedIn).toBe(false);
      expect(loggedOut?.loginCommand).toBe('claude');

      // Env API key -> logged in
      expect(
        detectHarnessAuth('claude', { ...base, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } })?.loggedIn
      ).toBe(true);

      // Expired accessToken with no refreshToken -> still logged out
      writeFile(
        path.join(home, '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: 1_600_000_000_000 } })
      );
      expect(detectHarnessAuth('claude', base)?.loggedIn).toBe(false);

      // Refresh token present -> logged in
      writeFile(
        path.join(home, '.claude', '.credentials.json'),
        JSON.stringify({
          claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref', expiresAt: 1_600_000_000_000 },
        })
      );
      expect(detectHarnessAuth('claude', base)?.loggedIn).toBe(true);

      // macOS requires Keychain when only .claude.json exists (no .credentials.json)
      fs.rmSync(path.join(home, '.claude', '.credentials.json'));
      writeFile(
        path.join(home, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'dev@example.com' } })
      );
      expect(detectHarnessAuth('claude', { ...base, platform: 'linux' })?.loggedIn).toBe(true);
      expect(
        detectHarnessAuth('claude', { ...base, platform: 'darwin', hasKeychainEntry: () => false })
          ?.loggedIn
      ).toBe(false);
      expect(
        detectHarnessAuth('claude', {
          ...base,
          platform: 'darwin',
          hasKeychainEntry: (svc) => svc === 'Claude Code-credentials',
        })?.loggedIn
      ).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects Codex login state via auth.json, custom provider, env, and macOS Keychain', () => {
    const home = makeTmpHome();
    try {
      const base = {
        installed: true,
        binaryPath: '/usr/bin/codex',
        homeDir: home,
        env: {},
        platform: 'linux' as const,
        hasKeychainEntry: () => false,
      };

      expect(detectHarnessAuth('codex', base)?.loggedIn).toBe(false);
      expect(detectHarnessAuth('codex', base)?.loginCommand).toBe('codex');

      // Custom local model_provider -> logged in without OpenAI key
      writeFile(path.join(home, '.codex', 'config.toml'), 'model_provider = "ollama"\n');
      expect(detectHarnessAuth('codex', base)?.loggedIn).toBe(true);

      // OpenAI provider without auth.json -> logged out
      writeFile(path.join(home, '.codex', 'config.toml'), 'model_provider = "openai"\n');
      expect(detectHarnessAuth('codex', base)?.loggedIn).toBe(false);

      // macOS Keychain entry -> logged in
      expect(
        detectHarnessAuth('codex', {
          ...base,
          platform: 'darwin',
          hasKeychainEntry: (svc) => svc === 'Codex Auth',
        })?.loggedIn
      ).toBe(true);

      // OAuth tokens in auth.json -> logged in
      writeFile(
        path.join(home, '.codex', 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'abc', refresh_token: 'def' } })
      );
      expect(detectHarnessAuth('codex', base)?.loggedIn).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects Antigravity, Muse, Grok, Pi, and OpenCode auth states accurately', () => {
    const home = makeTmpHome();
    try {
      const mk = (bin: string) => ({
        installed: true,
        binaryPath: `/usr/bin/${bin}`,
        homeDir: home,
        env: {},
        platform: 'linux' as const,
        hasKeychainEntry: () => false,
      });

      // Harnesses with a login prerequisite are logged out initially; Pi and OpenCode have no universal login gate.
      expect(detectHarnessAuth('antigravity', mk('agy'))?.loggedIn).toBe(false);
      expect(detectHarnessAuth('antigravity', mk('agy'))?.loginCommand).toBe('agy');
      expect(detectHarnessAuth('muse', mk('muse'))?.loggedIn).toBe(false);
      expect(detectHarnessAuth('grok', mk('grok'))?.loggedIn).toBe(false);
      expect(detectHarnessAuth('pi', mk('pi'))).toBeUndefined();
      expect(detectHarnessAuth('opencode', mk('opencode'))).toBeUndefined();

      // Antigravity onboarding pbtxt
      writeFile(
        path.join(home, '.gemini', 'antigravity', 'antigravity_state.pbtxt'),
        'agent_onboarding_completed: true\n'
      );
      expect(detectHarnessAuth('antigravity', mk('agy'))?.loggedIn).toBe(true);

      // Muse providers
      writeFile(
        path.join(home, '.config', 'muse', 'auth.json'),
        JSON.stringify({ providers: { anthropic: { type: 'oauth' } } })
      );
      expect(detectHarnessAuth('muse', mk('muse'))?.loggedIn).toBe(true);

      // Grok auth
      writeFile(
        path.join(home, '.grok', 'auth.json'),
        JSON.stringify({ default: { key: 'xai-test' } })
      );
      expect(detectHarnessAuth('grok', mk('grok'))?.loggedIn).toBe(true);

      // Pi's provider configuration is not a harness-level login gate.
      writeFile(path.join(home, '.pi', 'agent', 'auth.json'), '{}');
      expect(detectHarnessAuth('pi', mk('pi'))).toBeUndefined();
      writeFile(
        path.join(home, '.pi', 'agent', 'models.json'),
        JSON.stringify({ providers: { localVllm: { baseUrl: 'http://localhost:8000' } } })
      );
      expect(detectHarnessAuth('pi', mk('pi'))).toBeUndefined();

      // OpenCode ships built-in free models and v2 SQLite credentials with no harness-wide login gate.
      writeFile(
        path.join(home, '.config', 'opencode', 'opencode.json'),
        JSON.stringify({ provider: { ollama: { models: {} } } })
      );
      expect(detectHarnessAuth('opencode', mk('opencode'))).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

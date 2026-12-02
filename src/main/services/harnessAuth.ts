import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessAuthStatus, HarnessGroup } from '../../shared/types';

export interface HarnessAuthCheckOptions {
  installed: boolean;
  binaryPath: string | null;
  desktopAppRunning?: boolean;
  daemonRunning?: boolean;
  activeSessionCount?: number;
  totalSessionCount?: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Injectable macOS Keychain existence check (metadata only, never reads secret values). */
  hasKeychainEntry?: (service: string) => boolean;
  nowMs?: number;
}

const GENERIC_LLM_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
];

const KEYCHAIN_CACHE_TTL_MS = 30_000;
const keychainCache = new Map<string, { present: boolean; checkedAt: number }>();

function defaultHasMacKeychainEntry(service: string, nowMs: number): boolean {
  const cached = keychainCache.get(service);
  if (cached && nowMs - cached.checkedAt < KEYCHAIN_CACHE_TTL_MS) {
    return cached.present;
  }
  let present = false;
  try {
    // Query metadata only (no `-w`), so macOS never prompts for Keychain unlock/access.
    execFileSync('security', ['find-generic-password', '-s', service], {
      stdio: 'ignore',
      timeout: 1500,
    });
    present = true;
  } catch {
    present = false;
  }
  keychainCache.set(service, { present, checkedAt: nowMs });
  return present;
}

/** Clears cached macOS Keychain metadata probes (e.g. after a user runs login in terminal). */
export function resetHarnessAuthCache(): void {
  keychainCache.clear();
}

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  return keys.some((k) => Boolean(env[k]?.trim()));
}

function hasNonEmptyString(val: unknown): boolean {
  return typeof val === 'string' && val.trim().length > 0;
}

function notLoggedIn(name: string, loginCommand: string): HarnessAuthStatus {
  return {
    loggedIn: false,
    message: `${name} is not signed in. Open your terminal and run \`${loginCommand}\` to sign in.`,
    loginCommand,
  };
}

function checkClaudeAuth(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  hasKeychain: (service: string) => boolean,
  opts: HarnessAuthCheckOptions,
  nowMs: number
): HarnessAuthStatus {
  if (
    hasNonEmptyEnv(env, [
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ])
  ) {
    return { loggedIn: true };
  }

  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const creds = readJsonFile(path.join(claudeConfigDir, '.credentials.json'));
  const oauth =
    creds?.claudeAiOauth && typeof creds.claudeAiOauth === 'object'
      ? (creds.claudeAiOauth as Record<string, unknown>)
      : null;
  if (oauth) {
    const hasRefresh = hasNonEmptyString(oauth.refreshToken);
    const hasAccess = hasNonEmptyString(oauth.accessToken);
    const expiresAt = typeof oauth.expiresAt === 'number' ? oauth.expiresAt : undefined;
    if (hasRefresh || (hasAccess && (!expiresAt || expiresAt > nowMs))) {
      return { loggedIn: true };
    }
  }

  const claudeJson = readJsonFile(path.join(home, '.claude.json'));
  const oauthAccount =
    claudeJson?.oauthAccount && typeof claudeJson.oauthAccount === 'object'
      ? (claudeJson.oauthAccount as Record<string, unknown>)
      : null;
  if (
    oauthAccount &&
    (hasNonEmptyString(oauthAccount.accountUuid) ||
      hasNonEmptyString(oauthAccount.emailAddress) ||
      hasNonEmptyString(oauthAccount.organizationUuid))
  ) {
    // On macOS, Claude stores the actual OAuth secret in Keychain alongside `.claude.json`.
    if (platform !== 'darwin' || hasKeychain('Claude Code-credentials')) {
      return { loggedIn: true };
    }
  }

  if (platform === 'darwin' && hasKeychain('Claude Code-credentials')) {
    return { loggedIn: true };
  }

  if (opts.desktopAppRunning && (opts.activeSessionCount ?? 0) > 0) {
    return { loggedIn: true };
  }

  return notLoggedIn('Claude', 'claude');
}

function checkCodexAuth(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  hasKeychain: (service: string) => boolean
): HarnessAuthStatus {
  if (hasNonEmptyEnv(env, ['OPENAI_API_KEY', 'CODEX_API_KEY'])) {
    return { loggedIn: true };
  }

  const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const auth = readJsonFile(path.join(codexHome, 'auth.json'));
  if (auth) {
    if (hasNonEmptyString(auth.OPENAI_API_KEY)) {
      return { loggedIn: true };
    }
    const tokens =
      auth.tokens && typeof auth.tokens === 'object'
        ? (auth.tokens as Record<string, unknown>)
        : null;
    if (
      tokens &&
      (hasNonEmptyString(tokens.access_token) ||
        hasNonEmptyString(tokens.refresh_token) ||
        hasNonEmptyString(tokens.id_token))
    ) {
      return { loggedIn: true };
    }
  }

  // Local / custom model_provider in ~/.codex/config.toml (e.g. Ollama or LM Studio)
  try {
    const configPath = path.join(codexHome, 'config.toml');
    if (fs.existsSync(configPath)) {
      const cfg = fs.readFileSync(configPath, 'utf8');
      const providerMatch = cfg.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
      if (providerMatch && providerMatch[1].toLowerCase() !== 'openai') {
        return { loggedIn: true };
      }
    }
  } catch {
    // ignore
  }

  if (platform === 'darwin' && hasKeychain('Codex Auth')) {
    return { loggedIn: true };
  }

  return notLoggedIn('Codex', 'codex');
}

function checkAntigravityAuth(
  home: string,
  env: NodeJS.ProcessEnv,
  opts: HarnessAuthCheckOptions
): HarnessAuthStatus {
  if (opts.desktopAppRunning || opts.daemonRunning) {
    return { loggedIn: true };
  }
  if (hasNonEmptyEnv(env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'])) {
    return { loggedIn: true };
  }

  const agyDir = path.join(home, '.gemini', 'antigravity');
  try {
    const statePath = path.join(agyDir, 'antigravity_state.pbtxt');
    if (fs.existsSync(statePath)) {
      const content = fs.readFileSync(statePath, 'utf8');
      if (
        /agent_onboarding_completed\s*:\s*true/i.test(content) ||
        /^\s*uids\s*:\s*"[^"]+"/m.test(content)
      ) {
        return { loggedIn: true };
      }
    }
  } catch {
    // ignore
  }

  try {
    const daemonDir = path.join(agyDir, 'daemon');
    if (fs.existsSync(daemonDir)) {
      const files = fs.readdirSync(daemonDir);
      if (files.some((f) => f.endsWith('.json'))) {
        return { loggedIn: true };
      }
    }
  } catch {
    // ignore
  }

  const oauthCreds = readJsonFile(path.join(home, '.gemini', 'oauth_creds.json'));
  if (
    oauthCreds &&
    (hasNonEmptyString(oauthCreds.access_token) || hasNonEmptyString(oauthCreds.refresh_token))
  ) {
    return { loggedIn: true };
  }

  if ((opts.totalSessionCount ?? 0) > 0) {
    return { loggedIn: true };
  }

  return notLoggedIn('Antigravity', 'agy');
}

function checkMuseAuth(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): HarnessAuthStatus {
  if (hasNonEmptyEnv(env, ['MUSE_API_KEY'])) {
    return { loggedIn: true };
  }

  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const candidates = [
    path.join(xdgConfig, 'muse', 'auth.json'),
    path.join(home, '.muse', 'auth.json'),
    ...(platform === 'darwin'
      ? [path.join(home, 'Library', 'Application Support', 'muse', 'auth.json')]
      : []),
  ];

  for (const p of candidates) {
    const data = readJsonFile(p);
    if (!data) continue;
    const providers =
      data.providers && typeof data.providers === 'object' && !Array.isArray(data.providers)
        ? (data.providers as Record<string, unknown>)
        : null;
    if (providers && Object.keys(providers).length > 0) {
      return { loggedIn: true };
    }
    if (hasNonEmptyString(data.access_token) || hasNonEmptyString(data.api_key)) {
      return { loggedIn: true };
    }
  }

  return notLoggedIn('Muse', 'muse');
}

function checkGrokAuth(home: string, env: NodeJS.ProcessEnv): HarnessAuthStatus {
  if (hasNonEmptyEnv(env, ['XAI_API_KEY'])) {
    return { loggedIn: true };
  }

  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const candidates = [
    path.join(home, '.grok', 'auth.json'),
    path.join(xdgConfig, 'grok', 'auth.json'),
  ];

  for (const p of candidates) {
    const data = readJsonFile(p);
    if (!data) continue;
    for (const val of Object.values(data)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        if (
          hasNonEmptyString(rec.key) ||
          hasNonEmptyString(rec.access_token) ||
          hasNonEmptyString(rec.refresh_token)
        ) {
          return { loggedIn: true };
        }
      } else if (hasNonEmptyString(val)) {
        return { loggedIn: true };
      }
    }
  }

  return notLoggedIn('Grok', 'grok');
}

function checkPiAuth(home: string, env: NodeJS.ProcessEnv): HarnessAuthStatus {
  if (hasNonEmptyEnv(env, GENERIC_LLM_ENV_KEYS)) {
    return { loggedIn: true };
  }

  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(home, '.pi', 'agent');
  const auth = readJsonFile(path.join(agentDir, 'auth.json'));
  if (auth && Object.keys(auth).length > 0) {
    return { loggedIn: true };
  }

  const models = readJsonFile(path.join(agentDir, 'models.json'));
  const providers =
    models?.providers && typeof models.providers === 'object' && !Array.isArray(models.providers)
      ? (models.providers as Record<string, unknown>)
      : null;
  if (providers && Object.keys(providers).length > 0) {
    return { loggedIn: true };
  }

  return notLoggedIn('Pi', 'pi');
}

function checkOpencodeAuth(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): HarnessAuthStatus {
  if (hasNonEmptyEnv(env, GENERIC_LLM_ENV_KEYS)) {
    return { loggedIn: true };
  }

  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');

  const authCandidates = [
    path.join(xdgData, 'opencode', 'auth.json'),
    ...(platform === 'darwin'
      ? [path.join(home, 'Library', 'Application Support', 'opencode', 'auth.json')]
      : []),
  ];
  for (const p of authCandidates) {
    const auth = readJsonFile(p);
    if (auth && Object.keys(auth).length > 0) {
      return { loggedIn: true };
    }
  }

  const configCandidates = [
    path.join(xdgConfig, 'opencode', 'opencode.json'),
    path.join(xdgConfig, 'opencode', 'config.json'),
  ];
  for (const p of configCandidates) {
    const cfg = readJsonFile(p);
    if (!cfg) continue;
    const provider =
      cfg.provider && typeof cfg.provider === 'object' && !Array.isArray(cfg.provider)
        ? (cfg.provider as Record<string, unknown>)
        : null;
    if (provider && Object.keys(provider).length > 0) {
      return { loggedIn: true };
    }
  }

  return notLoggedIn('OpenCode', 'opencode');
}

/**
 * Inspects local credential/config files (and macOS Keychain metadata when applicable)
 * to determine whether an installed harness is signed in. Returns `undefined` when the
 * harness is not installed or has no launchable CLI binary.
 */
export function detectHarnessAuth(
  id: HarnessGroup,
  opts: HarnessAuthCheckOptions
): HarnessAuthStatus | undefined {
  if (!opts.installed || !opts.binaryPath) return undefined;

  const home = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const nowMs = opts.nowMs ?? Date.now();
  const hasKeychain = opts.hasKeychainEntry ?? ((service: string) => defaultHasMacKeychainEntry(service, nowMs));

  switch (id) {
    case 'claude':
      return checkClaudeAuth(home, env, platform, hasKeychain, opts, nowMs);
    case 'codex':
      return checkCodexAuth(home, env, platform, hasKeychain);
    case 'antigravity':
      return checkAntigravityAuth(home, env, opts);
    case 'muse':
      return checkMuseAuth(home, env, platform);
    case 'grok':
      return checkGrokAuth(home, env);
    case 'pi':
      return checkPiAuth(home, env);
    case 'opencode':
      return checkOpencodeAuth(home, env, platform);
    default:
      return { loggedIn: true };
  }
}

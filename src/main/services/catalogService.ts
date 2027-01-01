import { execFile, spawn } from 'node:child_process';
import { OpencodeServerClient } from './opencodeClient';
import { parseOpencodeModels } from '../adapters/opencodeAdapter';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessCatalog,
  HarnessGroup,
  HarnessModelOption,
  HarnessProjectOption,
  UnifiedSession,
} from '../../shared/types';
import { querySqliteReadOnly } from '../utils/sqlite';
import { getBinaryVersionCached, projectNameFromCwd, resolveCodexBinary, whichBinary } from '../utils/system';
import { runPiRpcQuery } from './piRpcClient';
import { readGrokModelsCache, resolveGrokBinary } from '../adapters/grokAdapter';
import { acpModelsFor, loadAcpAgents } from '../adapters/acpAdapter';
import { offloadPool } from '../workers/offloadPool';
import type { CatalogMetricsSnapshot } from './syncMetrics';

const execFileAsync = promisify(execFile);

const HOME = os.homedir();
const CODEX_DIR = path.join(HOME, '.codex');
const CODEX_MODELS_CACHE = path.join(CODEX_DIR, 'models_cache.json');
const CODEX_CONFIG_TOML = path.join(CODEX_DIR, 'config.toml');
const CODEX_VERSION_JSON = path.join(CODEX_DIR, 'version.json');
const CODEX_STATE_DB = path.join(CODEX_DIR, 'state_5.sqlite');
const CLAUDE_SETTINGS_PATH = path.join(HOME, '.claude', 'settings.json');
const CLAUDE_JSON_PATH = path.join(HOME, '.claude.json');
const CLAUDE_LOCAL_BIN = path.join(HOME, '.local', 'bin', 'claude');
const CLAUDE_VERSIONS_DIR = path.join(HOME, '.local', 'share', 'claude', 'versions');
const GROK_MODELS_CACHE = path.join(HOME, '.grok', 'models_cache.json');
const GROK_AGENT_HOST_MODELS_CACHE = path.join(HOME, '.grok', 'agent-host', 'models_cache.json');
const GROK_AUTH_PATH = path.join(HOME, '.grok', 'auth.json');
const ACP_AGENTS_PATH = path.join(HOME, '.config', 'super-harness', 'acp-agents.json');
const ACP_MODELS_PATH = path.join(HOME, '.config', 'super-harness', 'acp-models.json');
const PI_MODELS_PATH = path.join(HOME, '.pi', 'agent', 'models.json');
const PI_AUTH_PATH = path.join(HOME, '.pi', 'agent', 'auth.json');
const PI_SETTINGS_PATH = path.join(HOME, '.pi', 'agent', 'settings.json');
const CODEX_MODELS_CACHE_MAX_AGE_MS = 15 * 60_000;
const AGY_APP_DB = path.join(HOME, '.gemini', 'antigravity', 'conversation_summaries.db');
const AGY_CLI_DB = path.join(HOME, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
const MUSE_SETTINGS_PATH = path.join(
  process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'),
  'muse',
  'settings.json'
);
const MUSE_MODEL_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

const PI_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Maps Pi RPC `get_available_models` Model objects into picker options (`provider/id`).
 * Thinking levels come from the model's `thinkingLevelMap`, where `null` marks a level
 * the provider does not support; reasoning models without a map get Pi's standard set.
 */
/** `grok models` marks the default model: `  * grok-build (default)`. */
export function parseGrokModelsDefault(stdout: string): string | undefined {
  const m = stdout.match(/^\s*\*\s+(\S+)\s+\(default\)/m) ?? stdout.match(/^Default model:\s*(\S+)/m);
  return m?.[1];
}

/**
 * Parses `grok models` stdout into `{ defaultId, ids }`.
 * Ignores the unauthenticated stub (`You are not authenticated.` / sole `default` entry)
 * so offline or logged-out CLI runs do not wipe out cached model metadata.
 */
export function parseGrokModelsOutput(stdout: string): { defaultId?: string; ids: string[] } {
  const unauthenticated = /not authenticated/i.test(stdout);
  const defaultId = unauthenticated ? undefined : parseGrokModelsDefault(stdout);
  if (unauthenticated) return { defaultId: undefined, ids: [] };
  const ids: string[] = [];
  const seen = new Set<string>();
  let inList = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Available models:/i.test(line)) {
      inList = true;
      continue;
    }
    if (!inList || !line) continue;
    const m = line.match(/^[*•-]\s+(\S+)(?:\s+\(default\))?$/);
    if (!m) continue;
    const id = m[1];
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 1 && ids[0] === 'default') return { defaultId: undefined, ids: [] };
  return { defaultId, ids };
}

/** Grok's model catalog → model options, preferring live `grok models` order enriched with cached metadata. */
export function parseGrokModels(
  models: ReturnType<typeof readGrokModelsCache>,
  defaultId?: string,
  liveIds?: string[]
): HarnessModelOption[] {
  const toOption = (m: ReturnType<typeof readGrokModelsCache>[number]): HarnessModelOption => ({
    id: m.id,
    label: m.name || m.id,
    description: [m.id, m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K context` : undefined].filter(Boolean).join(' · '),
    ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindowTokens: m.contextWindow } : {}),
    isDefault: m.id === defaultId,
    reasoningLevels: m.efforts.length ? m.efforts : undefined,
    defaultReasoningLevel: m.defaultEffort && m.efforts.includes(m.defaultEffort) ? m.defaultEffort : undefined,
  });

  const visible = models.filter((m) => !m.hidden);
  const out: HarnessModelOption[] = [];
  if (liveIds && liveIds.length > 0) {
    const byId = new Map(visible.map((m) => [m.id, m]));
    const seen = new Set<string>();
    for (const id of liveIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const cached = byId.get(id);
      if (cached) {
        out.push(toOption(cached));
      } else {
        out.push({
          id,
          label: id,
          description: id,
          isDefault: id === defaultId,
        });
      }
    }
  } else {
    for (const m of visible) out.push(toOption(m));
  }
  out.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return out;
}

export function parsePiModels(
  models: unknown,
  defaultRef?: string,
  defaultThinking?: string
): HarnessModelOption[] {
  const out: HarnessModelOption[] = [];
  for (const raw of Array.isArray(models) ? models : []) {
    const m = (raw ?? {}) as Record<string, unknown>;
    if (typeof m.provider !== 'string' || typeof m.id !== 'string') continue;
    const id = `${m.provider}/${m.id}`;
    let levels: string[] | undefined;
    if (m.reasoning === true) {
      const map = m.thinkingLevelMap as Record<string, unknown> | undefined;
      levels = map
        ? PI_LEVELS.filter((l) => l === 'off' || (l in map && map[l] !== null))
        : ['off', 'minimal', 'low', 'medium', 'high'];
    }
    const ctx = typeof m.contextWindow === 'number' ? `${Math.round(m.contextWindow / 1024)}K context` : undefined;
    out.push({
      id,
      label: typeof m.name === 'string' && m.name ? `${m.name}` : String(m.id),
      description: [id, ctx].filter(Boolean).join(' · '),
      ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindowTokens: m.contextWindow } : {}),
      group: m.provider,
      isDefault: id === defaultRef,
      reasoningLevels: levels,
      defaultReasoningLevel: id === defaultRef && defaultThinking && levels?.includes(defaultThinking) ? defaultThinking : undefined,
    });
  }
  out.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return out;
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;

/**
 * Parses `agy models` stdout lines (`<slug>\t<Display Name>`) into HarnessModelOption[],
 * annotating sibling thinking/effort variants (e.g. `-low`, `-medium`, `-high`, `-xhigh`).
 */
export function parseAgyModelsOutput(stdout: string): HarnessModelOption[] {
  const out: HarnessModelOption[] = [];
  const seen = new Set<string>();
  // Strip ANSI escape codes & carriage returns from spinner output
  const clean = stdout
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\r/g, '\n');
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.includes('Fetching available models')) continue;
    const m = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!m) continue;
    const id = m[1].trim();
    const label = m[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const group = /claude/i.test(id)
      ? 'Claude'
      : /gpt/i.test(id)
        ? 'GPT'
        : /orchestrator/i.test(id)
          ? 'Orchestrator'
          : 'Gemini';
    out.push({ id, label, group });
  }

  // Group sibling effort suffixes by base model stem so UI can switch thinking mode cleanly
  const levelsByBase = new Map<string, Set<string>>();
  for (const item of out) {
    const m = item.id.match(AGY_EFFORT_SUFFIX_RE);
    if (!m) continue;
    const base = m[1];
    const eff = m[2].toLowerCase();
    if (!levelsByBase.has(base)) levelsByBase.set(base, new Set());
    levelsByBase.get(base)!.add(eff);
  }
  for (const item of out) {
    const m = item.id.match(AGY_EFFORT_SUFFIX_RE);
    if (!m) continue;
    const set = levelsByBase.get(m[1]);
    if (set && set.size > 0) {
      item.reasoningLevels = Array.from(set).sort(
        (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)
      );
      item.defaultReasoningLevel = m[2].toLowerCase();
    }
  }
  return out;
}

/**
 * Parses `~/.codex/models_cache.json` (plus optional default slug from `config.toml`).
 */
export function parseCodexModelsCache(
  rawJson: string,
  defaultSlug?: string
): HarnessModelOption[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      models?: Array<{
        slug?: string;
        display_name?: string;
        description?: string;
        visibility?: string;
        priority?: number;
        default_reasoning_level?: string;
        supported_reasoning_levels?: Array<{ effort?: string }>;
      }>;
    };
    const rawModels = Array.isArray(parsed.models) ? parsed.models : [];
    const visible = rawModels
      .filter((m) => m.slug && (!m.visibility || m.visibility === 'list'))
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

    return visible.map((m) => {
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .map((l) => l.effort?.trim().toLowerCase())
            .filter((x): x is string => Boolean(x))
        : undefined;
      return {
        id: m.slug!,
        label: m.display_name || m.slug!,
        description: m.description,
        isDefault: Boolean(defaultSlug && m.slug === defaultSlug),
        reasoningLevels: levels && levels.length > 0 ? levels : undefined,
        defaultReasoningLevel: m.default_reasoning_level?.trim().toLowerCase() || undefined,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Maps `codex app-server` `model/list` `result.data` items into picker options,
 * matching Codex's own live `/model` list and reasoning efforts.
 */
export function parseCodexAppServerModels(
  data: unknown,
  configDefaultSlug?: string
): HarnessModelOption[] {
  if (!Array.isArray(data)) return [];
  const out: HarnessModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    const m = (raw ?? {}) as Record<string, unknown>;
    if (m.hidden === true) continue;
    const slug =
      (typeof m.model === 'string' && m.model.trim()) ||
      (typeof m.id === 'string' && m.id.trim()) ||
      '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const label =
      (typeof m.displayName === 'string' && m.displayName.trim()) || slug;
    const description =
      typeof m.description === 'string' && m.description.trim()
        ? m.description.trim()
        : undefined;
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
      : [];
    const levels = rawEfforts
      .map((item) => {
        const e = (item ?? {}) as Record<string, unknown>;
        const eff = typeof e.reasoningEffort === 'string' ? e.reasoningEffort : typeof e.effort === 'string' ? e.effort : '';
        return eff.trim().toLowerCase();
      })
      .filter(Boolean);
    const defaultReasoningLevel =
      typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort.trim()
        ? m.defaultReasoningEffort.trim().toLowerCase()
        : undefined;
    const isDefault = configDefaultSlug ? slug === configDefaultSlug : m.isDefault === true;
    out.push({
      id: slug,
      label,
      description,
      isDefault,
      reasoningLevels: levels.length > 0 ? levels : undefined,
      defaultReasoningLevel,
    });
  }
  return out;
}

/**
 * Queries Codex's own `model/list` RPC over a short-lived `codex app-server` stdio session
 * so Superharness receives the exact live model list even before the user opens Codex TUI.
 */
function queryCodexAppServerModels(bin: string, timeoutMs = 8_000): Promise<unknown[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const child = spawn(bin, ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: process.env,
    });
    const finish = (val: unknown[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: { data?: unknown } };
          if (msg.id === 2) {
            finish(Array.isArray(msg.result?.data) ? msg.result.data : null);
            return;
          }
        } catch {
          // ignore non-JSON output
        }
      }
    });
    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'super-harness-catalog', version: '1.0' },
            capabilities: { experimentalApi: true },
          },
        })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'model/list',
          params: { includeHidden: false },
        })}\n`
      );
    } catch {
      finish(null);
    }
  });
}

async function fetchCodexModels(
  defaultSlug?: string,
  forceLive = false
): Promise<HarnessModelOption[]> {
  let cachedModels: HarnessModelOption[] = [];
  let cacheFetchedAt = 0;
  let cacheClientVersion = '';
  try {
    if (fs.existsSync(CODEX_MODELS_CACHE)) {
      const raw = fs.readFileSync(CODEX_MODELS_CACHE, 'utf8');
      cachedModels = parseCodexModelsCache(raw, defaultSlug);
      const meta = JSON.parse(raw) as { fetched_at?: string; client_version?: string };
      if (typeof meta.fetched_at === 'string') {
        const parsed = Date.parse(meta.fetched_at);
        if (Number.isFinite(parsed)) cacheFetchedAt = parsed;
      }
      if (typeof meta.client_version === 'string') {
        cacheClientVersion = meta.client_version.trim();
      }
    }
  } catch {
    // ignore corrupt/missing cache
  }

  let versionMismatch = false;
  const bin = await resolveCodexBinary().catch(() => null);
  if (bin && cacheClientVersion) {
    const installedVer = await getBinaryVersionCached(bin).catch(() => null);
    const installedSemver = installedVer?.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/)?.[0];
    if (installedSemver && installedSemver !== cacheClientVersion) {
      versionMismatch = true;
    }
  }

  const cacheFresh =
    !forceLive &&
    !versionMismatch &&
    cachedModels.length > 0 &&
    cacheFetchedAt > 0 &&
    Date.now() - cacheFetchedAt < CODEX_MODELS_CACHE_MAX_AGE_MS;

  if (cacheFresh) {
    return cachedModels;
  }

  if (bin) {
    const liveData = await queryCodexAppServerModels(bin);
    if (liveData) {
      const liveModels = parseCodexAppServerModels(liveData, defaultSlug);
      if (liveModels.length > 0) return liveModels;
    }
  }

  return cachedModels;
}

/**
 * Parses `muse exec --list-models` stdout (one model id per line, with
 * human `muse:` notices filtered out) into picker options.
 */
export function parseMuseModelsOutput(
  stdout: string,
  defaultModelId?: string
): HarnessModelOption[] {
  const out: HarnessModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split('\n')) {
    const id = rawLine.trim();
    if (!id || id.startsWith('muse:')) continue;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: id,
      isDefault: Boolean(defaultModelId && id === defaultModelId),
      reasoningLevels: MUSE_MODEL_EFFORT_LEVELS,
    });
  }
  return out;
}

function readMuseSettingsDefaults(): { model?: string; reasoningEffort?: string } {
  try {
    if (!fs.existsSync(MUSE_SETTINGS_PATH)) return {};
    const s = JSON.parse(fs.readFileSync(MUSE_SETTINGS_PATH, 'utf8')) as {
      model?: string;
      model_reasoning_efforts?: Record<string, string>;
    };
    const model = typeof s.model === 'string' && s.model.trim() ? s.model.trim() : undefined;
    const efforts = s.model_reasoning_efforts ?? {};
    const reasoningEffort =
      (model && typeof efforts[model] === 'string' ? efforts[model] : efforts['*'])?.toLowerCase();
    return { model, reasoningEffort: reasoningEffort || undefined };
  } catch {
    return {};
  }
}

function readCodexConfigDefaults(): { model?: string; reasoningEffort?: string } {
  try {
    if (!fs.existsSync(CODEX_CONFIG_TOML)) return {};
    const raw = fs.readFileSync(CODEX_CONFIG_TOML, 'utf8');
    const model = raw.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
    const reasoningEffort = raw
      .match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1]
      ?.toLowerCase();
    return { model, reasoningEffort };
  } catch {
    return {};
  }
}

function readClaudeDefaultEffort(): string | undefined {
  try {
    if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return undefined;
    const s = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')) as {
      effortLevel?: string;
    };
    return typeof s.effortLevel === 'string' && s.effortLevel.trim()
      ? s.effortLevel.trim().toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fallback for Claude Code's /model picker main section when live CLI probing
 * isn't available (e.g. offline/tests). Live sessions query `claude` directly
 * via `fetchClaudeModels()` so model versions and account-specific rows (like
 * Fable) always stay in sync with the installed Claude Code CLI.
 */
const CLAUDE_PICKER_TIERS: Array<{ family: string; id: string; label: string; description: string }> = [
  { family: 'opus', id: 'claude-opus-5-6', label: 'Opus 5.6', description: 'For complex work and everyday tasks' },
  { family: 'sonnet', id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', description: 'Most efficient for everyday tasks' },
  { family: 'haiku', id: 'claude-haiku-5-5', label: 'Haiku 5.5', description: 'Fastest for quick answers' },
];

const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

interface ClaudeInitModelRecord {
  value?: unknown;
  resolvedModel?: unknown;
  displayName?: unknown;
  description?: unknown;
  overflow?: unknown;
  supportsEffort?: unknown;
  supportedEffortLevels?: unknown;
}

function readClaudeSettingsDefaultModel(): string | undefined {
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      const s = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')) as { model?: string };
      if (typeof s.model === 'string' && s.model.trim()) return s.model.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Parses the live `models` array returned by Claude Code's `stream-json` `initialize`
 * control response into Superharness picker rows. Keeps the main (non-overflow) picker
 * tiers in Claude Code's exact order — e.g. Opus 5.6, Fable 5.2, Sonnet 5.6, Haiku 5.5 —
 * plus any overflow model that matches the user's configured default in settings.json.
 */
export function parseClaudeInitModels(
  rawModels: unknown,
  settingsDefault?: string
): HarnessModelOption[] {
  if (!Array.isArray(rawModels)) return [];

  const records = rawModels.filter(
    (m): m is ClaudeInitModelRecord => Boolean(m) && typeof m === 'object'
  );
  if (records.length === 0) return [];

  const defaultEntry = records.find((m) => m.value === 'default');
  const defaultResolved =
    typeof defaultEntry?.resolvedModel === 'string' ? defaultEntry.resolvedModel.trim() : undefined;
  const trimmedSettings = settingsDefault?.trim() || undefined;
  const settingsBase = trimmedSettings?.replace(/\[[^\]]+\]$/, '');
  const settingsFamily = trimmedSettings ? claudeFamily(trimmedSettings) : null;

  const out: HarnessModelOption[] = [];
  const seen = new Set<string>();

  for (const m of records) {
    const value = typeof m.value === 'string' ? m.value.trim() : '';
    if (!value || value === 'default') continue;
    const resolved =
      typeof m.resolvedModel === 'string' && m.resolvedModel.trim()
        ? m.resolvedModel.trim()
        : value;
    const isOverflow = m.overflow === true;

    const matchesSettingsExact = Boolean(
      trimmedSettings &&
        (value === trimmedSettings ||
          value === settingsBase ||
          resolved === trimmedSettings ||
          resolved === settingsBase)
    );
    const family = claudeFamily(value) ?? claudeFamily(resolved) ?? value;
    const matchesSettingsFamily = Boolean(
      !isOverflow && settingsFamily && settingsFamily === family && trimmedSettings === family
    ) || Boolean(
      !isOverflow && settingsFamily && settingsFamily === family && settingsBase === family
    );
    const isDefault = trimmedSettings
      ? matchesSettingsExact || matchesSettingsFamily
      : Boolean(!isOverflow && defaultResolved && resolved === defaultResolved);

    // Keep main picker rows; only pull an overflow row in if it is explicitly configured as default.
    if (isOverflow && !isDefault) continue;

    const launchId = isDefault && trimmedSettings ? trimmedSettings : resolved;
    if (seen.has(launchId)) continue;
    seen.add(launchId);

    const rawLabel =
      typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : resolved;
    const description =
      typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;

    const rawEfforts = Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels
          .filter((lvl): lvl is string => typeof lvl === 'string' && Boolean(lvl.trim()))
          .map((lvl) => lvl.trim().toLowerCase())
      : [];
    const reasoningLevels =
      rawEfforts.length > 0
        ? rawEfforts
        : m.supportsEffort === false
          ? undefined
          : CLAUDE_EFFORT_LEVELS;

    const aliases = new Set<string>([
      ...withContextVariants(resolved),
      ...withContextVariants(launchId),
      ...withContextVariants(value),
    ]);
    if (!isOverflow && claudeFamily(value)) {
      aliases.add(family);
    }

    out.push({
      id: launchId,
      label: rawLabel,
      description,
      isDefault,
      reasoningLevels,
      aliases: Array.from(aliases),
    });
  }

  return out;
}

/**
 * Queries the installed `claude` CLI's `stream-json` `initialize` control handshake
 * with `--no-session-persistence` and empty MCP config so we receive Claude Code's
 * live `/model` list in ~100 ms with zero stray sessions or MCP overhead.
 */
async function queryClaudeCliModels(claudeBin: string): Promise<unknown[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const finish = (val: unknown[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(val);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        claudeBin,
        [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--no-session-persistence',
          '--strict-mcp-config',
          '--mcp-config',
          '{"mcpServers":{}}',
          '--disable-slash-commands',
        ],
        {
          cwd: os.tmpdir(),
          stdio: ['pipe', 'pipe', 'ignore'],
          env: process.env,
        }
      );
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => finish(null), 5000);
    timer.unref?.();

    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.includes('"control_response"')) {
          try {
            const msg = JSON.parse(line) as {
              type?: string;
              response?: { request_id?: string; response?: { models?: unknown[] } };
            };
            if (
              msg.type === 'control_response' &&
              msg.response?.request_id === 'sh_catalog_init'
            ) {
              const models = msg.response?.response?.models;
              finish(Array.isArray(models) ? models : null);
              return;
            }
          } catch {
            // ignore non-JSON output
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'sh_catalog_init',
          request: { subtype: 'initialize' },
        })}\n`
      );
    } catch {
      finish(null);
    }
  });
}

async function fetchClaudeModels(): Promise<HarnessModelOption[]> {
  const settingsDefault = readClaudeSettingsDefaultModel();
  try {
    const bin = await whichBinary('claude');
    if (bin) {
      const raw = await queryClaudeCliModels(bin);
      if (raw) {
        const parsed = parseClaudeInitModels(raw, settingsDefault);
        if (parsed.length > 0) return parsed;
      }
    }
  } catch {
    // fall back to static + .claude.json picker tiers
  }
  return collectClaudeModels();
}

/** `opus`, `opus[1m]`, `claude-opus-5-5[1m]` → `opus`; null when it isn't a Claude tier ID. */
function claudeFamily(id: string): string | null {
  const m = id.toLowerCase().match(/^(?:claude-)?(opus|sonnet|haiku|fable)\b/);
  return m ? m[1] : null;
}

/** Same ID with and without the `[1m]` context suffix. */
function withContextVariants(id: string): string[] {
  const base = id.replace(/\[[^\]]+\]$/, '');
  return Array.from(new Set([id, base, `${base}[1m]`]));
}

/** Extra picker rows Claude Code caches for this account (e.g. Fable). */
function readClaudeAdditionalModels(): Array<{ value: string; label: string; description?: string }> {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')) as {
      additionalModelOptionsCache?: Array<{ value?: string; label?: string; description?: string }>;
    };
    return (j.additionalModelOptionsCache ?? [])
      .filter((o): o is { value: string; label: string; description?: string } =>
        typeof o?.value === 'string' && typeof o?.label === 'string'
      );
  } catch {
    return [];
  }
}

/**
 * The Claude model list mirrors Claude Code's /model picker: Opus, then any
 * extra rows the account has (Fable), then Sonnet and Haiku. A row whose tier
 * matches the default in ~/.claude/settings.json launches that exact ID (so
 * `opus[1m]` keeps its 1M context) and carries the Default badge.
 */
export function collectClaudeModels(): HarnessModelOption[] {
  let settingsDefault: string | undefined;
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      const s = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')) as { model?: string };
      if (typeof s.model === 'string' && s.model.trim()) settingsDefault = s.model.trim();
    }
  } catch {
    // ignore
  }
  const defaultFamily = settingsDefault ? claudeFamily(settingsDefault) : null;

  const row = (family: string, id: string, label: string, description?: string): HarnessModelOption => {
    const isDefault = Boolean(defaultFamily && defaultFamily === family);
    const launchId = isDefault ? settingsDefault! : id;
    return {
      id: launchId,
      label,
      description,
      isDefault,
      reasoningLevels: CLAUDE_EFFORT_LEVELS,
      aliases: Array.from(new Set([...withContextVariants(id), ...withContextVariants(launchId), family])),
    };
  };

  const [opus, ...rest] = CLAUDE_PICKER_TIERS;
  const out: HarnessModelOption[] = [row(opus.family, opus.id, opus.label, opus.description)];
  for (const extra of readClaudeAdditionalModels()) {
    const family = claudeFamily(extra.value) ?? extra.value;
    // "Fable 5.2 · Most capable for…" → label "Fable 5.2", description after the dot
    const [head, ...tail] = (extra.description ?? '').split(' · ');
    out.push(row(family, extra.value, head?.trim() || extra.label, tail.join(' · ').trim() || undefined));
  }
  for (const t of rest) out.push(row(t.family, t.id, t.label, t.description));
  return out;
}

let claudeRowsCache: { at: number; rows: HarnessModelOption[]; live?: boolean } | null = null;

/**
 * Updates the main-thread Claude model cache from a freshly built catalog (which runs
 * in a worker thread) so `canonicalClaudeModelId` always matches the live CLI's models.
 */
export function syncClaudeModelCache(rows: HarnessModelOption[] | undefined): void {
  if (!rows || rows.length === 0) return;
  claudeRowsCache = { at: Date.now(), rows, live: true };
}

/**
 * The Claude picker row ID for a model a session reports, e.g. `claude-opus-5-6` → `opus[1m]`
 * when that is the Opus row. Sessions log bare model names; clients (the iOS app in particular)
 * match the current model to a row by exact ID, so an unmapped name shows no checkmark and no
 * effort levels. Unknown models (e.g. an older Opus) are returned unchanged.
 */
export function canonicalClaudeModelId(model: string | undefined): string | undefined {
  if (!model) return model;
  const now = Date.now();
  const ttl = claudeRowsCache?.live ? CATALOG_TTL_MS : 30_000;
  if (!claudeRowsCache || now - claudeRowsCache.at > ttl) {
    claudeRowsCache = { at: now, rows: collectClaudeModels(), live: false };
  }
  for (const row of claudeRowsCache.rows) {
    if (row.id === model || row.aliases?.includes(model)) return row.id;
  }
  return model;
}

/**
 * Deduplicates and ranks project directories discovered across Codex, Claude,
 * and Antigravity into one clean list.
 */
export function mergeHarnessProjects(
  entries: Array<{ name?: string; path: string; harness: HarnessGroup; lastUsedAt?: number }>
): HarnessProjectOption[] {
  const byPath = new Map<
    string,
    { name: string; path: string; harnesses: Set<HarnessGroup>; lastUsedAt: number }
  >();

  for (const item of entries) {
    const rawPath = item.path?.trim();
    if (!rawPath) continue;
    const normalized = path.resolve(rawPath.replace(/^file:\/\//, ''));
    // Skip non-existent or ephemeral /tmp directories
    if (normalized.startsWith('/tmp/')) continue;
    const existing = byPath.get(normalized);
    const derivedName =
      item.name?.trim() || (normalized === HOME ? 'Home (~)' : projectNameFromCwd(normalized));

    if (!existing) {
      byPath.set(normalized, {
        name: derivedName,
        path: normalized,
        harnesses: new Set([item.harness]),
        lastUsedAt: item.lastUsedAt ?? 0,
      });
    } else {
      existing.harnesses.add(item.harness);
      if (item.name?.trim() && existing.name === projectNameFromCwd(normalized)) {
        existing.name = item.name.trim();
      }
      existing.lastUsedAt = Math.max(existing.lastUsedAt, item.lastUsedAt ?? 0);
    }
  }

  return Array.from(byPath.values())
    .filter((p) => {
      try {
        return fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
      } catch {
        return false;
      }
    })
    .map((p) => ({
      name: p.name,
      path: p.path,
      harnesses: Array.from(p.harnesses),
      lastUsedAt: p.lastUsedAt || undefined,
    }))
    .sort((a, b) => {
      // Push bare home dir below real project repos
      const aHome = a.path === HOME ? 1 : 0;
      const bHome = b.path === HOME ? 1 : 0;
      if (aHome !== bHome) return aHome - bHome;
      // More harnesses or more recently used first
      if ((b.lastUsedAt ?? 0) !== (a.lastUsedAt ?? 0)) {
        return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
      }
      return a.name.localeCompare(b.name);
    });
}

const CATALOG_TTL_MS = 5 * 60_000;

/** Minimal structured-cloneable session fields required by the worker-thread catalog builder. */
export interface CatalogSessionHint {
  harnessGroup: HarnessGroup | 'master';
  cwd?: string;
  model?: string;
  nativeSection?: string;
  updatedAt?: number;
}

function toSessionHints(sessions: UnifiedSession[]): CatalogSessionHint[] {
  return sessions.map((s) => ({
    harnessGroup: s.harnessGroup,
    cwd: s.cwd,
    model: s.model,
    nativeSection: s.nativeSection,
    updatedAt: s.updatedAt,
  }));
}

async function fetchAgyModels(sessions: CatalogSessionHint[] = []): Promise<HarnessModelOption[]> {
  try {
    const bin = await whichBinary('agy');
    if (bin) {
      const { stdout } = await execFileAsync(bin, ['models'], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) return parsed;
    }
  } catch {
    // Fall through to fallback list when `agy` CLI is not independently signed in
  }
  return collectAgyFallbackModels(sessions);
}

function collectAgyFallbackModels(sessions: CatalogSessionHint[]): HarnessModelOption[] {
  const knownLines = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-argon-high\tGemini 4 Argon (High)',
    'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
    'gemini-4-argon-low\tGemini 4 Argon (Low)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
    'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ];
  for (const s of sessions) {
    if (s.harnessGroup !== 'antigravity') continue;
    const m = (s.model || '').trim();
    if (m && !knownLines.some((l) => l.startsWith(`${m}\t`))) {
      knownLines.push(`${m}\t${m}`);
    }
  }
  return parseAgyModelsOutput(knownLines.join('\n'));
}

/** OpenCode's models from its running server; empty while the server is down. */
async function fetchOpencodeModels(): Promise<{ models: HarnessModelOption[]; variant?: string }> {
  const client = new OpencodeServerClient();
  try {
    if (!client.record()) return { models: [] };
    const [models, def] = await Promise.all([
      client.get<unknown[]>('/api/model', 15_000),
      client.get<Record<string, unknown>>('/api/model/default', 15_000).catch(() => null),
    ]);
    const defaultRef =
      def && typeof def.providerID === 'string' && typeof def.id === 'string' ? `${def.providerID}/${def.id}` : undefined;
    return { models: parseOpencodeModels(models, defaultRef) };
  } catch {
    return { models: [] };
  }
}

async function fetchPiModels(): Promise<{ models: HarnessModelOption[]; thinking?: string }> {
  try {
    const bin = await whichBinary('pi');
    if (!bin) return { models: [] };
    const [models, state] = await runPiRpcQuery(bin, [{ type: 'get_available_models' }, { type: 'get_state' }]);
    const model = (state?.model ?? {}) as Record<string, unknown>;
    const defaultRef =
      typeof model.provider === 'string' && typeof model.id === 'string' ? `${model.provider}/${model.id}` : undefined;
    const thinking = typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : undefined;
    return { models: parsePiModels(models?.models, defaultRef, thinking), thinking };
  } catch {
    return { models: [] };
  }
}

/** Grok's live model catalog (`grok models` + `~/.grok/agent-host/models_cache.json` / legacy cache). */
async function fetchGrokModels(): Promise<{ models: HarnessModelOption[]; effort?: string }> {
  let parsed: { defaultId?: string; ids: string[] } = { defaultId: undefined, ids: [] };
  try {
    const bin = await resolveGrokBinary();
    if (bin) {
      const { stdout } = await execFileAsync(bin, ['--no-auto-update', 'models'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
      parsed = parseGrokModelsOutput(stdout);
    }
  } catch {
    // not signed in or offline: the cache still lists the models
  }
  const models = parseGrokModels(readGrokModelsCache(), parsed.defaultId, parsed.ids);
  return { models, effort: models.find((m) => m.isDefault)?.defaultReasoningLevel };
}

async function fetchMuseModels(defaultModelId?: string): Promise<HarnessModelOption[]> {
  try {
    const bin = await whichBinary('muse');
    if (!bin) return [];
    const { stdout } = await execFileAsync(bin, ['exec', '--list-models'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    return parseMuseModelsOutput(stdout, defaultModelId);
  } catch {
    return [];
  }
}

async function fetchCodexProjects(): Promise<
  Array<{ name?: string; path: string; harness: HarnessGroup }>
> {
  if (!fs.existsSync(CODEX_STATE_DB)) return [];
  const rows = await querySqliteReadOnly<{ name: string | null; path: string | null }>(
    CODEX_STATE_DB,
    `SELECT p.name, r.path
     FROM projects p
     JOIN project_roots r ON r.project_id = p.id
     WHERE r.path IS NOT NULL`
  );
  return rows
    .filter((r) => Boolean(r.path))
    .map((r) => ({
      name: r.name || undefined,
      path: r.path!,
      harness: 'codex' as const,
    }));
}

async function fetchAgyProjects(): Promise<
  Array<{ name?: string; path: string; harness: HarnessGroup }>
> {
  const out: Array<{ name?: string; path: string; harness: HarnessGroup }> = [];
  for (const dbPath of [AGY_APP_DB, AGY_CLI_DB]) {
    if (!fs.existsSync(dbPath)) continue;
    const rows = await querySqliteReadOnly<{ workspace_uris: string | null }>(
      dbPath,
      'SELECT DISTINCT workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL'
    );
    for (const r of rows) {
      if (!r.workspace_uris) continue;
      try {
        const arr = JSON.parse(r.workspace_uris) as unknown;
        if (Array.isArray(arr)) {
          for (const uri of arr) {
            if (typeof uri === 'string' && uri.trim()) {
              out.push({
                path: uri.replace(/^file:\/\//, ''),
                harness: 'antigravity',
              });
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return out;
}

/**
 * Fast stat-only fingerprint of local harness model/config files so `HarnessCatalogService`
 * detects external model list updates (e.g. Codex updating `~/.codex/models_cache.json` or
 * Claude updating `~/.claude.json`) immediately without waiting for `CATALOG_TTL_MS`.
 */
export function computeCatalogSourceFingerprint(): string {
  const files = [
    CODEX_MODELS_CACHE,
    CODEX_CONFIG_TOML,
    CODEX_VERSION_JSON,
    CLAUDE_SETTINGS_PATH,
    CLAUDE_JSON_PATH,
    CLAUDE_VERSIONS_DIR,
    GROK_MODELS_CACHE,
    GROK_AGENT_HOST_MODELS_CACHE,
    GROK_AUTH_PATH,
    MUSE_SETTINGS_PATH,
    ACP_AGENTS_PATH,
    ACP_MODELS_PATH,
    PI_MODELS_PATH,
    PI_AUTH_PATH,
    PI_SETTINGS_PATH,
  ];
  let claudeTarget = '';
  try {
    claudeTarget = fs.realpathSync(CLAUDE_LOCAL_BIN);
  } catch {
    claudeTarget = '';
  }
  return [
    claudeTarget,
    ...files.map((f) => {
      try {
        const st = fs.statSync(f);
        return `${Math.floor(st.mtimeMs)}:${st.size}`;
      } catch {
        return '0';
      }
    }),
  ].join('|');
}

function catalogContentFingerprint(catalog: HarnessCatalog): string {
  const { updatedAt: _ignored, ...stable } = catalog;
  return JSON.stringify(stable);
}

/**
 * Pure worker-thread-safe catalog builder. Runs all synchronous filesystem,
 * SQLite, JSON/TOML reads and CLI/RPC model probes out-of-band inside
 * `offloadPool` so Electron's main/UI thread never blocks.
 */
export async function buildCatalogSnapshot(
  sessionHints: CatalogSessionHint[] = [],
  opts?: { forceLive?: boolean }
): Promise<HarnessCatalog> {
  const museCfg = readMuseSettingsDefaults();
  const codexCfg = readCodexConfigDefaults();
  const acpAgents = loadAcpAgents();
  const [agyModels, codexModels, claudeModels, museModels, pi, opencode, grok, codexProjects, agyProjects, acpModels] = await Promise.all([
    fetchAgyModels(sessionHints),
    fetchCodexModels(codexCfg.model, Boolean(opts?.forceLive)),
    fetchClaudeModels(),
    fetchMuseModels(museCfg.model),
    fetchPiModels(),
    fetchOpencodeModels(),
    fetchGrokModels(),
    fetchCodexProjects(),
    fetchAgyProjects(),
    Promise.all(acpAgents.map((a) => acpModelsFor(a))),
  ]);

  const claudeEffort = readClaudeDefaultEffort();

  const rawProjects: Array<{
    name?: string;
    path: string;
    harness: HarnessGroup;
    lastUsedAt?: number;
  }> = [...codexProjects, ...agyProjects];

  for (const s of sessionHints) {
    if (s.harnessGroup === 'master' || !s.cwd) continue;
    rawProjects.push({
      name:
        s.nativeSection && s.nativeSection !== 'Ungrouped' && s.nativeSection !== 'Pinned'
          ? s.nativeSection
          : undefined,
      path: s.cwd,
      harness: s.harnessGroup,
      lastUsedAt: s.updatedAt,
    });
  }

  return {
    models: {
      antigravity: agyModels,
      codex: codexModels,
      claude: claudeModels,
      muse: museModels,
      pi: pi.models,
      opencode: opencode.models,
      grok: grok.models,
    },
    defaultReasoningEffort: {
      codex: codexCfg.reasoningEffort,
      claude: claudeEffort,
      antigravity: agyModels[0]?.defaultReasoningLevel || 'high',
      muse: museCfg.reasoningEffort,
      pi: pi.thinking,
      opencode: opencode.variant,
      grok: grok.effort,
    },
    projects: mergeHarnessProjects(rawProjects),
    acpAgents: acpAgents.map((a, i) => ({
      id: a.id,
      name: a.name ?? a.id,
      models: acpModels[i]?.models.map((m) => ({ id: m.id, label: m.label, isDefault: m.id === acpModels[i]?.current })),
    })),
    updatedAt: Date.now(),
  };
}

export class HarnessCatalogService {
  private cache: HarnessCatalog | null = null;
  private inFlight: Promise<HarnessCatalog> | null = null;
  private lastBuildMs: number | null = null;
  private lastBuiltOnWorker = false;
  private lastSourceFp: string | null = null;
  private lastContentFp: string | null = null;
  private onUpdated: ((catalog: HarnessCatalog) => void) | null = null;
  private readonly usingDefaultPool: boolean;
  private readonly runner: (
    hints: CatalogSessionHint[],
    opts?: { forceLive?: boolean }
  ) => Promise<HarnessCatalog>;
  private readonly sourceFpFn: () => string;

  constructor(
    runner?: (hints: CatalogSessionHint[], opts?: { forceLive?: boolean }) => Promise<HarnessCatalog>,
    sourceFpFn: () => string = computeCatalogSourceFingerprint
  ) {
    this.usingDefaultPool = !runner;
    this.runner = runner ?? ((hints, opts) => offloadPool.run('buildCatalog', hints, opts));
    this.sourceFpFn = sourceFpFn;
  }

  /** Called whenever a refresh produces a changed catalog so clients stay live-synced. */
  setOnUpdated(cb: ((catalog: HarnessCatalog) => void) | null): void {
    this.onUpdated = cb;
  }

  private hasSourceChanged(): boolean {
    if (this.lastSourceFp === null) return false;
    return this.sourceFpFn() !== this.lastSourceFp;
  }

  async getCatalog(
    sessions: UnifiedSession[],
    force = false
  ): Promise<HarnessCatalog> {
    const sourceChanged = this.hasSourceChanged();
    if (!force && !sourceChanged && this.cache) {
      if (Date.now() - this.cache.updatedAt >= CATALOG_TTL_MS && !this.inFlight) {
        // Stale-while-revalidate off the main thread so callers never stall on TTL expiry.
        void this.refreshOffMainThread(sessions, false).catch(() => {});
      }
      return this.cache;
    }
    return this.refreshOffMainThread(sessions, force);
  }

  /**
   * Fires an out-of-band worker-thread catalog warm-up without blocking startup or UI.
   * Deduplicates against any in-flight build and re-runs whenever TTL expires OR any
   * harness model/config file changed on disk.
   */
  prewarm(sessions: UnifiedSession[]): void {
    if (this.inFlight) return;
    const sourceChanged = this.hasSourceChanged();
    if (this.cache && !sourceChanged && Date.now() - this.cache.updatedAt < CATALOG_TTL_MS) return;
    void this.refreshOffMainThread(sessions, false).catch(() => {});
  }

  getStats(): CatalogMetricsSnapshot {
    return {
      cached: Boolean(this.cache),
      updatedAt: this.cache?.updatedAt ?? null,
      lastBuildMs: this.lastBuildMs,
      lastBuiltOnWorker: this.lastBuiltOnWorker,
    };
  }

  invalidate(): void {
    this.cache = null;
    this.lastSourceFp = null;
  }

  private async refreshOffMainThread(
    sessions: UnifiedSession[],
    forceLive: boolean
  ): Promise<HarnessCatalog> {
    if (this.inFlight) return this.inFlight;
    const hints = toSessionHints(sessions);
    const sourceFpBefore = this.sourceFpFn();
    const t0 = performance.now();
    const job = (async () => {
      const catalog = await this.runner(hints, forceLive ? { forceLive: true } : undefined);
      syncClaudeModelCache(catalog.models.claude);
      this.cache = catalog;
      this.lastSourceFp = this.sourceFpFn() || sourceFpBefore;
      this.lastBuildMs = Math.round((performance.now() - t0) * 10) / 10;
      this.lastBuiltOnWorker = this.usingDefaultPool && offloadPool.usesWorkers;
      const contentFp = catalogContentFingerprint(catalog);
      if (contentFp !== this.lastContentFp) {
        this.lastContentFp = contentFp;
        this.onUpdated?.(catalog);
      }
      return catalog;
    })();
    this.inFlight = job;
    try {
      return await job;
    } finally {
      if (this.inFlight === job) this.inFlight = null;
    }
  }
}

/**
 * Safely creates a new project directory under `parentDir` and returns its resolved path.
 */
export function createProjectDirectory(
  parentDir: string,
  name: string
): { ok: boolean; path?: string; error?: string } {
  const cleanName = name.trim().replace(/[\\/]+/g, '-');
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    return { ok: false, error: 'Please enter a valid folder name.' };
  }
  const base = parentDir.trim() ? parentDir.trim().replace(/^~(?=\/|$)/, HOME) : HOME;
  const resolvedParent = path.resolve(base);
  if (!fs.existsSync(resolvedParent)) {
    return { ok: false, error: `Parent directory does not exist: ${resolvedParent}` };
  }
  const target = path.join(resolvedParent, cleanName);
  try {
    fs.mkdirSync(target, { recursive: true });
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

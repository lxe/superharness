import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

async function modelsFor(settings: object, claudeJson: object) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-models-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(claudeJson));
  vi.stubEnv('HOME', home);
  vi.resetModules();
  const { collectClaudeModels } = await import('../src/main/services/catalogService');
  return collectClaudeModels();
}

describe('Claude model list mirrors the Claude Code /model picker', () => {
  it('lists Opus, the account extras (Fable), Sonnet, Haiku; the default tier keeps its exact ID', async () => {
    const models = await modelsFor(
      { model: 'opus[1m]' },
      {
        additionalModelOptionsCache: [
          {
            value: 'claude-fable-5-2[1m]',
            label: 'Fable',
            description: 'Fable 5.2 · Most capable for your hardest and longest-running tasks',
          },
        ],
      }
    );
    expect(models.map((m) => m.label)).toEqual(['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5']);
    expect(models[0]).toMatchObject({ id: 'opus[1m]', isDefault: true });
    expect(models[0].aliases).toEqual(
      expect.arrayContaining(['claude-opus-5-6', 'claude-opus-5-6[1m]', 'opus', 'opus[1m]'])
    );
    expect(models[1]).toMatchObject({
      id: 'claude-fable-5-2[1m]',
      description: 'Most capable for your hardest and longest-running tasks',
      isDefault: false,
    });
    expect(models[2].id).toBe('claude-sonnet-5-6');
  });

  it('works with no settings default and no extras', async () => {
    const models = await modelsFor({}, {});
    expect(models.map((m) => m.id)).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
    expect(models.some((m) => m.isDefault)).toBe(false);
  });

  it('parses live Claude Code stream-json initialize models with overflow filtering and default mapping', async () => {
    const { parseClaudeInitModels, syncClaudeModelCache, canonicalClaudeModelId } = await import(
      '../src/main/services/catalogService'
    );
    const parsed = parseClaudeInitModels(
      [
        { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)' },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-6',
          displayName: 'Opus 5.6',
          description: 'For complex work and everyday tasks',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'fable',
          resolvedModel: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          description: 'For your toughest challenges',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-5-6',
          displayName: 'Sonnet 5.6',
          description: 'Most efficient for simpler tasks',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Haiku 5.5',
          description: 'Fastest for quick answers',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'claude-opus-5-5',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          overflow: true,
        },
      ],
      'opus'
    );
    expect(parsed.map((m) => m.label)).toEqual(['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5']);
    expect(parsed[0]).toMatchObject({ id: 'opus', isDefault: true });
    expect(parsed[0].aliases).toEqual(expect.arrayContaining(['claude-opus-5-6', 'claude-opus-5-6[1m]', 'opus']));
    expect(parsed[1]).toMatchObject({ id: 'claude-fable-5-2', isDefault: false });
    expect(parsed[2]).toMatchObject({ id: 'claude-sonnet-5-6', isDefault: false });
    expect(parsed[3]).toMatchObject({ id: 'claude-haiku-5-5', isDefault: false });

    syncClaudeModelCache(parsed);
    expect(canonicalClaudeModelId('claude-opus-5-6')).toBe('opus');
    expect(canonicalClaudeModelId('claude-fable-5-2')).toBe('claude-fable-5-2');
    expect(canonicalClaudeModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
  });
});

describe('canonicalClaudeModelId', () => {
  it('maps a bare model name a session reports to its picker row ID', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-canon-'));
    homes.push(home);
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus[1m]' }));
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    vi.stubEnv('HOME', home);
    vi.resetModules();
    const { canonicalClaudeModelId } = await import('../src/main/services/catalogService');
    expect(canonicalClaudeModelId('claude-opus-5-6')).toBe('opus[1m]');
    expect(canonicalClaudeModelId('claude-opus-5-6[1m]')).toBe('opus[1m]');
    expect(canonicalClaudeModelId('claude-sonnet-5-6')).toBe('claude-sonnet-5-6');
    expect(canonicalClaudeModelId('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(canonicalClaudeModelId(undefined)).toBeUndefined();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessUsageSummary, UsageQuotaWindow } from '../src/shared/types';
import {
  ClaudeUsageHttpError,
  claudeOauthRetryDelay,
  UsageService,
  computeMuseQuotaDelta24h,
  expireQuotaWindows,
  expireSummary,
  mergeClaudeWeeklySamples,
  parseClaudeOauthUsage,
} from '../src/main/services/usageService';
import { computeWindowPace } from '../src/renderer/components/HarnessUsageHoverCard';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("Claude's OAuth usage response", () => {
  it('maps five_hour, seven_day and enabled extra usage into windows', () => {
    const w = parseClaudeOauthUsage({
      five_hour: { utilization: 12.5, resets_at: '2026-11-29T23:00:00+00:00' },
      seven_day: { utilization: 1.0, resets_at: '2026-12-06T22:00:00.025028+00:00' },
      extra_usage: { is_enabled: true, utilization: 36 },
    });
    expect(w.map((x) => [x.id, x.usedPercent, x.windowMinutes])).toEqual([
      ['five_hour', 12.5, 300],
      ['weekly', 1, 10080],
      ['extra', 36, undefined],
    ]);
    expect(w[1].resetsAt).toBe(Date.parse('2026-12-06T22:00:00.025Z'));
  });

  it('leaves out absent windows and disabled extra usage', () => {
    const w = parseClaudeOauthUsage({
      five_hour: null,
      seven_day: { utilization: 3, resets_at: '2026-12-06T22:00:00Z' },
      extra_usage: { is_enabled: false, utilization: null },
    });
    expect(w.map((x) => x.id)).toEqual(['weekly']);
    expect(parseClaudeOauthUsage(null)).toEqual([]);
  });
});

describe('readings older than the latest reset', () => {
  const reset = Date.parse('2026-11-29T22:00:00Z'); // Sun 2:00 PM PST
  const weekly = { id: 'weekly', label: 'Weekly limit', usedPercent: 74, resetsAt: reset + 7 * DAY, windowMinutes: 10080, delta24h: 11 };

  it('a reading from before the reset shows 0%, stale, no delta, next reset', () => {
    const readingAt = reset - 18 * HOUR;
    const { windows, changed } = expireQuotaWindows([weekly], readingAt, reset + 23 * 60_000);
    expect(changed).toBe(true);
    expect(windows[0]).toMatchObject({ usedPercent: 0, stale: true, delta24h: undefined, resetsAt: reset + 7 * DAY });
  });

  it('a past resetsAt rolls forward; a reading from the current window stays as is', () => {
    const w = { ...weekly, resetsAt: reset };
    const { windows } = expireQuotaWindows([w], reset - 18 * HOUR, reset + 60_000);
    expect(windows[0]).toMatchObject({ stale: true, usedPercent: 0, resetsAt: reset + 7 * DAY });
    const fresh = expireQuotaWindows([weekly], reset + 60_000, reset + 120_000);
    expect(fresh.changed).toBe(false);
    expect(fresh.windows[0]).toBe(weekly);
  });

  it('the tab bar fill follows the expired windows', () => {
    const summary = {
      harness: 'claude', updatedAt: reset - 18 * HOUR, barPercent: 74, barIsEstimated: false,
      windows: [{ ...weekly, resetsAt: reset }, { id: 'extra', label: 'Extra usage', usedPercent: 36 }],
    } as unknown as HarnessUsageSummary;
    const out = expireSummary(summary, reset + 23 * 60_000);
    expect(out.barPercent).toBe(0);
    expect(out.windows[0].stale).toBe(true);
  });
});

describe('pace', () => {
  const now = Date.parse('2026-12-02T22:00:00Z');
  const w = { id: 'weekly', label: 'Weekly', usedPercent: 50, resetsAt: now + 3.5 * DAY, windowMinutes: 10080 };
  it('projects from a fresh reading', () => {
    expect(computeWindowPace(w, now, now - 60_000)?.projectedPercent).toBe(100);
  });
  it('is hidden for a stale window or a reading older than two hours', () => {
    expect(computeWindowPace({ ...w, stale: true }, now, now)).toBeNull();
    expect(computeWindowPace(w, now, now - 3 * HOUR)).toBeNull();
  });
});

describe('"+N% today" for Claude', () => {
  it('uses Desktop history and Superharness samples together, and hides it across a reset', () => {
    const now = Date.parse('2026-11-30T22:00:00Z');
    const history = mergeClaudeWeeklySamples(
      [{ t: now - 30 * HOUR, u: { sd: 2 } }],
      [{ t: now - 2 * HOUR, wk: 9 }]
    );
    expect(computeMuseQuotaDelta24h(history, 'wk', 12, now)).toBe(10);
    const acrossReset = mergeClaudeWeeklySamples([{ t: now - 30 * HOUR, u: { sd: 74 } }], []);
    expect(computeMuseQuotaDelta24h(acrossReset, 'wk', 1, now)).toBeUndefined();
  });
});

describe("Claude's usage endpoint failing or rate-limited", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-quota-'));
  const reading = (weekly: number): UsageQuotaWindow[] => [
    { id: 'weekly', label: 'Weekly limit', usedPercent: weekly, resetsAt: T0 + 3 * DAY, windowMinutes: 10080 },
  ];
  const T0 = Date.UTC(2026, 11, 8, 17, 0, 0);

  it('keeps the last good reading instead of older Claude Desktop history, and backs off', async () => {
    const dir = tmp();
    const history = path.join(dir, 'plan-usage-history.json');
    // Claude Desktop last wrote two days ago, showing 0%.
    fs.writeFileSync(history, JSON.stringify({ samples: [{ t: T0 - 2 * DAY, u: { sd: 0 } }] }));
    const calls: number[] = [];
    let answer: () => UsageQuotaWindow[] = () => reading(5);
    const svc = new UsageService({
      cachePath: path.join(dir, 'cache.json'),
      claudePlanHistoryPath: history,
      fetchClaudeQuota: async (now) => {
        calls.push(now);
        return answer();
      },
    });
    const noop = () => {};

    const first = await svc.resolveClaudeQuota(T0, noop);
    expect(first.windows.find((w) => w.id === 'weekly')?.usedPercent).toBe(5);
    expect(first.updatedAt).toBe(T0);

    // Not due yet: no call, the reading stays.
    const between = await svc.resolveClaudeQuota(T0 + 60_000, noop);
    expect(calls).toHaveLength(1);
    expect(between.windows.find((w) => w.id === 'weekly')?.usedPercent).toBe(5);
    expect(between.updatedAt).toBe(T0);

    // Rate-limited: the reading stays and the next try waits 5 minutes, then 10.
    answer = () => {
      throw new ClaudeUsageHttpError(429);
    };
    const limited = await svc.resolveClaudeQuota(T0 + 4 * 60_000, noop);
    expect(calls).toHaveLength(2);
    expect(limited.windows.find((w) => w.id === 'weekly')?.usedPercent).toBe(5);
    expect(limited.updatedAt).toBe(T0);
    await svc.resolveClaudeQuota(T0 + 8 * 60_000, noop);
    expect(calls).toHaveLength(2);
    await svc.resolveClaudeQuota(T0 + 9 * 60_000, noop);
    expect(calls).toHaveLength(3);
    await svc.resolveClaudeQuota(T0 + 18 * 60_000, noop);
    expect(calls).toHaveLength(3);

    // Back: a fresh reading.
    answer = () => reading(7);
    const back = await svc.resolveClaudeQuota(T0 + 20 * 60_000, noop);
    expect(calls).toHaveLength(4);
    expect(back.windows.find((w) => w.id === 'weekly')?.usedPercent).toBe(7);
    expect(back.updatedAt).toBe(T0 + 20 * 60_000);
  });

  it('a newer Claude Desktop sample wins over an older last good reading', async () => {
    const dir = tmp();
    const history = path.join(dir, 'plan-usage-history.json');
    fs.writeFileSync(history, JSON.stringify({ samples: [] }));
    let fail = false;
    const svc = new UsageService({
      cachePath: path.join(dir, 'cache.json'),
      claudePlanHistoryPath: history,
      fetchClaudeQuota: async () => {
        if (fail) throw new Error('offline');
        return reading(5);
      },
    });
    await svc.resolveClaudeQuota(T0, () => {});
    fs.writeFileSync(history, JSON.stringify({ samples: [{ t: T0 + HOUR, u: { sd: 9 } }] }));
    fail = true;
    const r = await svc.resolveClaudeQuota(T0 + 2 * HOUR, () => {});
    expect(r.windows.find((w) => w.id === 'weekly')?.usedPercent).toBe(9);
    expect(r.updatedAt).toBe(T0 + HOUR);
  });

  it('retry delays: 429 doubles from 5 to 30 minutes and honors Retry-After; other errors retry in 1', () => {
    const MIN = 60_000;
    expect(claudeOauthRetryDelay(new ClaudeUsageHttpError(429), 0)).toBe(5 * MIN);
    expect(claudeOauthRetryDelay(new ClaudeUsageHttpError(429), 5 * MIN)).toBe(10 * MIN);
    expect(claudeOauthRetryDelay(new ClaudeUsageHttpError(429), 20 * MIN)).toBe(30 * MIN);
    expect(claudeOauthRetryDelay(new ClaudeUsageHttpError(429, 45 * MIN), 0)).toBe(45 * MIN);
    expect(claudeOauthRetryDelay(new ClaudeUsageHttpError(500), 10 * MIN)).toBe(MIN);
    expect(claudeOauthRetryDelay(new Error('offline'), 0)).toBe(MIN);
  });
});

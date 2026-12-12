import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { SessionUsage, SessionUsageDetails, formatContextLimit, sessionUsage } from '../src/renderer/components/SessionUsage';

const stats = {
  turnCount: 1, inputTokens: 25, cacheReadTokens: 10, cacheWriteTokens: 5, outputTokens: 10,
  totalTokens: 50, contextUsedTokens: 50, estimatedCostUsd: 0, partial: true,
};

it('keeps counts off the title bar and exposes the context reading on the logo', () => {
  const html = renderToStaticMarkup(React.createElement(SessionUsage, {
    harness: 'pi', group: 'pi', stats, capacity: 200,
  }));
  expect(html).toContain('Pi session usage, 25% context used');
  expect(html).toContain('stroke-dashoffset');
  expect(html).not.toContain('Sent');
  expect(html).not.toContain('role="tooltip"');
});

it('uses the reported limit first and distinguishes tiny, unknown and pending readings', () => {
  expect(sessionUsage({ ...stats, contextWindowTokens: 100 }, 200).value).toBe(50);
  expect(sessionUsage({ ...stats, contextUsedTokens: 2800 }, 1e6).fill).toBe('0.3%');
  expect(sessionUsage(stats, 1e6).fill).toBe('<0.1%');
  expect(sessionUsage(stats)).toMatchObject({ value: null, context: '50', capacityLabel: null });
  expect(sessionUsage({ ...stats, contextUsedTokens: 0 }, 200).value).toBeNull();
});

it('retains the plain harness mark without session statistics', () => {
  const html = renderToStaticMarkup(React.createElement(SessionUsage, { harness: 'pi', group: 'pi' }));
  expect(html).toContain('svg');
  expect(html).not.toContain('button');
});

it('shows an abbreviated context limit and input breakdown without the traffic totals', () => {
  const html = renderToStaticMarkup(React.createElement(SessionUsageDetails, {
    stats: { ...stats, contextUsedTokens: 2797 }, capacity: 1048576,
  }));
  expect(html.match(/<dt /g)).toHaveLength(5);
  for (const value of ['Context', 'Tokens', '0.3%', '2,797', '1M', 'Input', 'Cache read', 'Cache write', 'Loaded messages only']) expect(html).toContain(value);
  expect(html).not.toMatch(/Sent|Received|compact/);
});

it.each([
  [1_000_000, '1M'], [1_000_448, '1M'], [1_048_576, '1M'], [524_288, '512K'], [512_000, '512K'],
  [131_072, '128K'], [200_000, '200K'], [2_097_152, '2M'], [512, '512'],
] as const)('formats the context limit %i as %s', (limit, expected) => {
  expect(formatContextLimit(limit)).toBe(expected);
});

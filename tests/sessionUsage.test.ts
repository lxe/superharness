import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { SessionUsage, SessionUsageDetails, sessionUsage } from '../src/renderer/components/SessionUsage';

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
  expect(sessionUsage(stats, 200).sent).toBe(40);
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

it('groups context, traffic, and cache counts without repeating the header or command hint', () => {
  const html = renderToStaticMarkup(React.createElement(SessionUsageDetails, {
    stats: { ...stats, cacheReadTokens: 23821754 }, capacity: 200,
  }));
  expect(html.match(/<dl /g)).toHaveLength(3);
  for (const label of ['Context', 'Tokens', 'Sent', 'Received', 'Input', 'Cache read', 'Cache write']) {
    expect(html).toContain('>' + label + '</dt>');
  }
  expect(html).toContain('Loaded messages only');
  expect(html).toContain('title="23,821,754"');
  expect(html).not.toContain('/compact');
  expect(html).not.toContain('This chat');
});

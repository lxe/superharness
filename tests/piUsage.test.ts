import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PiUsage } from '../src/renderer/components/PiUsage';

it('labels partial Pi totals and uses the model capacity only when known', () => {
  const stats = {
    turnCount: 1, inputTokens: 25, cacheReadTokens: 10, cacheWriteTokens: 5, outputTokens: 10,
    totalTokens: 50, contextUsedTokens: 50, estimatedCostUsd: 0, partial: true,
  };
  const html = renderToStaticMarkup(React.createElement(PiUsage, { stats, capacity: 200 }));
  expect(html).toContain('Loaded tokens · 40 sent · 10 received');
  expect(html).toContain('25%');
  expect(renderToStaticMarkup(React.createElement(PiUsage, { stats }))).not.toContain('%');
});

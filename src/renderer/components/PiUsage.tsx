import React from 'react';
import type { SessionStats } from '../../shared/types';

const count = new Intl.NumberFormat();
const short = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

export function PiUsage({ stats, capacity }: { stats: SessionStats; capacity?: number }) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextUsedTokens: used } = stats;
  const windowSize = stats.contextWindowTokens ?? capacity;
  const sent = inputTokens + cacheReadTokens + cacheWriteTokens;
  const details = [
    `${count.format(inputTokens)} input · ${count.format(cacheReadTokens)} cache read · ${count.format(cacheWriteTokens)} cache write`,
    `${count.format(outputTokens)} output tokens`,
    used ? `Latest call used ${count.format(used)} context tokens` : 'Waiting for the next model call',
    'Send /compact to summarize earlier messages.',
  ].join('\n');

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-1.5 text-xs text-ink-secondary tabular-nums border-b border-line-hairline"
      title={details} aria-label={details} role="group">
      <span>{stats.partial ? 'Loaded tokens' : 'Tokens'} · {short.format(sent)} sent · {short.format(outputTokens)} received</span>
      <span className="flex items-center gap-2">
        {used > 0 && windowSize ? (
          <progress className="h-1 w-14" aria-label="Pi context usage" max={windowSize} value={used} />
        ) : null}
        Context {used > 0 ? short.format(used) : 'pending'}
        {used > 0 && windowSize ? ` / ${short.format(windowSize)} (${Math.round(100 * used / windowSize)}%)` : ''}
      </span>
    </div>
  );
}

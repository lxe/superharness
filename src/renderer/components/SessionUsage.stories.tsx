import type { Meta, StoryObj } from '@storybook/react';
import React from 'react';
import { SessionUsage } from './SessionUsage';

export default { title: 'Domain/SessionUsage', component: SessionUsage } satisfies Meta<typeof SessionUsage>;

/** Hover or focus the logo to see the session's token counts. */
export const SessionTitles: StoryObj = {
  render: () => (
    <div className="bg-surface-canvas min-h-[520px]">
      {([
        ['pi', 'Testing, one, two, three.', 2800, 1000000],
        ['codex', 'Review changes', 92160, 200000],
        ['claude', 'Loaded messages only', 171000, 200000],
        ['pi', 'Waiting after compaction', 0, 128000],
        ['pi', 'Unknown model capacity', 3000, undefined],
      ] as const).map(([group, title, used, capacity]) => (
        <div key={title} className="sh-drag-region h-12 flex items-center gap-2 px-5 border-b border-line-hairline">
          <SessionUsage
            harness={group === 'claude' ? 'claude-cli' : group}
            group={group}
            capacity={capacity}
            stats={{
              contextUsedTokens: used, turnCount: 1, partial: group === 'claude',
              inputTokens: 2169, cacheReadTokens: Math.max(0, used - 2200), cacheWriteTokens: 0,
              outputTokens: 31, totalTokens: Math.max(used, 2200), estimatedCostUsd: 0,
            }}
          />
          <h1 className="text-label font-medium text-ink-primary truncate">{title}</h1>
        </div>
      ))}
    </div>
  ),
};

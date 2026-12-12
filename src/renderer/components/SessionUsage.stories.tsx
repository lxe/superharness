import type { Meta, StoryObj } from '@storybook/react';
import React from 'react';
import { PopoverSurface } from '../ui';
import { SessionUsage, SessionUsageDetails, sessionUsageWidth } from './SessionUsage';

export default { title: 'Domain/SessionUsage', component: SessionUsage } satisfies Meta<typeof SessionUsage>;

/** Hover or focus the logo to see the session's token counts. */
export const SessionTitles: StoryObj = {
  render: () => (
    <div className="bg-surface-canvas min-h-[520px]">
      {([
        ['pi', 'Testing, one, two, three.', 2800, 1000000],
        ['codex', 'Review changes', 92160, 200000],
        ['claude', 'High context usage', 171000, 200000],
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


/** Compare the same card at both ends of the range, without needing a hover target. */
export const TokenDetails: StoryObj = {
  render: () => (
    <div className="flex flex-wrap justify-center gap-6 p-4">
      {[
        { inputTokens: 2766, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 31, contextUsedTokens: 2797, capacity: 1048576 },
        { inputTokens: 871212, cacheReadTokens: 23821754, cacheWriteTokens: 127520, outputTokens: 90516, contextUsedTokens: 458923, capacity: 524288 },
      ].map((sample) => (
        <PopoverSurface key={sample.inputTokens} width="auto" style={{ width: sessionUsageWidth }} className="max-w-full p-4">
          <SessionUsageDetails
            capacity={sample.capacity}
            stats={{
              ...sample,
              totalTokens: sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens + sample.outputTokens,
              estimatedCostUsd: 0,
              turnCount: sample.cacheReadTokens ? 32 : 1,
            }}
          />
        </PopoverSurface>
      ))}
    </div>
  ),
};

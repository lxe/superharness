import { describe, expect, it } from 'vitest';
import { isBrokenOutgoingSegmentMessage } from '../src/main/services/masterEngine';
import type { UnifiedMessage } from '../src/shared/types';

describe('isBrokenOutgoingSegmentMessage', () => {
  it('flags expired subscription / billing replies so harness switches skip failing compaction', () => {
    const msg: UnifiedMessage = {
      id: 'm-a-1',
      role: 'assistant',
      timestamp: Date.now(),
      blocks: [
        {
          type: 'text',
          text: "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing",
        },
      ],
    };
    expect(isBrokenOutgoingSegmentMessage(msg)).toBe(true);
  });

  it('flags messages with an explicit error field', () => {
    const msg: UnifiedMessage = {
      id: 'm-a-2',
      role: 'assistant',
      timestamp: Date.now(),
      blocks: [],
      error: 'Exited with code 1',
    };
    expect(isBrokenOutgoingSegmentMessage(msg)).toBe(true);
  });

  it('allows normal assistant messages to compact as usual', () => {
    const msg: UnifiedMessage = {
      id: 'm-a-3',
      role: 'assistant',
      timestamp: Date.now(),
      blocks: [{ type: 'text', text: 'Found 3 matching threads for Muse Glimmer.' }],
    };
    expect(isBrokenOutgoingSegmentMessage(msg)).toBe(false);
    expect(isBrokenOutgoingSegmentMessage(undefined)).toBe(false);
  });
});

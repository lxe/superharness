import { describe, expect, it } from 'vitest';
import { endInterruptedStreams } from '../src/main/store/configStore';

describe('Master Orchestrator replies cut off by a restart', () => {
  it('stop streaming and say they were interrupted', () => {
    const out = endInterruptedStreams([
      { id: 'a', role: 'assistant', timestamp: 1, blocks: [], streaming: true },
      { id: 'b', role: 'assistant', timestamp: 2, blocks: [] },
    ]);
    expect(out[0]).toMatchObject({ streaming: false, error: expect.stringContaining('Interrupted') });
    expect(out[1].error).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { extractAssistantTurnOutputText } from '../src/renderer/components/CoalescedBlockView';
import type { UnifiedBlock } from '../src/shared/types';

describe('extractAssistantTurnOutputText', () => {
  it('joins all prose text blocks across a multi-step turn and excludes thinking/tool/image traces', () => {
    const blocks: UnifiedBlock[] = [
      { type: 'thinking', text: 'internal reasoning' },
      { type: 'text', text: 'First section of the answer.' },
      { type: 'command', command: 'pytest -q', output: '10 passed' },
      { type: 'tool_call', name: 'read_file', args: '{}', output: 'data' },
      { type: 'image', path: '/tmp/chart.png', name: 'chart.png' },
      { type: 'text', text: '  Final summary & metrics.  ' },
    ];
    expect(extractAssistantTurnOutputText(blocks)).toBe(
      'First section of the answer.\n\nFinal summary & metrics.'
    );
  });

  it('returns empty string for trace-only assistant turns with no visible prose', () => {
    const blocks: UnifiedBlock[] = [
      { type: 'thinking', text: 'only thinking' },
      { type: 'tool_call', name: 'read_file', args: '{}' },
      { type: 'text', text: '   \n\t  ' },
    ];
    expect(extractAssistantTurnOutputText(blocks)).toBe('');
  });
});

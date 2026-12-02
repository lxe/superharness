import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '../src/shared/types';
import { appendStreamDelta, captureStreamTurnBaseline, endingStreamParagraph, resolveVisibleStreamingOverlay } from '../src/renderer/utils/transcriptCache';

const message = (id: string, role: UnifiedMessage['role'], text: string): UnifiedMessage => ({ id, role, timestamp: 1, blocks: [{ type: 'text', text }] });

describe('live text reconciliation across Codex item boundaries', () => {
  it('joins deltas for one item and separates adjacent items even without a tool step', () => {
    const first = appendStreamDelta('First ', 'commentary.', 'item1', 'item1');
    expect(appendStreamDelta(first, 'Second commentary.', 'item1', 'item2')).toBe('First commentary.\n\nSecond commentary.');
    expect(endingStreamParagraph(endingStreamParagraph(first))).toBe('First commentary.\n\n');
  });

  it('does not replay earlier commentary when a steer splits the persisted turn', () => {
    const before = [message('old', 'assistant', 'Previous turn.'), message('u1', 'user', 'Start')];
    const baseline = captureStreamTurnBaseline(before);
    const first = message('a1', 'assistant', 'First commentary.');
    const steer = message('u2', 'user', 'Change direction');
    const second = message('a2', 'assistant', 'Second commentary.');
    const persistedAfterSteer = [...before, first, steer];
    expect(resolveVisibleStreamingOverlay(persistedAfterSteer, baseline, [], 'First commentary.').showText).toBe('');
    const text = appendStreamDelta('First commentary.', 'Second commentary.', 'item1', 'item2');
    expect(resolveVisibleStreamingOverlay(persistedAfterSteer, baseline, [], text).showText).toBe('Second commentary.');
    expect(resolveVisibleStreamingOverlay([...persistedAfterSteer, second], baseline, [], text)).toEqual({ showBlocks: [], showText: '' });
  });

  it('preserves a genuinely repeated new paragraph until the matching second item is saved', () => {
    const before = [message('u1', 'user', 'Start')];
    const baseline = captureStreamTurnBaseline(before);
    const first = message('a1', 'assistant', 'Checking now.');
    const text = appendStreamDelta('Checking now.', 'Checking now.', 'item1', 'item2');
    expect(resolveVisibleStreamingOverlay([...before, first], baseline, [], text).showText).toBe('Checking now.');
    expect(resolveVisibleStreamingOverlay([...before, first, message('a2', 'assistant', 'Checking now.')], baseline, [], text).showText).toBe('');
  });

  it('does not suppress live text merely because it appeared on a pre-stream turn', () => {
    const before = [message('a0', 'assistant', 'Same words.'), message('u1', 'user', 'Again')];
    const baseline = captureStreamTurnBaseline(before);
    expect(resolveVisibleStreamingOverlay(before, baseline, [], 'Same words.').showText).toBe('Same words.');
  });
});

import { describe, expect, it } from 'vitest';
import { formatUpdatedAgo, sessionRowSubtitle } from '../src/renderer/utils/sessionRowText';

describe('desktop thread rows, as on iPhone', () => {
  it('relative times', () => {
    const now = 10_000_000_000;
    expect(formatUpdatedAgo(now - 30_000, now)).toBe('just now');
    expect(formatUpdatedAgo(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatUpdatedAgo(now - 20 * 3_600_000, now)).toBe('20h ago');
    expect(formatUpdatedAgo(now - 3 * 86_400_000, now)).toBe('3d ago');
  });
  it('second line: summary, else latest message, else a preview that adds to the title', () => {
    expect(sessionRowSubtitle({ title: 'T', summary: 'Done: shipped it', lastUserText: 'x', preview: '' })).toEqual({ text: 'shipped it', done: true });
    expect(sessionRowSubtitle({ title: 'T', summary: '', lastUserText: 'fix  the\nbug', preview: '' })).toEqual({ text: 'fix the bug', done: false });
    expect(sessionRowSubtitle({ title: 'Fix the bug', preview: 'Fix the bug' } as never)).toBeNull();
  });
});

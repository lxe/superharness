import { describe, expect, it } from 'vitest';
import { isStickyHeaderOverlapping } from '../src/renderer/ui/ListRow';

describe('isStickyHeaderOverlapping', () => {
  const rootRect = { top: 48 };

  it('returns false when scrolled to the top even if the first header sits flush at y=0', () => {
    expect(
      isStickyHeaderOverlapping(
        0,
        { top: 48, bottom: 84 },
        rootRect,
        { top: 86, height: 200 }
      )
    ).toBe(false);
  });

  it('returns true once scrolling pushes content underneath the stuck header', () => {
    expect(
      isStickyHeaderOverlapping(
        12,
        { top: 48, bottom: 84 },
        rootRect,
        { top: 74, height: 200 }
      )
    ).toBe(true);
  });

  it('returns false for a lower header that has not yet reached the top edge', () => {
    expect(
      isStickyHeaderOverlapping(
        40,
        { top: 180, bottom: 216 },
        rootRect,
        { top: 218, height: 200 }
      )
    ).toBe(false);
  });

  it('returns false for a collapsed section with no visible content underneath', () => {
    expect(
      isStickyHeaderOverlapping(
        60,
        { top: 48, bottom: 84 },
        rootRect,
        null
      )
    ).toBe(false);
  });

  it('returns false once a previous header has been pushed completely above the scroll box', () => {
    expect(
      isStickyHeaderOverlapping(
        300,
        { top: 10, bottom: 46 },
        rootRect,
        { top: -100, height: 200 }
      )
    ).toBe(false);
  });
});

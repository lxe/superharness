import { describe, expect, it } from 'vitest';
import { computeContextMenuPosition } from '../src/renderer/components/SidebarContextMenu';

describe('computeContextMenuPosition', () => {
  it('opens downward when there is enough room below the click', () => {
    const pos = computeContextMenuPosition(120, 100, 224, 380, 1280, 900);
    expect(pos).toEqual({ left: 120, top: 100 });
  });

  it('flips upward above the click when opening downward would clip the bottom edge', () => {
    // Clicking near the bottom of an 800px window with a 390px tall menu (e.g. Kill tmux & Archive)
    const pos = computeContextMenuPosition(120, 740, 224, 390, 1280, 800);
    expect(pos.top).toBe(350); // 740 - 390 = 350, bottom = 740 <= 788
    expect(pos.top + 390).toBeLessThanOrEqual(800 - 12);
    expect(pos.top).toBeGreaterThanOrEqual(12);
  });

  it('clamps cleanly inside the viewport when the click is mid-screen and taller than half-height', () => {
    // Menu 420px tall clicked at y=380 in a 700px window: downward overflows (800 > 688),
    // upward would go negative (380 - 420 = -40) -> clamps to margin=12 so full menu fits.
    const pos = computeContextMenuPosition(120, 380, 224, 420, 1280, 700);
    expect(pos.top).toBe(12);
    expect(pos.top + 420).toBeLessThanOrEqual(700 - 12);
  });

  it('flips left when near the right edge of the window', () => {
    const pos = computeContextMenuPosition(1220, 100, 224, 240, 1280, 800);
    expect(pos.left).toBe(996); // 1220 - 224
    expect(pos.left + 224).toBeLessThanOrEqual(1280 - 12);
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HARNESS_ORDER,
  groupSessionsForSidebar,
  moveHarness,
  normalizeHarnessOrder,
} from '../src/renderer/utils/sidebarGrouping';
import type { UnifiedSession } from '../src/shared/types';

describe('harness order', () => {
  it('completes a saved order and ignores junk', () => {
    expect(normalizeHarnessOrder(undefined)).toEqual(DEFAULT_HARNESS_ORDER);
    expect(normalizeHarnessOrder(['claude', 'bogus', 'claude', 'codex'])).toEqual(['claude', 'codex', 'antigravity', 'muse', 'pi', 'opencode', 'grok']);
  });
  it('moves a dragged harness onto the target position', () => {
    expect(moveHarness([], 'muse', 'antigravity')).toEqual(['muse', 'antigravity', 'codex', 'claude', 'pi', 'opencode', 'grok']);
    expect(moveHarness(['antigravity', 'codex', 'claude', 'muse'], 'antigravity', 'claude')).toEqual(['codex', 'claude', 'antigravity', 'muse', 'pi', 'opencode', 'grok']);
    expect(moveHarness(['codex'], 'codex', 'codex')).toEqual(['codex', 'antigravity', 'claude', 'muse', 'pi', 'opencode', 'grok']);
  });
  it('appends Pi to an order saved before Pi existed, and lets it be dragged', () => {
    expect(normalizeHarnessOrder(['muse', 'claude', 'codex', 'antigravity'])).toEqual(['muse', 'claude', 'codex', 'antigravity', 'pi', 'opencode', 'grok']);
    expect(moveHarness(['muse', 'claude', 'codex', 'antigravity'], 'pi', 'muse')).toEqual(['pi', 'muse', 'claude', 'codex', 'antigravity', 'opencode', 'grok']);
  });
  it('appends Grok to an order saved before Grok existed', () => {
    expect(normalizeHarnessOrder(['pi', 'muse', 'claude', 'codex', 'antigravity', 'opencode'])).toEqual(['pi', 'muse', 'claude', 'codex', 'antigravity', 'opencode', 'grok']);
  });
  it('orders the All view harness sections by the saved order', () => {
    const s = (id: string, g: string) =>
      ({ id, harnessGroup: g, harness: g, updatedAt: 1, tags: [], title: id }) as unknown as UnifiedSession;
    const sessions = [s('a', 'antigravity'), s('b', 'codex'), s('c', 'claude'), s('d', 'muse')];
    const groups = groupSessionsForSidebar(sessions, 'native', [], 'all', ['muse', 'claude']);
    expect(groups.map((g) => g.id)).toEqual(['harness:muse', 'harness:claude', 'harness:antigravity', 'harness:codex']);
  });
});

import { balancedGaugeColumns } from '../src/renderer/ui/SegmentedControl';
describe('harness dock grid', () => {
  it('keeps one row when everything fits, else balances the rows', () => {
    expect(balancedGaugeColumns(7, 7 * 48, 44, 4)).toBe(7);
    // The real dock: 38px cells. Default 312px sidebar (292 inside) keeps one row; the 240px
    // minimum (220 inside) stacks 4 + 3.
    expect(balancedGaugeColumns(7, 292, 38, 4)).toBe(7);
    expect(balancedGaugeColumns(7, 220, 38, 4)).toBe(4);
    expect(balancedGaugeColumns(7, 6 * 48, 44, 4)).toBe(4); // 4 + 3, not 6 + 1
    expect(balancedGaugeColumns(7, 4 * 48, 44, 4)).toBe(4);
    expect(balancedGaugeColumns(7, 3 * 48, 44, 4)).toBe(3); // 3 + 3 + 1 → 3 columns
    expect(balancedGaugeColumns(5, 4 * 48, 44, 4)).toBe(3); // 3 + 2
  });
});

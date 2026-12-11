import { describe, expect, it } from 'vitest';
import {
  canStepSessionHistory,
  createSessionHistory,
  pushSessionHistory,
  stepSessionHistory,
} from '../src/renderer/utils/navigationHistory';

describe('session navigation history (back / forward)', () => {
  it('pushes visits, steps back and forward, and truncates forward history on new branch', () => {
    let h = createSessionHistory('s1');
    expect(canStepSessionHistory(h, 'back')).toBe(false);
    expect(canStepSessionHistory(h, 'forward')).toBe(false);

    h = pushSessionHistory(h, 's2');
    h = pushSessionHistory(h, 's2'); // duplicate ignored
    h = pushSessionHistory(h, 's3');
    expect(h).toEqual({ stack: ['s1', 's2', 's3'], index: 2 });

    const back1 = stepSessionHistory(h, 'back');
    expect(back1?.targetId).toBe('s2');
    h = back1!.nextState;
    expect(canStepSessionHistory(h, 'back')).toBe(true);
    expect(canStepSessionHistory(h, 'forward')).toBe(true);

    const back2 = stepSessionHistory(h, 'back');
    expect(back2?.targetId).toBe('s1');
    h = back2!.nextState;
    expect(canStepSessionHistory(h, 'back')).toBe(false);

    const fwd1 = stepSessionHistory(h, 'forward');
    expect(fwd1?.targetId).toBe('s2');
    h = fwd1!.nextState;

    // Navigating to a brand-new chat drops 's3' from forward stack
    h = pushSessionHistory(h, 's4');
    expect(h).toEqual({ stack: ['s1', 's2', 's4'], index: 2 });
    expect(canStepSessionHistory(h, 'forward')).toBe(false);
  });

  it('skips removed sessions or discarded drafts when stepping back or forward', () => {
    let h = createSessionHistory('s1');
    h = pushSessionHistory(h, 'draft:1');
    h = pushSessionHistory(h, 's2');

    const alive = new Set(['s1', 's2']);
    const back = stepSessionHistory(h, 'back', (id) => alive.has(id));
    expect(back?.targetId).toBe('s1');
    h = back!.nextState;

    const fwd = stepSessionHistory(h, 'forward', (id) => alive.has(id));
    expect(fwd?.targetId).toBe('s2');
  });

  it('caps history length at maxEntries', () => {
    let h = createSessionHistory('s0');
    for (let i = 1; i <= 10; i++) {
      h = pushSessionHistory(h, `s${i}`, 5);
    }
    expect(h.stack).toEqual(['s6', 's7', 's8', 's9', 's10']);
    expect(h.index).toBe(4);
  });
});

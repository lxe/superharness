import { describe, expect, it } from 'vitest';
import {
  canStepPreviewHistory,
  canStepSessionHistory,
  createPreviewHistory,
  createSessionHistory,
  pushPreviewHistory,
  pushSessionHistory,
  resolveBackForwardScope,
  stepPreviewHistory,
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

describe('preview browser history and back/forward scoping', () => {
  it('tracks file/folder visits with back/forward stepping and branch truncation', () => {
    let h = createPreviewHistory({ path: '/repo/v009' });
    expect(canStepPreviewHistory(h, 'back')).toBe(false);
    expect(canStepPreviewHistory(h, 'forward')).toBe(false);

    h = pushPreviewHistory(h, { path: '/repo/v009/README.md' });
    h = pushPreviewHistory(h, { path: '/repo/v009/README.md' }); // duplicate ignored
    h = pushPreviewHistory(h, { path: '/repo/v009/chart.html' });
    expect(h.stack.map((e) => e.path)).toEqual([
      '/repo/v009',
      '/repo/v009/README.md',
      '/repo/v009/chart.html',
    ]);

    const b1 = stepPreviewHistory(h, 'back');
    expect(b1?.target.path).toBe('/repo/v009/README.md');
    h = b1!.nextState;
    expect(canStepPreviewHistory(h, 'back')).toBe(true);
    expect(canStepPreviewHistory(h, 'forward')).toBe(true);

    const b2 = stepPreviewHistory(h, 'back');
    expect(b2?.target.path).toBe('/repo/v009');
    h = b2!.nextState;
    expect(canStepPreviewHistory(h, 'back')).toBe(false);
    expect(stepPreviewHistory(h, 'back')).toBeNull();

    const f1 = stepPreviewHistory(h, 'forward');
    expect(f1?.target.path).toBe('/repo/v009/README.md');
    h = f1!.nextState;

    // Opening a new file drops forward branch
    h = pushPreviewHistory(h, { path: '/repo/v009/chart.svg' });
    expect(h.stack.map((e) => e.path)).toEqual([
      '/repo/v009',
      '/repo/v009/README.md',
      '/repo/v009/chart.svg',
    ]);
    expect(canStepPreviewHistory(h, 'forward')).toBe(false);
  });

  it('routes Back/Forward exclusively to preview browser when focused or hovered on it', () => {
    // Closed preview always routes to session
    expect(
      resolveBackForwardScope({
        previewOpen: false,
        source: 'ipc',
        activeElementInPreview: true,
        pointerInPreview: true,
      })
    ).toBe('session');

    // Mouse Back/Forward over preview browser stays in preview
    expect(
      resolveBackForwardScope({
        previewOpen: true,
        source: 'mouse',
        targetInPreview: true,
      })
    ).toBe('preview');

    // Mouse Back/Forward over chat pane switches sessions
    expect(
      resolveBackForwardScope({
        previewOpen: true,
        source: 'mouse',
        targetInPreview: false,
        activeElementInPreview: true,
      })
    ).toBe('session');

    // Keyboard Back/Forward while focused in preview (including iframe) stays in preview
    expect(
      resolveBackForwardScope({
        previewOpen: true,
        source: 'keyboard',
        targetInPreview: false,
        activeElementInPreview: true,
      })
    ).toBe('preview');

    // OS app-command / swipe IPC while focused or hovering over preview stays in preview
    expect(
      resolveBackForwardScope({
        previewOpen: true,
        source: 'ipc',
        activeElementInPreview: false,
        pointerInPreview: true,
      })
    ).toBe('preview');

    expect(
      resolveBackForwardScope({
        previewOpen: true,
        source: 'ipc',
        activeElementInPreview: false,
        pointerInPreview: false,
      })
    ).toBe('session');
  });
});

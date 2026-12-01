import { describe, expect, it } from 'vitest';
import {
  isEditableElement,
  isSelectAllKeyEvent,
  resolveSelectAllScope,
} from '../src/renderer/utils/scopedSelectAll';

function makeFakeElement(opts: {
  tagName?: string;
  scope?: HTMLElement | null;
  scopeRootChild?: HTMLElement | null;
  isContentEditable?: boolean;
}) {
  const el = {
    nodeType: 1,
    tagName: opts.tagName ?? 'DIV',
    isContentEditable: Boolean(opts.isContentEditable),
    closest(selector: string) {
      if (selector === '[data-select-scope]') return opts.scope ?? null;
      if (selector === '[data-select-scope-root]') {
        return opts.scopeRootChild
          ? { querySelector: (s: string) => (s === '[data-select-scope]' ? opts.scopeRootChild : null) }
          : null;
      }
      return null;
    },
  };
  return el as unknown as HTMLElement;
}

describe('scopedSelectAll', () => {
  it('matches Ctrl+A and Cmd+A without Alt/Shift modifiers', () => {
    expect(isSelectAllKeyEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'a' })).toBe(true);
    expect(isSelectAllKeyEvent({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'A' })).toBe(true);
    expect(isSelectAllKeyEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: 'A' })).toBe(false);
    expect(isSelectAllKeyEvent({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: 'a' })).toBe(false);
    expect(isSelectAllKeyEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'c' })).toBe(false);
  });

  it('defers to native Select All when focus is in an input, textarea, or contenteditable', () => {
    const previewScope = makeFakeElement({});
    const textarea = makeFakeElement({ tagName: 'TEXTAREA', scope: previewScope });
    const input = makeFakeElement({ tagName: 'INPUT', scope: previewScope });
    const editable = makeFakeElement({ isContentEditable: true, scope: previewScope });

    expect(isEditableElement(textarea)).toBe(true);
    expect(resolveSelectAllScope(textarea, null)).toBeNull();
    expect(resolveSelectAllScope(input, null)).toBeNull();
    expect(resolveSelectAllScope(editable, null)).toBeNull();
  });

  it('resolves the viewer scope from direct focus, outer root focus, or text selection anchor', () => {
    const previewBody = makeFakeElement({});
    const directChild = makeFakeElement({ scope: previewBody });
    const drawerAside = makeFakeElement({ scopeRootChild: previewBody });
    const textNodeInPreview = { nodeType: 3, parentElement: directChild } as unknown as Node;
    const bodyEl = makeFakeElement({ tagName: 'BODY' });

    expect(resolveSelectAllScope(directChild, null)).toBe(previewBody);
    expect(resolveSelectAllScope(drawerAside, null)).toBe(previewBody);
    expect(resolveSelectAllScope(bodyEl, textNodeInPreview)).toBe(previewBody);
    expect(resolveSelectAllScope(bodyEl, null)).toBeNull();
  });
});

export type HistoryDirection = 'back' | 'forward';

export interface SessionHistoryState {
  stack: string[];
  index: number;
}

const MAX_HISTORY_ENTRIES = 100;

export function createSessionHistory(initialId?: string): SessionHistoryState {
  const trimmed = initialId?.trim();
  return trimmed ? { stack: [trimmed], index: 0 } : { stack: [], index: -1 };
}

/**
 * Records a new navigation visit. Drops any forward entries after `index`,
 * ignores duplicate consecutive visits to the current entry, and caps stack length.
 */
export function pushSessionHistory(
  state: SessionHistoryState,
  sessionId: string,
  maxEntries = MAX_HISTORY_ENTRIES
): SessionHistoryState {
  const id = sessionId.trim();
  if (!id) return state;
  if (state.index >= 0 && state.stack[state.index] === id) return state;

  const base = state.index >= 0 ? state.stack.slice(0, state.index + 1) : [];
  base.push(id);
  const overflow = Math.max(0, base.length - maxEntries);
  const nextStack = overflow > 0 ? base.slice(overflow) : base;
  return { stack: nextStack, index: nextStack.length - 1 };
}

/**
 * Finds the nearest valid session in the requested direction (`back` or `forward`),
 * skipping any IDs that no longer exist (e.g. discarded drafts or removed sessions).
 */
export function findHistoryTargetIndex(
  state: SessionHistoryState,
  direction: HistoryDirection,
  isValid: (id: string) => boolean = () => true
): number {
  const delta = direction === 'back' ? -1 : 1;
  const currentId = state.index >= 0 ? state.stack[state.index] : undefined;
  let i = state.index + delta;
  while (i >= 0 && i < state.stack.length) {
    const candidate = state.stack[i];
    if (candidate !== currentId && isValid(candidate)) {
      return i;
    }
    i += delta;
  }
  return -1;
}

export function canStepSessionHistory(
  state: SessionHistoryState,
  direction: HistoryDirection,
  isValid: (id: string) => boolean = () => true
): boolean {
  return findHistoryTargetIndex(state, direction, isValid) !== -1;
}

export function stepSessionHistory(
  state: SessionHistoryState,
  direction: HistoryDirection,
  isValid: (id: string) => boolean = () => true
): { nextState: SessionHistoryState; targetId: string } | null {
  const nextIndex = findHistoryTargetIndex(state, direction, isValid);
  if (nextIndex === -1) return null;
  return {
    nextState: { stack: state.stack, index: nextIndex },
    targetId: state.stack[nextIndex],
  };
}

export interface PreviewHistoryEntry {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface PreviewHistoryState {
  stack: PreviewHistoryEntry[];
  index: number;
}

function isSamePreviewEntry(a: PreviewHistoryEntry | undefined, b: PreviewHistoryEntry): boolean {
  if (!a) return false;
  return a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine;
}

export function createPreviewHistory(initial?: PreviewHistoryEntry): PreviewHistoryState {
  if (!initial?.path?.trim()) return { stack: [], index: -1 };
  return { stack: [{ ...initial, path: initial.path.trim() }], index: 0 };
}

export function pushPreviewHistory(
  state: PreviewHistoryState,
  entry: PreviewHistoryEntry,
  maxEntries = MAX_HISTORY_ENTRIES
): PreviewHistoryState {
  const trimmedPath = entry.path.trim();
  if (!trimmedPath) return state;
  const normalized: PreviewHistoryEntry = {
    path: trimmedPath,
    startLine: entry.startLine,
    endLine: entry.endLine,
  };
  if (state.index >= 0 && isSamePreviewEntry(state.stack[state.index], normalized)) {
    return state;
  }
  const base = state.index >= 0 ? state.stack.slice(0, state.index + 1) : [];
  base.push(normalized);
  const overflow = Math.max(0, base.length - maxEntries);
  const nextStack = overflow > 0 ? base.slice(overflow) : base;
  return { stack: nextStack, index: nextStack.length - 1 };
}

export function canStepPreviewHistory(
  state: PreviewHistoryState,
  direction: HistoryDirection
): boolean {
  const nextIndex = state.index + (direction === 'back' ? -1 : 1);
  return nextIndex >= 0 && nextIndex < state.stack.length;
}

export function stepPreviewHistory(
  state: PreviewHistoryState,
  direction: HistoryDirection
): { nextState: PreviewHistoryState; target: PreviewHistoryEntry } | null {
  const nextIndex = state.index + (direction === 'back' ? -1 : 1);
  if (nextIndex < 0 || nextIndex >= state.stack.length) return null;
  return {
    nextState: { stack: state.stack, index: nextIndex },
    target: state.stack[nextIndex],
  };
}

export const PREVIEW_BROWSER_SELECTOR = '[data-preview-browser="true"]';

/**
 * Returns true if the given DOM target (element or text node) sits inside the
 * File/HTML Preview browser drawer.
 */
export function isTargetInPreviewBrowser(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const node = target as { nodeType?: number; closest?: (s: string) => Element | null; parentElement?: Element | null };
  if (typeof node.closest === 'function') {
    return Boolean(node.closest(PREVIEW_BROWSER_SELECTOR));
  }
  if (node.parentElement && typeof node.parentElement.closest === 'function') {
    return Boolean(node.parentElement.closest(PREVIEW_BROWSER_SELECTOR));
  }
  return false;
}

export type BackForwardScope = 'preview' | 'session';

/**
 * Decides whether a Back/Forward trigger should navigate the File/HTML Preview
 * browser or the chat session history. When the preview browser is open and
 * targeted/focused (or hovered for OS/IPC events without a DOM target), it
 * exclusively captures Back/Forward so chat history never switches underneath.
 */
export function resolveBackForwardScope(opts: {
  previewOpen: boolean;
  source: 'mouse' | 'keyboard' | 'ipc';
  targetInPreview?: boolean;
  activeElementInPreview?: boolean;
  pointerInPreview?: boolean;
}): BackForwardScope {
  if (!opts.previewOpen) return 'session';
  if (opts.source === 'mouse') {
    return opts.targetInPreview ? 'preview' : 'session';
  }
  if (opts.source === 'keyboard') {
    return opts.targetInPreview || opts.activeElementInPreview ? 'preview' : 'session';
  }
  // OS app-command / trackpad swipe / before-input-event IPC (no DOM target):
  return opts.activeElementInPreview || opts.pointerInPreview ? 'preview' : 'session';
}

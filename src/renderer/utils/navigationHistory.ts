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

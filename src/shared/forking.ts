import type { UnifiedSession } from './types';

/** Harnesses with a native fork Superharness can drive (Antigravity has none). */
const FORKABLE = new Set(['claude', 'codex', 'muse', 'pi', 'opencode', 'grok']);

/**
 * Whether Superharness can fork this session with its harness's own fork. Shared by the host
 * (which refuses otherwise) and the desktop menu (which hides the item); the phone gets the
 * answer as `canFork` on each session.
 */
export function canForkSession(s: Pick<UnifiedSession, 'harnessGroup' | 'tags' | 'isSubagent' | 'isRemote' | 'hostAddress'>): boolean {
  if (!FORKABLE.has(s.harnessGroup)) return false;
  if (s.isSubagent) return false;
  // Sessions that live on another machine (SSH remote hosts) are forked there, not here.
  if (s.tags?.includes('remote-host') || s.hostAddress) return false;
  return true;
}

import type { UnifiedSession } from './types';

/** Harnesses with a native fork Superharness can drive (Antigravity has none). */
const FORKABLE = new Set(['claude', 'codex', 'muse', 'pi', 'opencode', 'grok']);
/** An ACP session whose agent advertised `session/fork` (set by the ACP driver). */
const ACP_FORK_TAG = 'acp-fork';

/**
 * Whether Superharness can fork this session with its harness's own fork. Shared by the host
 * (which refuses otherwise) and the desktop menu (which hides the item); the phone gets the
 * answer as `canFork` on each session.
 */
export function canForkSession(s: Pick<UnifiedSession, 'harnessGroup' | 'tags' | 'isSubagent' | 'isRemote' | 'hostAddress'>): boolean {
  if (s.harnessGroup === 'acp') return Boolean(s.tags?.includes(ACP_FORK_TAG));
  if (!FORKABLE.has(s.harnessGroup)) return false;
  if (s.isSubagent) return false;
  // Sessions on another machine (SSH remote hosts) are forked there, not here; Codex is the
  // exception: Superharness talks to that machine's own Codex service, which forks it there.
  if ((s.tags?.includes('remote-host') || s.hostAddress) && s.harnessGroup !== 'codex') return false;
  return true;
}

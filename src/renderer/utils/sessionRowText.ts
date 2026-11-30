import type { UnifiedSession } from '../../shared/types';

/**
 * A sidebar row's age, compact: "now" under 10 minutes, else "18m", "21h", "3d", "2mo" shown
 * after a small clock (`clock: true`) in place of the word "ago".
 */
export function formatRowAge(updatedAtMs: number, nowMs = Date.now()): { text: string; clock: boolean } {
  const mins = Math.max(0, Math.floor((nowMs - updatedAtMs) / 60_000));
  if (mins < 10) return { text: 'now', clock: false };
  if (mins < 60) return { text: `${mins}m`, clock: true };
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return { text: `${hrs}h`, clock: true };
  const days = Math.floor(hrs / 24);
  if (days < 30) return { text: `${days}d`, clock: true };
  return { text: `${Math.floor(days / 30)}mo`, clock: true };
}

/** Relative age as the iPhone list shows it: "just now", "5m ago", "3h ago", "2d ago". */
export function formatUpdatedAgo(updatedAtMs: number, nowMs = Date.now()): string {
  const sec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (sec < 60) return 'just now';
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
const norm = (t: string) => oneLine(t).toLowerCase().replace(/[^a-z0-9 ]/g, '');

/**
 * A row's second line, the same rule as the iPhone list: the host's one-line summary, else the
 * start of the person's latest message, else the preview when it says more than the title.
 * `done` marks a summary that starts with "Done:" (the iPhone shows a check mark).
 */
export function sessionRowSubtitle(
  s: Pick<UnifiedSession, 'summary' | 'lastUserText' | 'preview' | 'title'>
): { text: string; done: boolean } | null {
  const summary = s.summary ? oneLine(s.summary) : '';
  if (summary) {
    const done = /^done:\s*/i.test(summary);
    return { text: done ? summary.replace(/^done:\s*/i, '') : summary, done };
  }
  const last = s.lastUserText ? oneLine(s.lastUserText) : '';
  if (last) return { text: last, done: false };
  const preview = s.preview ? oneLine(s.preview) : '';
  if (!preview) return null;
  const np = norm(preview);
  const nt = norm(s.title);
  if (!np || np === nt || nt.startsWith(np)) return null;
  if (np.startsWith(nt) && !np.slice(nt.length).trim()) return null;
  return { text: preview, done: false };
}

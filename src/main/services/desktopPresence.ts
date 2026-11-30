/**
 * Whether someone is using this computer right now, for holding phone pushes while they are
 * ("Quiet phone while I'm here"). Input in the Superharness window counts (the renderer
 * reports it, throttled), and so does focusing the window. Where the OS reports system-wide
 * idle time (macOS, Windows, X11) activity in other apps counts too; Wayland compositors do
 * not expose it to Electron (it always reads 0), so there only Superharness activity counts.
 */
export const PRESENCE_IDLE_MS = 2 * 60_000;

export class DesktopPresence {
  private lastActivityAt = 0;

  constructor(
    private readonly opts: {
      idleMs?: number;
      /** Seconds since the last input anywhere on the system, or null where unknown. */
      systemIdleSeconds?: () => number | null;
    } = {}
  ) {}

  noteActivity(at = Date.now()): void {
    if (at > this.lastActivityAt) this.lastActivityAt = at;
  }

  isActive(now = Date.now()): boolean {
    const idleMs = this.opts.idleMs ?? PRESENCE_IDLE_MS;
    if (now - this.lastActivityAt < idleMs) return true;
    const sys = this.opts.systemIdleSeconds?.();
    return typeof sys === 'number' && sys * 1000 < idleMs;
  }
}

/** System idle time is only trustworthy off Wayland. */
export function systemIdleSupported(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  if (platform !== 'linux') return true;
  return !(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland');
}

import crypto from 'node:crypto';
import os from 'node:os';
import type {
  MobileApiSettings,
  MobileTransport,
  PairedDevice,
  PairingEvent,
  SuperHarnessSettings,
  SuperHarnessState,
} from '../../shared/types';

export type { PairingEvent };

/**
 * Phone pairing: the desktop shows a one-time 6-digit code (and a QR code carrying it); a phone
 * that POSTs the code to /api/pair gets its own Bearer token. Only a sha256 of each token is
 * stored (settings.mobileApi.pairedDevices). Codes and tokens are never logged.
 */

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const PAIRING_MAX_WRONG_ATTEMPTS = 5;
/** Per-address limit on POST /api/pair, independent of the code's own attempt counter. */
export const PAIRING_RATE_LIMIT = { windowMs: 60_000, max: 10 };
const LAST_SEEN_THROTTLE_MS = 2 * 60 * 1000;
/** lastSeenWritten key for the legacy token (device ids are hex, so this can't collide). */
const LEGACY_KEY = '<legacy>';

interface StoreLike {
  getState(): SuperHarnessState;
  updateSettings(patch: Partial<SuperHarnessSettings>): SuperHarnessState;
}

export interface PairingCode {
  code: string;
  expiresAt: number;
}

export type PairAttemptResult =
  | {
      status: 200;
      body: {
        ok: true;
        token: string;
        hostId: string;
        hostName: string;
        transport?: MobileTransport;
      };
    }
  | { status: 401 | 429 | 400; body: { ok: false; error: string } };

export type AuthResult = { kind: 'legacy' } | { kind: 'device'; deviceId: string };

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function desktopName(): string {
  const h = os.hostname().replace(/\.local$/, '');
  return h || 'Desktop';
}

export interface PairingServiceOptions {
  now?: () => number;
  hostName?: () => string;
  version?: string;
  onEvent?: (ev: PairingEvent) => void;
  /** Called after a device is revoked, so open connections and push keys can be dropped. */
  onRevoke?: (deviceId: string) => void;
  /** Called after the legacy shared token is retired, so its push registrations can be dropped. */
  onLegacyTokenRetired?: () => void;
}

/** The 401 body a phone gets when it still sends the retired shared token. */
export const LEGACY_TOKEN_RETIRED = {
  error: 'legacy_token_retired',
  message:
    'This desktop no longer accepts the shared phone token. Pair this phone again: open Settings → Mobile on the desktop and scan the pairing code.',
} as const;

export class PairingService {
  private active: (PairingCode & { wrongAttempts: number }) | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private attemptsByAddress = new Map<string, number[]>();
  private lastSeenWritten = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private readonly store: StoreLike,
    private readonly opts: PairingServiceOptions = {}
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** The name phones show: settings.mobileApi.hostName, else the computer's name. */
  get hostName(): string {
    return this.mobile()?.hostName?.trim() || this.opts.hostName?.() || desktopName();
  }

  get version(): string {
    return this.opts.version ?? '';
  }

  private mobile(): MobileApiSettings | undefined {
    return this.store.getState().settings.mobileApi;
  }

  /** The stable host id (created and saved on first use). */
  hostId(): string {
    const mobile = this.mobile();
    if (mobile?.hostId) return mobile.hostId;
    const hostId = crypto.randomBytes(8).toString('hex');
    this.updateMobile({ hostId });
    return hostId;
  }

  private updateMobile(patch: Partial<MobileApiSettings>): void {
    const cur = this.mobile();
    this.store.updateSettings({
      mobileApi: {
        enabled: cur?.enabled ?? false,
        bindHost: cur?.bindHost ?? '0.0.0.0',
        port: cur?.port ?? 47890,
        ...cur,
        ...patch,
      },
    });
  }

  pairingOpen(): boolean {
    this.expireIfDue();
    return this.active !== null;
  }

  /** Starts (or restarts) pairing with a fresh one-time code. */
  open(): PairingCode {
    this.clearActive();
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = this.now() + PAIRING_CODE_TTL_MS;
    this.active = { code, expiresAt, wrongAttempts: 0 };
    this.expiryTimer = setTimeout(() => this.expireIfDue(), PAIRING_CODE_TTL_MS + 50);
    this.expiryTimer.unref?.();
    return { code, expiresAt };
  }

  close(reason: 'cancelled' | 'paired' | 'expired' | 'too_many_attempts' = 'cancelled'): void {
    const wasOpen = this.active !== null;
    this.clearActive();
    if (wasOpen) this.opts.onEvent?.({ type: 'closed', reason });
  }

  private clearActive(): void {
    this.active = null;
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private expireIfDue(): void {
    if (this.active && this.now() >= this.active.expiresAt) this.close('expired');
  }

  private rateLimited(address: string): boolean {
    const t = this.now();
    const recent = (this.attemptsByAddress.get(address) ?? []).filter(
      (at) => t - at < PAIRING_RATE_LIMIT.windowMs
    );
    recent.push(t);
    this.attemptsByAddress.set(address, recent);
    if (this.attemptsByAddress.size > 1000) {
      for (const [k, v] of this.attemptsByAddress) {
        if (v.every((at) => t - at >= PAIRING_RATE_LIMIT.windowMs)) this.attemptsByAddress.delete(k);
      }
    }
    return recent.length > PAIRING_RATE_LIMIT.max;
  }

  /** Handles POST /api/pair. */
  attempt(
    body: { code?: unknown; deviceName?: unknown; deviceId?: unknown },
    address: string,
    transport?: MobileTransport
  ): PairAttemptResult {
    if (this.rateLimited(address)) {
      return { status: 429, body: { ok: false, error: 'Too many attempts. Wait a minute and try again.' } };
    }
    this.expireIfDue();
    const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '') : '';
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 80) : '';
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 128) : '';
    if (!/^\d{6}$/.test(code) || !deviceId) {
      return { status: 400, body: { ok: false, error: 'Send a 6-digit code, deviceName and deviceId.' } };
    }
    const active = this.active;
    if (!active) {
      return {
        status: 401,
        body: { ok: false, error: 'Pairing isn’t open. Choose “Pair a phone” on the desktop for a new code.' },
      };
    }
    if (!safeEqual(code, active.code)) {
      active.wrongAttempts += 1;
      if (active.wrongAttempts >= PAIRING_MAX_WRONG_ATTEMPTS) {
        this.close('too_many_attempts');
        return {
          status: 401,
          body: { ok: false, error: 'Too many wrong codes. Start pairing again on the desktop.' },
        };
      }
      return { status: 401, body: { ok: false, error: 'Wrong code.' } };
    }

    // One-time: the code is spent as soon as it pairs a device.
    this.clearActive();
    const token = crypto.randomBytes(32).toString('hex');
    const now = this.now();
    const resolvedTransport: MobileTransport = transport ?? 'tailcat';
    const device: PairedDevice = {
      id: deviceId,
      name: deviceName || 'iPhone',
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeenAt: now,
      transport: resolvedTransport,
    };
    const hostId = this.hostId();
    const others = (this.mobile()?.pairedDevices ?? []).filter((d) => d.id !== deviceId);
    const replaced = others.length !== (this.mobile()?.pairedDevices ?? []).length;
    if (replaced) this.opts.onRevoke?.(deviceId);
    this.updateMobile({ pairedDevices: [...others, device] });
    this.lastSeenWritten.set(deviceId, now);
    this.opts.onEvent?.({
      type: 'paired',
      device: { id: device.id, name: device.name, transport: resolvedTransport },
    });
    this.opts.onEvent?.({ type: 'closed', reason: 'paired' });
    return {
      status: 200,
      body: { ok: true, token, hostId, hostName: this.hostName, transport: resolvedTransport },
    };
  }

  /**
   * Checks a Bearer token against the legacy shared token and every paired device. Updates the
   * device's lastSeenAt (at most every two minutes, so requests don't rewrite settings) and updates
   * its active transport immediately whenever the phone switches between Tailscale, Tailcat, and LAN.
   */
  authenticate(
    bearer: string,
    transport?: MobileTransport
  ): AuthResult | null {
    if (!bearer) return null;
    const mobile = this.mobile();
    const hash = hashToken(bearer);
    const verifier = mobile?.legacyTokenHash ?? (mobile?.token ? hashToken(mobile.token) : undefined);
    if (!mobile?.retiredLegacyTokenHash && verifier && safeEqual(hash, verifier)) {
      const t = this.now();
      const last = this.lastSeenWritten.get(LEGACY_KEY) ?? this.mobile()?.legacyTokenLastUsedAt ?? 0;
      if (t - last >= LAST_SEEN_THROTTLE_MS) {
        this.lastSeenWritten.set(LEGACY_KEY, t);
        this.updateMobile({ legacyTokenLastUsedAt: t });
      }
      return { kind: 'legacy' };
    }
    const devices = mobile?.pairedDevices ?? [];
    const device = devices.find((d) => safeEqual(d.tokenHash, hash));
    if (!device) return null;
    const t = this.now();
    const last = this.lastSeenWritten.get(device.id) ?? device.lastSeenAt ?? 0;
    const transportChanged = Boolean(transport && device.transport !== transport);
    if (transportChanged || t - last >= LAST_SEEN_THROTTLE_MS) {
      this.lastSeenWritten.set(device.id, t);
      this.updateMobile({
        pairedDevices: devices.map((d) =>
          d.id === device.id
            ? { ...d, lastSeenAt: t, ...(transport ? { transport } : {}) }
            : d
        ),
      });
    }
    return { kind: 'device', deviceId: device.id };
  }

  /** Whether `bearer` is the shared token that was turned off (so the 401 can say what to do). */
  isRetiredLegacyToken(bearer: string): boolean {
    const retired = this.mobile()?.retiredLegacyTokenHash;
    return Boolean(bearer && retired && safeEqual(hashToken(bearer), retired));
  }

  /**
   * Turns the legacy shared token off for good. Paired phones keep their own tokens; phones that
   * still use the shared token get LEGACY_TOKEN_RETIRED and must pair again.
   */
  retireLegacyToken(): boolean {
    const mobile = this.mobile();
    const verifier = mobile?.legacyTokenHash ?? (mobile?.token ? hashToken(mobile.token) : undefined);
    if (!verifier || mobile?.retiredLegacyTokenHash) return false;
    this.updateMobile({
      token: undefined,
      legacyTokenHash: undefined,
      legacyPushKeyHex: undefined,
      retiredLegacyTokenHash: verifier,
      legacyTokenLastUsedAt: undefined,
    });
    this.lastSeenWritten.delete(LEGACY_KEY);
    this.opts.onLegacyTokenRetired?.();
    return true;
  }

  revoke(deviceId: string): boolean {
    const devices = this.mobile()?.pairedDevices ?? [];
    const next = devices.filter((d) => d.id !== deviceId);
    if (next.length === devices.length) return false;
    this.updateMobile({ pairedDevices: next });
    this.lastSeenWritten.delete(deviceId);
    this.opts.onRevoke?.(deviceId);
    return true;
  }

  info(): { ok: true; hostId: string; hostName: string; version: string; pairingOpen: boolean } {
    return {
      ok: true,
      hostId: this.hostId(),
      hostName: this.hostName,
      version: this.version,
      pairingOpen: this.pairingOpen(),
    };
  }
}

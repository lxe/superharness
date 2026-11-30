import { describe, expect, it, vi } from 'vitest';
import { DesktopPresence, PRESENCE_IDLE_MS, systemIdleSupported } from '../src/main/services/desktopPresence';
import { PushNotifier } from '../src/main/services/pushNotifier';

describe('Quiet phone while I am here: presence', () => {
  it('counts window activity for 2 minutes', () => {
    const p = new DesktopPresence();
    expect(p.isActive(1_000_000)).toBe(false);
    p.noteActivity(1_000_000);
    expect(p.isActive(1_000_000 + PRESENCE_IDLE_MS - 1)).toBe(true);
    expect(p.isActive(1_000_000 + PRESENCE_IDLE_MS + 1)).toBe(false);
  });
  it('counts system-wide input where the OS reports it', () => {
    expect(new DesktopPresence({ systemIdleSeconds: () => 30 }).isActive()).toBe(true);
    expect(new DesktopPresence({ systemIdleSeconds: () => 600 }).isActive()).toBe(false);
    expect(new DesktopPresence({ systemIdleSeconds: () => null }).isActive()).toBe(false);
  });
  it('does not trust system idle time on Wayland', () => {
    expect(systemIdleSupported({ WAYLAND_DISPLAY: 'wayland-1' }, 'linux')).toBe(false);
    expect(systemIdleSupported({}, 'linux')).toBe(true);
    expect(systemIdleSupported({ WAYLAND_DISPLAY: 'x' }, 'darwin')).toBe(true);
  });
});

describe('Quiet phone while I am here: pushes', () => {
  it('holds task and question alerts while held, but never test pushes', async () => {
    const n = new PushNotifier(() => 'tok');
    // A registered device so notify() gets past the "no phones" check.
    (n as unknown as { devices: Map<string, unknown> }).devices = new Map([['rid1', { rid: 'rid1', relayUrl: 'https://relay.invalid', enabled: true, updatedAt: 1 }]]);
    n.setHoldCheck(() => true);
    const held = await n.notify({ kind: 'task_completed', sessionId: 's', title: 't', body: 'b' });
    expect(held).toMatchObject({ sent: 0, held: true });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const test = await n.notify({ kind: 'test', title: 't', body: 'b' }, { bypassCooldown: true });
    expect(test.held).toBeUndefined();
    fetchSpy.mockRestore();
  });
});

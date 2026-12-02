import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  BeforeInputPushToTalkTracker,
  domCodeToEvdevKey,
  EVDEV_EVENT_SIZE,
  findReadableEvdevKeyboards,
  isModifierKeyCode,
  matchesPushToTalkBeforeInput,
  parseEvdevKeyFrames,
  PushToTalkMonitor,
  resolvePushToTalkKeyForPlatform,
  sysfsBitmaskHasBit,
  type EvdevHelperHandle,
} from '../src/main/services/pushToTalkMonitor';
import {
  captureEditableSnapshot,
  isTextEditable,
  restoreEditableSnapshot,
} from '../src/renderer/utils/shortcutGuard';
import {
  DEFAULT_MAC_PUSH_TO_TALK_KEY,
  DEFAULT_PUSH_TO_TALK_KEY,
  defaultPushToTalkKey,
  pushToTalkKeyLabel,
  resolveEffectivePushToTalkKey,
} from '../src/renderer/utils/shortcut';
import type { PushToTalkKeyEvent } from '../src/shared/types';

function makeEvdevFrame(type: number, code: number, value: number, size = EVDEV_EVENT_SIZE): Buffer {
  const buf = Buffer.alloc(size);
  const typeOffset = size === 24 ? 16 : 8;
  const codeOffset = size === 24 ? 18 : 10;
  const valueOffset = size === 24 ? 20 : 12;
  buf.writeUInt16LE(type, typeOffset);
  buf.writeUInt16LE(code, codeOffset);
  buf.writeInt32LE(value, valueOffset);
  return buf;
}

class FakeEvdevHelper extends EventEmitter implements EvdevHelperHandle {
  stdout = new PassThrough();
  stdin = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.stdout.end();
    this.emit('exit', 0);
    return true;
  }
  emitLine(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
}

describe('push-to-talk key', () => {
  it('defaults to Caps Lock and names keys readably', () => {
    expect(DEFAULT_PUSH_TO_TALK_KEY).toBe('CapsLock');
    expect(pushToTalkKeyLabel('CapsLock')).toBe('Caps Lock');
    expect(pushToTalkKeyLabel('AltRight')).toBe('Right Alt');
    expect(pushToTalkKeyLabel('ControlLeft')).toBe('Left Ctrl');
    expect(pushToTalkKeyLabel('F13')).toBe('F13');
    expect(pushToTalkKeyLabel('KeyQ')).toBe('Q');
  });

  it('maps DOM codes to Linux evdev KEY_* codes', () => {
    expect(domCodeToEvdevKey('CapsLock')).toBe(58);
    expect(domCodeToEvdevKey('AltRight')).toBe(100);
    expect(domCodeToEvdevKey('ControlLeft')).toBe(29);
    expect(domCodeToEvdevKey('F13')).toBe(183);
    expect(domCodeToEvdevKey('Space')).toBe(57);
    expect(domCodeToEvdevKey('UnknownKey')).toBeNull();
  });

  it('checks high bit indices (>= 32, e.g. KEY_CAPSLOCK=58) in sysfs bitmasks without 32-bit wrap', () => {
    expect(sysfsBitmaskHasBit('0400000000000000', 58, 64)).toBe(true);
    expect(sysfsBitmaskHasBit('0000000004000000', 58, 64)).toBe(false);
    expect(sysfsBitmaskHasBit('1000000000 0', 100, 64)).toBe(true);
    expect(sysfsBitmaskHasBit('0 1000000000', 100, 64)).toBe(false);
    expect(sysfsBitmaskHasBit('04000000 00000000', 58, 32)).toBe(true);
  });

  it('parses evdev input_event frames across partial chunks and filters target keycode', () => {
    const f1 = makeEvdevFrame(1, 58, 1);
    const fOther = makeEvdevFrame(1, 30, 1);
    const fSyn = makeEvdevFrame(0, 0, 0);
    const fRep = makeEvdevFrame(1, 58, 2);
    const fUp = makeEvdevFrame(1, 58, 0);
    const combined = Buffer.concat([f1, fOther, fSyn, fRep, fUp]);

    const p1 = parseEvdevKeyFrames(combined.subarray(0, 10), Buffer.alloc(0), 58);
    expect(p1.events).toEqual([]);
    expect(p1.remainder.length).toBe(10);

    const p2 = parseEvdevKeyFrames(combined.subarray(10), p1.remainder, 58);
    expect(p2.remainder.length).toBe(0);
    expect(p2.events.map((e) => e.value)).toEqual([1, 2, 0]);
  });

  it('tracks physical hold via epoll helper, ignores repeats, deduplicates across devices, and gates on focus', () => {
    const events: PushToTalkKeyEvent[] = [];
    let focused = true;
    let fakeHelper: FakeEvdevHelper | null = null;

    const monitor = new PushToTalkMonitor({
      platform: 'linux',
      isWindowFocused: () => focused,
      onEvent: (ev) => events.push(ev),
      findDevices: () => ['/dev/input/event3', '/dev/input/event19'],
      spawnHelper: () => {
        fakeHelper = new FakeEvdevHelper();
        return fakeHelper;
      },
    });

    monitor.sync({ enabled: true, keyCode: 'CapsLock' });
    expect(monitor.isNativeActive()).toBe(true);
    fakeHelper!.emitLine({ ready: 2 });

    // Physical hold across both raw + virtual keyboard, with repeats
    fakeHelper!.emitLine({ dev: '/dev/input/event3', value: 1 });
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 1 });
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 2 });
    expect(events).toEqual([{ kind: 'down', code: 'CapsLock', source: 'evdev' }]);

    // Even if window loses focus mid-hold, releasing emits 'up' once all devices release
    focused = false;
    fakeHelper!.emitLine({ dev: '/dev/input/event3', value: 0 });
    expect(events).toHaveLength(1);
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 0 });
    expect(events).toEqual([
      { kind: 'down', code: 'CapsLock', source: 'evdev' },
      { kind: 'up', code: 'CapsLock', source: 'evdev' },
    ]);

    // Pressing while unfocused must NOT trigger push-to-talk
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 1 });
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 0 });
    expect(events).toHaveLength(2);

    // Stopping mid-hold cleanly releases and terminates helper
    focused = true;
    fakeHelper!.emitLine({ dev: '/dev/input/event19', value: 1 });
    expect(events).toHaveLength(3);
    monitor.stop();
    expect(fakeHelper!.killed).toBe(true);
    expect(events).toHaveLength(4);
    expect(events[3]).toEqual({ kind: 'up', code: 'CapsLock', source: 'evdev' });
    expect(monitor.isNativeActive()).toBe(false);
  });

  it('never starves Node libuv async fs calls and stops cleanly when running live epoll helper', async () => {
    if (process.platform !== 'linux') return;
    const devices = findReadableEvdevKeyboards(58);
    expect(Array.isArray(devices)).toBe(true);
    if (devices.length === 0) return;

    const monitor = new PushToTalkMonitor({
      platform: 'linux',
      isWindowFocused: () => true,
      onEvent: () => {},
    });
    monitor.sync({ enabled: true, keyCode: 'CapsLock' });
    try {
      // Previously, 4+ fs.createReadStream('/dev/input/event*') calls deadlocked all 4 libuv
      // worker threads so any concurrent fs.promises.readFile hung indefinitely.
      const reads = await Promise.all(
        Array.from({ length: 8 }, () => fs.readFile('/proc/self/stat', 'utf8'))
      );
      expect(reads).toHaveLength(8);
      expect(reads.every((r) => r.length > 0)).toBe(true);
    } finally {
      monitor.stop();
      expect(monitor.isNativeActive()).toBe(false);
    }
  });

  it('matches CapsLock and XKB Compose in before-input-event for suppression', () => {
    expect(matchesPushToTalkBeforeInput({ code: 'CapsLock', key: 'CapsLock' }, 'CapsLock')).toBe(true);
    expect(matchesPushToTalkBeforeInput({ code: '', key: 'Compose' }, 'CapsLock')).toBe(true);
    expect(matchesPushToTalkBeforeInput({ code: 'Backquote', key: '`' }, 'Backquote')).toBe(true);
    expect(matchesPushToTalkBeforeInput({ code: 'KeyA', key: 'a' }, 'CapsLock')).toBe(false);
    expect(matchesPushToTalkBeforeInput({ code: 'KeyA', key: 'Compose' }, 'AltRight')).toBe(false);
    // A Compose key on Right Alt keeps working when Caps Lock is the push-to-talk key.
    expect(matchesPushToTalkBeforeInput({ code: 'AltRight', key: 'Compose' }, 'CapsLock')).toBe(false);
  });

  it('snapshots and rolls back stray characters or Compose preedit in editable inputs', () => {
    const fakeTextarea = {
      tagName: 'TEXTAREA',
      value: 'hello world',
      selectionStart: 5,
      selectionEnd: 5,
      isConnected: true,
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
      dispatchEvent: () => true,
    } as unknown as HTMLTextAreaElement;

    expect(isTextEditable(fakeTextarea)).toBe(true);
    expect(isTextEditable({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTextEditable({ tagName: 'INPUT', type: 'text' })).toBe(true);

    const snap = captureEditableSnapshot(fakeTextarea);
    expect(snap).not.toBeNull();

    // Simulate fcitx5/Compose inserting a stray `·` character mid-string
    fakeTextarea.value = 'hello· world';
    fakeTextarea.selectionStart = 6;
    fakeTextarea.selectionEnd = 6;

    let restoredViaReact = '';
    const didRestore = restoreEditableSnapshot(snap!, (_el, val) => {
      restoredViaReact = val;
      fakeTextarea.value = val;
      return true;
    });

    expect(didRestore).toBe(true);
    expect(restoredViaReact).toBe('hello world');
    expect(fakeTextarea.value).toBe('hello world');
    expect(fakeTextarea.selectionStart).toBe(5);
    expect(fakeTextarea.selectionEnd).toBe(5);

    // No-op when value is already clean
    expect(restoreEditableSnapshot(snap!)).toBe(false);
  });
});

describe('push-to-talk key choice', () => {
  it('only keys nobody types with, and rejects CapsLock on macOS', async () => {
    const { isHoldableKey } = await import('../src/renderer/components/ShortcutRecorder');
    for (const k of ['CapsLock', 'AltRight', 'ControlLeft', 'F13', 'ScrollLock', 'ContextMenu']) {
      expect(isHoldableKey(k, false)).toBe(true);
    }
    for (const k of ['KeyA', 'Space', 'Enter', 'Backspace', 'Digit1', 'Backquote']) {
      expect(isHoldableKey(k, false)).toBe(false);
    }
    // macOS latches CapsLock and does not emit keyUp on release
    expect(isHoldableKey('CapsLock', true)).toBe(false);
    expect(isHoldableKey('AltRight', true)).toBe(true);
    expect(isHoldableKey('F13', true)).toBe(true);

    expect(defaultPushToTalkKey(false)).toBe('CapsLock');
    expect(defaultPushToTalkKey(true)).toBe(DEFAULT_MAC_PUSH_TO_TALK_KEY);
    expect(resolveEffectivePushToTalkKey(undefined, true)).toBe('AltRight');
    expect(resolveEffectivePushToTalkKey('CapsLock', true)).toBe('AltRight');
    expect(resolveEffectivePushToTalkKey('F13', true)).toBe('F13');
    expect(resolveEffectivePushToTalkKey(undefined, false)).toBe('CapsLock');
    expect(resolvePushToTalkKeyForPlatform('CapsLock', 'darwin')).toBe('AltRight');
    expect(resolvePushToTalkKeyForPlatform('CapsLock', 'linux')).toBe('CapsLock');
    expect(resolvePushToTalkKeyForPlatform('CapsLock', 'win32')).toBe('CapsLock');

    expect(pushToTalkKeyLabel('AltRight', true)).toBe('Right Option');
    expect(pushToTalkKeyLabel('MetaLeft', true)).toBe('Left Command');
    expect(isModifierKeyCode('AltRight')).toBe(true);
    expect(isModifierKeyCode('CapsLock')).toBe(false);
  });
});

describe('BeforeInputPushToTalkTracker cross-platform safety', () => {
  it('never intercepts keys or emits events when dictation is disabled or not ready', () => {
    const tracker = new BeforeInputPushToTalkTracker();

    // Disabled / not ready on macOS, Linux, and Windows
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(
        tracker.handleInput(
          { type: 'keyDown', code: 'AltRight', key: 'Alt', isAutoRepeat: false },
          { enabled: true, ready: false, shortcutRecording: false, pttKey: 'AltRight', nativeActive: false, platform }
        )
      ).toEqual({ preventDefault: false });
      expect(
        tracker.handleInput(
          { type: 'keyDown', code: 'CapsLock', key: 'CapsLock', isAutoRepeat: false },
          { enabled: false, ready: true, shortcutRecording: false, pttKey: 'CapsLock', nativeActive: false, platform }
        )
      ).toEqual({ preventDefault: false });
    }
    expect(tracker.getHeldCode()).toBeNull();
  });

  it('never calls preventDefault on modifier PTT keys and ignores modifier chords', () => {
    const tracker = new BeforeInputPushToTalkTracker();
    const baseOpts = {
      enabled: true,
      ready: true,
      shortcutRecording: false,
      pttKey: 'AltRight',
      nativeActive: false,
      platform: 'darwin' as const,
    };

    // Modifier chord (Cmd+Option) must not trigger PTT
    expect(
      tracker.handleInput(
        { type: 'keyDown', code: 'AltRight', key: 'Alt', meta: true, isAutoRepeat: false },
        baseOpts
      )
    ).toEqual({ preventDefault: false });
    expect(tracker.getHeldCode()).toBeNull();

    // Solo Right Option press/release emits down/up with preventDefault=false so modifier state cannot stick
    expect(
      tracker.handleInput(
        { type: 'keyDown', code: 'AltRight', key: 'Alt', alt: true, isAutoRepeat: false },
        baseOpts
      )
    ).toEqual({
      preventDefault: false,
      emit: { kind: 'down', code: 'AltRight', source: 'before-input' },
    });
    expect(tracker.getHeldCode()).toBe('AltRight');

    // Auto-repeat does not double-emit
    expect(
      tracker.handleInput(
        { type: 'keyDown', code: 'AltRight', key: 'Alt', alt: true, isAutoRepeat: true },
        baseOpts
      )
    ).toEqual({ preventDefault: false });

    // Release emits up cleanly with preventDefault=false
    expect(
      tracker.handleInput({ type: 'keyUp', code: 'AltRight', key: 'Alt' }, baseOpts)
    ).toEqual({
      preventDefault: false,
      emit: { kind: 'up', code: 'AltRight', source: 'before-input' },
    });
    expect(tracker.getHeldCode()).toBeNull();
  });

  it('releases active holds on blur, Escape, or readiness drop, and never swallows CapsLock on macOS', () => {
    const tracker = new BeforeInputPushToTalkTracker();

    // macOS must refuse CapsLock even if passed directly
    expect(
      tracker.handleInput(
        { type: 'keyDown', code: 'CapsLock', key: 'CapsLock', isAutoRepeat: false },
        { enabled: true, ready: true, shortcutRecording: false, pttKey: 'CapsLock', nativeActive: false, platform: 'darwin' }
      )
    ).toEqual({ preventDefault: false });

    // Linux/Windows CapsLock suppresses keyDown/matched keyUp, but NOT unmatched keyUp
    const linuxOpts = {
      enabled: true,
      ready: true,
      shortcutRecording: false,
      pttKey: 'CapsLock',
      nativeActive: false,
      platform: 'linux' as const,
    };
    expect(
      tracker.handleInput({ type: 'keyUp', code: 'CapsLock', key: 'CapsLock' }, linuxOpts)
    ).toEqual({ preventDefault: false });

    expect(
      tracker.handleInput({ type: 'keyDown', code: 'CapsLock', key: 'CapsLock', isAutoRepeat: false }, linuxOpts)
    ).toEqual({
      preventDefault: true,
      emit: { kind: 'down', code: 'CapsLock', source: 'before-input' },
    });

    // Window blur releases held key cleanly
    expect(tracker.releaseIfHeld()).toEqual({
      kind: 'up',
      code: 'CapsLock',
      source: 'before-input',
    });
    expect(tracker.getHeldCode()).toBeNull();

    // Mid-hold readiness drop immediately releases held key
    tracker.handleInput({ type: 'keyDown', code: 'CapsLock', key: 'CapsLock', isAutoRepeat: false }, linuxOpts);
    expect(
      tracker.handleInput(
        { type: 'keyDown', code: 'KeyA', key: 'a', isAutoRepeat: false },
        { ...linuxOpts, ready: false }
      )
    ).toEqual({
      preventDefault: false,
      emit: { kind: 'up', code: 'CapsLock', source: 'before-input' },
    });
    expect(tracker.getHeldCode()).toBeNull();

    // Escape clears held state without preventing Escape
    tracker.handleInput({ type: 'keyDown', code: 'CapsLock', key: 'CapsLock', isAutoRepeat: false }, linuxOpts);
    expect(
      tracker.handleInput({ type: 'keyDown', code: 'Escape', key: 'Escape', isAutoRepeat: false }, linuxOpts)
    ).toEqual({ preventDefault: false });
    expect(tracker.getHeldCode()).toBeNull();
  });
});

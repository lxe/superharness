import { PassThrough } from 'node:stream';
import type fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  domCodeToEvdevKey,
  EVDEV_EVENT_SIZE,
  findReadableEvdevKeyboards,
  parseEvdevKeyFrames,
  PushToTalkMonitor,
  sysfsBitmaskHasBit,
} from '../src/main/services/pushToTalkMonitor';
import { DEFAULT_PUSH_TO_TALK_KEY, pushToTalkKeyLabel } from '../src/renderer/utils/shortcut';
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
    // Bit 58 = 1 << 58 = 0x0400000000000000 in word 0 (64-bit)
    expect(sysfsBitmaskHasBit('0400000000000000', 58, 64)).toBe(true);
    expect(sysfsBitmaskHasBit('0000000004000000', 58, 64)).toBe(false); // bit 26 must NOT match 58
    // Multi-word: bit 100 (AltRight) is bit 36 of word 1 (64-bit)
    expect(sysfsBitmaskHasBit('1000000000 0', 100, 64)).toBe(true);
    expect(sysfsBitmaskHasBit('0 1000000000', 100, 64)).toBe(false);
    // 32-bit kernel words: bit 58 is bit 26 of word 1
    expect(sysfsBitmaskHasBit('04000000 00000000', 58, 32)).toBe(true);
  });

  it('parses evdev input_event frames across partial chunks and filters target keycode', () => {
    const f1 = makeEvdevFrame(1, 58, 1); // CapsLock press
    const fOther = makeEvdevFrame(1, 30, 1); // KeyA press (ignored)
    const fSyn = makeEvdevFrame(0, 0, 0); // EV_SYN (ignored)
    const fRep = makeEvdevFrame(1, 58, 2); // CapsLock repeat
    const fUp = makeEvdevFrame(1, 58, 0); // CapsLock release
    const combined = Buffer.concat([f1, fOther, fSyn, fRep, fUp]);

    // Split right in the middle of frame 1 and frame 4
    const p1 = parseEvdevKeyFrames(combined.subarray(0, 10), Buffer.alloc(0), 58);
    expect(p1.events).toEqual([]);
    expect(p1.remainder.length).toBe(10);

    const p2 = parseEvdevKeyFrames(combined.subarray(10), p1.remainder, 58);
    expect(p2.remainder.length).toBe(0);
    expect(p2.events.map((e) => e.value)).toEqual([1, 2, 0]);
  });

  it('tracks physical hold accurately, ignores repeats, deduplicates across devices, and gates on focus', () => {
    const events: PushToTalkKeyEvent[] = [];
    let focused = true;
    const streams = new Map<string, PassThrough>();

    const monitor = new PushToTalkMonitor({
      platform: 'linux',
      isWindowFocused: () => focused,
      onEvent: (ev) => events.push(ev),
      findDevices: () => ['/dev/input/event3', '/dev/input/event19'],
      openStream: (devPath) => {
        const s = new PassThrough();
        streams.set(devPath, s);
        return s as unknown as fs.ReadStream;
      },
    });

    monitor.sync({ enabled: true, keyCode: 'CapsLock' });
    expect(monitor.isNativeActive()).toBe(true);

    // Physical hold across both raw + virtual keyboard, with repeats
    streams.get('/dev/input/event3')!.write(makeEvdevFrame(1, 58, 1));
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 1));
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 2));
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 2));
    expect(events).toEqual([{ kind: 'down', code: 'CapsLock', source: 'evdev' }]);

    // Even if window loses focus mid-hold, releasing emits 'up' once all devices release
    focused = false;
    streams.get('/dev/input/event3')!.write(makeEvdevFrame(1, 58, 0));
    expect(events).toHaveLength(1);
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 0));
    expect(events).toEqual([
      { kind: 'down', code: 'CapsLock', source: 'evdev' },
      { kind: 'up', code: 'CapsLock', source: 'evdev' },
    ]);

    // Pressing while unfocused must NOT trigger push-to-talk
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 1));
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 0));
    expect(events).toHaveLength(2);

    // Disabling mid-hold cleanly releases and closes streams
    focused = true;
    streams.get('/dev/input/event19')!.write(makeEvdevFrame(1, 58, 1));
    expect(events).toHaveLength(3);
    monitor.stop();
    expect(events).toHaveLength(4);
    expect(events[3]).toEqual({ kind: 'up', code: 'CapsLock', source: 'evdev' });
    expect(monitor.isNativeActive()).toBe(false);
  });

  it('discovers readable keyboard devices on Linux hosts with input-group access', () => {
    if (process.platform !== 'linux') return;
    const devices = findReadableEvdevKeyboards(58);
    expect(Array.isArray(devices)).toBe(true);
  });
});

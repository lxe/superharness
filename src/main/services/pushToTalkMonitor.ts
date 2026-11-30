import fs from 'node:fs';
import path from 'node:path';
import type { PushToTalkKeyEvent } from '../../shared/types';

/**
 * DOM `KeyboardEvent.code` -> Linux evdev `KEY_*` numeric code
 * (from `<linux/input-event-codes.h>`).
 */
export const DOM_CODE_TO_EVDEV_KEY: Record<string, number> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  Pause: 119,
  MetaLeft: 125,
  OSLeft: 125,
  MetaRight: 126,
  OSRight: 126,
  ContextMenu: 127,
  F13: 183,
  F14: 184,
  F15: 185,
  F16: 186,
  F17: 187,
  F18: 188,
  F19: 189,
  F20: 190,
  F21: 191,
  F22: 192,
  F23: 193,
  F24: 194,
};

const EV_KEY = 1;
const IS_64BIT =
  process.arch === 'x64' ||
  process.arch === 'arm64' ||
  process.arch === 'riscv64' ||
  process.arch === 'ppc64' ||
  process.arch === 's390x';

export const EVDEV_EVENT_SIZE = IS_64BIT ? 24 : 16;

export function domCodeToEvdevKey(code: string): number | null {
  const n = DOM_CODE_TO_EVDEV_KEY[code];
  return typeof n === 'number' ? n : null;
}

/**
 * Checks whether a Linux sysfs capability bitmask (space-separated hex `unsigned long` words,
 * most-significant word first) has `bit` set. Uses `BigInt` so bits >= 32 (such as
 * `KEY_CAPSLOCK = 58`) never wrap in JS 32-bit bitwise arithmetic.
 */
export function sysfsBitmaskHasBit(raw: string, bit: number, wordBits = IS_64BIT ? 64 : 32): boolean {
  if (!raw || bit < 0) return false;
  const words = raw.trim().split(/\s+/).filter(Boolean).reverse();
  const wordIdx = Math.floor(bit / wordBits);
  if (wordIdx >= words.length) return false;
  const bitIdx = bit % wordBits;
  try {
    const wordVal = BigInt(`0x${words[wordIdx]}`);
    return (wordVal & (1n << BigInt(bitIdx))) !== 0n;
  } catch {
    return false;
  }
}

export interface ParsedEvdevKeyEvent {
  type: number;
  code: number;
  value: number;
}

/**
 * Parses one or more Linux `struct input_event` frames from `chunk` (carrying over any partial
 * trailing frame across reads) and returns `EV_KEY` events matching `targetKeyCode`.
 */
export function parseEvdevKeyFrames(
  chunk: Buffer,
  remainder: Buffer,
  targetKeyCode: number,
  eventSize = EVDEV_EVENT_SIZE
): { events: ParsedEvdevKeyEvent[]; remainder: Buffer } {
  const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
  const typeOffset = eventSize === 24 ? 16 : 8;
  const codeOffset = eventSize === 24 ? 18 : 10;
  const valueOffset = eventSize === 24 ? 20 : 12;

  const events: ParsedEvdevKeyEvent[] = [];
  let offset = 0;
  while (offset + eventSize <= buf.length) {
    const type = buf.readUInt16LE(offset + typeOffset);
    if (type === EV_KEY) {
      const code = buf.readUInt16LE(offset + codeOffset);
      if (code === targetKeyCode) {
        const value = buf.readInt32LE(offset + valueOffset);
        events.push({ type, code, value });
      }
    }
    offset += eventSize;
  }

  return {
    events,
    remainder: offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0),
  };
}

/** Finds readable `/dev/input/event*` devices advertising `EV_KEY` + `targetKeyCode`. */
export function findReadableEvdevKeyboards(
  targetKeyCode: number,
  sysInputDir = '/sys/class/input',
  devInputDir = '/dev/input'
): string[] {
  if (!fs.existsSync(sysInputDir)) return [];
  const results: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(sysInputDir).filter((n) => /^event\d+$/.test(n));
  } catch {
    return [];
  }
  entries.sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));

  for (const name of entries) {
    const devPath = path.join(devInputDir, name);
    try {
      fs.accessSync(devPath, fs.constants.R_OK);
    } catch {
      continue;
    }
    try {
      const evCaps = fs.readFileSync(path.join(sysInputDir, name, 'device', 'capabilities', 'ev'), 'utf8');
      if (!sysfsBitmaskHasBit(evCaps, EV_KEY)) continue;
      const keyCaps = fs.readFileSync(path.join(sysInputDir, name, 'device', 'capabilities', 'key'), 'utf8');
      if (!sysfsBitmaskHasBit(keyCaps, targetKeyCode)) continue;
      results.push(devPath);
    } catch {
      continue;
    }
  }
  return results;
}

export interface PushToTalkMonitorOptions {
  isWindowFocused: () => boolean;
  onEvent: (ev: PushToTalkKeyEvent) => void;
  platform?: NodeJS.Platform;
  findDevices?: (targetKeyCode: number) => string[];
  openStream?: (devPath: string) => fs.ReadStream;
}

/**
 * Hardware-level Linux evdev key-hold monitor for push-to-talk dictation.
 *
 * On Wayland/Linux setups with `compose:caps` or IMEs like `fcitx5`, the compositor/IME can
 * intercept or suppress DOM `keydown`/`keyup` for Caps Lock (or drop `keyup` while focused in
 * a textarea). Reading the single configured `EV_KEY` keycode from readable `/dev/input/event*`
 * keyboard streams only while Superharness is focused gives exact physical press/release timing.
 *
 * When evdev is unavailable (macOS, Windows, or Linux without `input` group access), callers
 * fall back cleanly to Electron `before-input-event` and DOM keyboard events.
 */
export class PushToTalkMonitor {
  private readonly isWindowFocused: () => boolean;
  private readonly onEvent: (ev: PushToTalkKeyEvent) => void;
  private readonly platform: NodeJS.Platform;
  private readonly findDevices: (targetKeyCode: number) => string[];
  private readonly openStream: (devPath: string) => fs.ReadStream;

  private enabled = false;
  private keyCode = 'CapsLock';
  private evdevKey: number | null = null;
  private streams = new Map<string, fs.ReadStream>();
  private pressedDevices = new Set<string>();
  private emittedDown = false;

  constructor(opts: PushToTalkMonitorOptions) {
    this.isWindowFocused = opts.isWindowFocused;
    this.onEvent = opts.onEvent;
    this.platform = opts.platform ?? process.platform;
    this.findDevices = opts.findDevices ?? ((code) => findReadableEvdevKeyboards(code));
    this.openStream =
      opts.openStream ?? ((devPath) => fs.createReadStream(devPath, { highWaterMark: EVDEV_EVENT_SIZE * 16 }));
  }

  isNativeActive(): boolean {
    return this.enabled && this.streams.size > 0;
  }

  getActiveKeyCode(): string {
    return this.keyCode;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  sync(opts: { enabled: boolean; keyCode: string }): void {
    const nextCode = opts.keyCode || 'CapsLock';
    if (opts.enabled === this.enabled && nextCode === this.keyCode) {
      if (this.enabled && this.platform === 'linux' && this.streams.size === 0) {
        // Retry once if devices weren't open yet
        this.startLinuxEvdev(nextCode);
      }
      return;
    }

    this.stop();
    this.enabled = opts.enabled;
    this.keyCode = nextCode;

    if (this.enabled && this.platform === 'linux') {
      this.startLinuxEvdev(nextCode);
    }
  }

  private startLinuxEvdev(domCode: string): void {
    const evdevKey = domCodeToEvdevKey(domCode);
    this.evdevKey = evdevKey;
    if (evdevKey === null) return;

    const devices = this.findDevices(evdevKey);
    for (const devPath of devices) {
      try {
        const stream = this.openStream(devPath);
        let remainder: Buffer = Buffer.alloc(0);
        stream.on('data', (raw: Buffer | string) => {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          const parsed = parseEvdevKeyFrames(chunk, remainder, evdevKey);
          remainder = parsed.remainder;
          for (const ev of parsed.events) {
            this.handleEvdevValue(devPath, ev.value);
          }
        });
        stream.on('error', () => {
          this.detachDevice(devPath);
        });
        stream.on('close', () => {
          this.detachDevice(devPath);
        });
        this.streams.set(devPath, stream);
      } catch {
        // ignore individual unreadable devices
      }
    }

    if (this.streams.size > 0) {
      console.log(
        `[PushToTalk] evdev monitor active for ${domCode} (KEY_${evdevKey}) across ${this.streams.size} device(s)`
      );
    }
  }

  private detachDevice(devPath: string): void {
    const stream = this.streams.get(devPath);
    if (stream) {
      this.streams.delete(devPath);
      try {
        stream.destroy();
      } catch {
        // ignore
      }
    }
    if (this.pressedDevices.delete(devPath) && this.pressedDevices.size === 0 && this.emittedDown) {
      this.emittedDown = false;
      this.onEvent({ kind: 'up', code: this.keyCode, source: 'evdev' });
    }
  }

  private handleEvdevValue(devPath: string, value: number): void {
    if (value === 1) {
      // Physical key press
      const wasHeld = this.pressedDevices.size > 0;
      this.pressedDevices.add(devPath);
      if (!wasHeld && this.isWindowFocused()) {
        this.emittedDown = true;
        this.onEvent({ kind: 'down', code: this.keyCode, source: 'evdev' });
      }
    } else if (value === 0) {
      // Physical key release (always propagate up if we emitted down)
      this.pressedDevices.delete(devPath);
      if (this.pressedDevices.size === 0 && this.emittedDown) {
        this.emittedDown = false;
        this.onEvent({ kind: 'up', code: this.keyCode, source: 'evdev' });
      }
    }
    // value === 2 is hardware auto-repeat — intentionally ignored while held.
  }

  stop(): void {
    if (this.emittedDown) {
      this.emittedDown = false;
      this.onEvent({ kind: 'up', code: this.keyCode, source: 'evdev' });
    }
    this.pressedDevices.clear();
    for (const stream of this.streams.values()) {
      try {
        stream.destroy();
      } catch {
        // ignore
      }
    }
    this.streams.clear();
    this.enabled = false;
    this.evdevKey = null;
  }
}

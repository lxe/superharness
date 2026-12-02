import { spawn, type ChildProcess } from 'node:child_process';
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

/**
 * Tiny single-threaded Linux epoll evdev helper.
 *
 * Why a child process instead of `fs.createReadStream('/dev/input/event*')` in Node/Electron?
 * libuv classifies Linux character devices as `UV_FILE` and dispatches blocking `read(2)` calls
 * onto Node's 4-thread `UV_THREADPOOL`. Opening 4+ quiet `/dev/input/event*` devices immediately
 * deadlocks the entire libuv threadpool (stalling all async `fs.promises` / `dns` calls and
 * hanging `app.quit()` / `app.relaunch()` forever).
 *
 * Using Python's `selectors.DefaultSelector()` (`EpollSelector`) on `O_NONBLOCK` evdev fds plus
 * `sys.stdin` uses zero libuv threads, 0% CPU while idle, filters strictly for the single
 * configured `EV_KEY` code, and exits immediately when `stdin` closes or `SIGTERM` arrives.
 */
const PYTHON_EVDEV_EPOLL_SCRIPT = `
import json, os, selectors, signal, struct, sys

target_key = int(sys.argv[1])
dev_paths = sys.argv[2:]
fmt = struct.Struct('llHHi')
ev_size = fmt.size
sel = selectors.DefaultSelector()
open_fds = {}
running = True

def _stop(_sig, _frame):
    global running
    running = False

signal.signal(signal.SIGTERM, _stop)
signal.signal(signal.SIGINT, _stop)

stdin_fd = sys.stdin.fileno()
try:
    os.set_blocking(stdin_fd, False)
    sel.register(stdin_fd, selectors.EVENT_READ, data=None)
except OSError:
    stdin_fd = -1

for p in dev_paths:
    try:
        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK)
        sel.register(fd, selectors.EVENT_READ, data=p)
        open_fds[fd] = p
    except OSError:
        pass

sys.stdout.write(json.dumps({"ready": len(open_fds)}) + "\\n")
sys.stdout.flush()

if not open_fds:
    sys.exit(0)

try:
    while running and open_fds:
        try:
            events = sel.select(timeout=1.0)
        except InterruptedError:
            continue
        except OSError:
            break
        for key, _mask in events:
            if key.data is None:
                try:
                    data = os.read(key.fd, 64)
                    if not data:
                        running = False
                        break
                except BlockingIOError:
                    pass
                except OSError:
                    running = False
                    break
                continue
            dev_path = key.data
            while True:
                try:
                    buf = os.read(key.fd, ev_size * 32)
                except BlockingIOError:
                    break
                except OSError:
                    try:
                        sel.unregister(key.fd)
                    except Exception:
                        pass
                    try:
                        os.close(key.fd)
                    except OSError:
                        pass
                    open_fds.pop(key.fd, None)
                    sys.stdout.write(json.dumps({"detach": dev_path}) + "\\n")
                    sys.stdout.flush()
                    break
                if not buf:
                    break
                limit = len(buf) - (len(buf) % ev_size)
                for off in range(0, limit, ev_size):
                    _sec, _usec, ev_type, code, value = fmt.unpack_from(buf, off)
                    if ev_type == 1 and code == target_key and (value == 0 or value == 1):
                        sys.stdout.write(json.dumps({"dev": dev_path, "value": value}) + "\\n")
                        sys.stdout.flush()
finally:
    for fd in list(open_fds.keys()):
        try:
            sel.unregister(fd)
        except Exception:
            pass
        try:
            os.close(fd)
        except OSError:
            pass
    try:
        sel.close()
    except Exception:
        pass
`.trim();

export function domCodeToEvdevKey(code: string): number | null {
  const n = DOM_CODE_TO_EVDEV_KEY[code];
  return typeof n === 'number' ? n : null;
}

const MODIFIER_KEY_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

export function isModifierKeyCode(code: string): boolean {
  return MODIFIER_KEY_CODES.has(code);
}

/**
 * Resolves the effective push-to-talk key for a platform.
 * On macOS (`darwin`), Caps Lock is hardware-latched and AppKit/Chromium never emits a keyUp
 * event when the user lifts their finger, so we fall back to Right Option (`AltRight`).
 */
export function resolvePushToTalkKeyForPlatform(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = raw?.trim();
  if (platform === 'darwin') {
    if (!trimmed || trimmed === 'CapsLock') return 'AltRight';
    return trimmed;
  }
  return trimmed || 'CapsLock';
}

export interface BeforeInputLike {
  type?: string;
  code?: string;
  key?: string;
  isAutoRepeat?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

export interface BeforeInputPttOptions {
  enabled: boolean;
  ready: boolean;
  shortcutRecording: boolean;
  pttKey: string;
  nativeActive: boolean;
  platform?: NodeJS.Platform;
}

function hasCompetingModifierForPttKey(input: BeforeInputLike, pttKey: string): boolean {
  if (pttKey.startsWith('Alt')) return Boolean(input.control || input.meta);
  if (pttKey.startsWith('Control')) return Boolean(input.alt || input.meta);
  if (pttKey.startsWith('Meta') || pttKey.startsWith('OS')) return Boolean(input.control || input.alt);
  if (pttKey.startsWith('Shift')) return Boolean(input.control || input.alt || input.meta);
  return false;
}

/**
 * Stateful, cross-platform handler for Electron `webContents.on('before-input-event')` push-to-talk.
 *
 * Key invariants:
 * - Never intercepts or suppresses ANY key when dictation is disabled/not ready or while recording
 *   shortcuts in Settings.
 * - Never calls `event.preventDefault()` on modifier keys (`Alt*`, `Control*`, `Shift*`, `Meta*`)
 *   so Chromium/OS modifier state can never desync and stick.
 * - Tracks `heldCode` so window blur/hide/disable/Escape always emits a matching `up` event and
 *   never leaves push-to-talk stuck active.
 */
export class BeforeInputPushToTalkTracker {
  private heldCode: string | null = null;

  getHeldCode(): string | null {
    return this.heldCode;
  }

  releaseIfHeld(): PushToTalkKeyEvent | null {
    if (!this.heldCode) return null;
    const code = this.heldCode;
    this.heldCode = null;
    return { kind: 'up', code, source: 'before-input' };
  }

  handleInput(
    input: BeforeInputLike,
    opts: BeforeInputPttOptions
  ): { preventDefault: boolean; emit?: PushToTalkKeyEvent } {
    const platform = opts.platform ?? process.platform;
    if (opts.shortcutRecording || !opts.enabled || !opts.ready) {
      const release = this.releaseIfHeld();
      return { preventDefault: false, ...(release ? { emit: release } : {}) };
    }

    const pttKey = opts.pttKey;
    if (!pttKey) return { preventDefault: false };
    // Never treat macOS Caps Lock as a hold key — macOS does not emit keyUp on finger release.
    if (platform === 'darwin' && pttKey === 'CapsLock') {
      const release = this.releaseIfHeld();
      return { preventDefault: false, ...(release ? { emit: release } : {}) };
    }

    if (!matchesPushToTalkBeforeInput(input, pttKey)) {
      // Pressing Escape cancels an active hold without blocking Escape from reaching the renderer.
      if (input.type === 'keyDown' && (input.key === 'Escape' || input.code === 'Escape') && this.heldCode) {
        this.heldCode = null;
      }
      return { preventDefault: false };
    }

    const isModifier = isModifierKeyCode(pttKey);

    if (opts.nativeActive) {
      // On Linux with evdev active, evdev emits physical press/release; only suppress non-modifier
      // keys (such as CapsLock -> Compose) in Chromium so they never insert dead-key characters.
      return { preventDefault: !isModifier };
    }

    if (input.type === 'keyDown') {
      if (isModifier && hasCompetingModifierForPttKey(input, pttKey)) {
        return { preventDefault: false };
      }
      if (!input.isAutoRepeat && this.heldCode !== pttKey) {
        this.heldCode = pttKey;
        return {
          preventDefault: !isModifier,
          emit: { kind: 'down', code: pttKey, source: 'before-input' },
        };
      }
      return { preventDefault: !isModifier };
    }

    if (input.type === 'keyUp') {
      const wasHeld = this.heldCode === pttKey;
      if (wasHeld) {
        this.heldCode = null;
        return {
          preventDefault: !isModifier,
          emit: { kind: 'up', code: pttKey, source: 'before-input' },
        };
      }
      // Never swallow an unmatched keyUp event.
      return { preventDefault: false };
    }

    return { preventDefault: false };
  }
}

/**
 * Matches an Electron `before-input-event` payload against the configured push-to-talk key.
 * Also matches XKB `Compose` (`Multi_key`) when Caps Lock is configured, since Linux setups
 * with `compose:caps` map physical Caps Lock (`KEY_58`) to `Compose`.
 */
export function matchesPushToTalkBeforeInput(
  input: { code?: string; key?: string },
  pttKey: string
): boolean {
  if (!pttKey) return false;
  if (input.code === pttKey) return true;
  // Caps Lock mapped to Compose: only for the physical Caps Lock key (see DictationButton).
  // Caps Lock mapped to Compose arrives with an empty code; a Compose key elsewhere (Right
  // Alt, Menu) reports its own code and keeps working.
  if (pttKey === 'CapsLock' && (!input.code || input.code === 'CapsLock') && (input.key === 'Compose' || input.key === 'CapsLock')) {
    return true;
  }
  return false;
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

export interface EvdevHelperHandle {
  stdout: NodeJS.ReadableStream | null;
  stdin: NodeJS.WritableStream | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  unref?: () => void;
  on: (event: 'error' | 'exit' | 'close', listener: (...args: unknown[]) => void) => unknown;
}

export interface PushToTalkMonitorOptions {
  isWindowFocused: () => boolean;
  onEvent: (ev: PushToTalkKeyEvent) => void;
  platform?: NodeJS.Platform;
  findDevices?: (targetKeyCode: number) => string[];
  spawnHelper?: (targetKeyCode: number, devices: string[]) => EvdevHelperHandle;
}

function defaultSpawnHelper(targetKeyCode: number, devices: string[]): ChildProcess {
  return spawn(
    'python3',
    ['-u', '-c', PYTHON_EVDEV_EPOLL_SCRIPT, String(targetKeyCode), ...devices],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  );
}

/**
 * Hardware-level Linux evdev key-hold monitor for push-to-talk dictation.
 *
 * On Wayland/Linux setups with `compose:caps` or IMEs like `fcitx5`, the compositor/IME can
 * intercept or suppress DOM `keydown`/`keyup` for Caps Lock (or drop `keyup` while focused in
 * a textarea). Reading the single configured `EV_KEY` keycode via an isolated `epoll` helper
 * only while Superharness is focused gives exact physical press/release timing without ever
 * blocking Node's libuv threadpool or delaying shutdown.
 *
 * When evdev or `python3` is unavailable (macOS, Windows, or Linux without `input` group access),
 * callers fall back cleanly to Electron `before-input-event` and DOM keyboard events.
 */
export class PushToTalkMonitor {
  private readonly isWindowFocused: () => boolean;
  private readonly onEvent: (ev: PushToTalkKeyEvent) => void;
  private readonly platform: NodeJS.Platform;
  private readonly findDevices: (targetKeyCode: number) => string[];
  private readonly spawnHelper: (targetKeyCode: number, devices: string[]) => EvdevHelperHandle;

  private enabled = false;
  private keyCode = 'CapsLock';
  private evdevKey: number | null = null;
  private helper: EvdevHelperHandle | null = null;
  private activeDeviceCount = 0;
  private pressedDevices = new Set<string>();
  private emittedDown = false;
  private generation = 0;

  constructor(opts: PushToTalkMonitorOptions) {
    this.isWindowFocused = opts.isWindowFocused;
    this.onEvent = opts.onEvent;
    this.platform = opts.platform ?? process.platform;
    this.findDevices = opts.findDevices ?? ((code) => findReadableEvdevKeyboards(code));
    this.spawnHelper = opts.spawnHelper ?? defaultSpawnHelper;
  }

  isNativeActive(): boolean {
    return this.enabled && this.helper !== null && this.activeDeviceCount > 0;
  }

  getActiveKeyCode(): string {
    return this.keyCode;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Set once the app quits: nothing may start the helper again. */
  private disposed = false;
  /** When the helper last failed to start, so store changes don't rescan or respawn each time. */
  private lastStartFailureAt = 0;
  private inputWatcher: fs.FSWatcher | null = null;
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;

  sync(opts: { enabled: boolean; keyCode: string }): void {
    if (this.disposed) return;
    const nextCode = opts.keyCode || 'CapsLock';
    if (opts.enabled === this.enabled && nextCode === this.keyCode) {
      // Retry a failed start at most every 30 s, not on every settings or session change.
      if (
        this.enabled &&
        this.platform === 'linux' &&
        !this.helper &&
        Date.now() - this.lastStartFailureAt > 30_000
      ) {
        this.startLinuxEvdev(nextCode);
      }
      return;
    }

    this.stop();
    this.enabled = opts.enabled;
    this.keyCode = nextCode;

    if (this.enabled && this.platform === 'linux') {
      this.lastStartFailureAt = 0;
      this.startLinuxEvdev(nextCode);
      this.watchInputDevices();
    }
  }

  /** Stops for good (app quit): closes the helper and the device watch; sync() does nothing after. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /**
   * A keyboard plugged in or reconnected after start gets a new /dev/input/eventN the helper
   * isn't reading; restart the helper when the device list changes.
   */
  private watchInputDevices(): void {
    if (this.inputWatcher) return;
    try {
      this.inputWatcher = fs.watch('/dev/input', () => {
        if (this.rescanTimer) clearTimeout(this.rescanTimer);
        this.rescanTimer = setTimeout(() => {
          this.rescanTimer = null;
          if (this.disposed || !this.enabled) return;
          const code = this.keyCode;
          this.stopHelper();
          this.lastStartFailureAt = 0;
          this.startLinuxEvdev(code);
        }, 800);
      });
      this.inputWatcher.on('error', () => this.unwatchInputDevices());
    } catch {
      this.inputWatcher = null;
    }
  }

  private unwatchInputDevices(): void {
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = null;
    try {
      this.inputWatcher?.close();
    } catch {
      // ignore
    }
    this.inputWatcher = null;
  }

  private startLinuxEvdev(domCode: string): void {
    const evdevKey = domCodeToEvdevKey(domCode);
    this.evdevKey = evdevKey;
    if (evdevKey === null) return;

    const devices = this.findDevices(evdevKey);
    if (devices.length === 0) {
      this.lastStartFailureAt = Date.now();
      return;
    }

    const gen = ++this.generation;
    let child: EvdevHelperHandle;
    try {
      child = this.spawnHelper(evdevKey, devices);
    } catch {
      this.lastStartFailureAt = Date.now();
      return;
    }
    this.helper = child;
    this.activeDeviceCount = devices.length;

    let lineBuf = '';
    child.stdout?.on('data', (raw: Buffer | string) => {
      if (gen !== this.generation) return;
      lineBuf += typeof raw === 'string' ? raw : raw.toString('utf8');
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) this.handleHelperLine(line, domCode, evdevKey);
        nl = lineBuf.indexOf('\n');
      }
    });

    const onDown = () => {
      if (gen !== this.generation) return;
      // The helper exited on its own (no python3, no permission...): back off before retrying.
      this.lastStartFailureAt = Date.now();
      this.helper = null;
      this.activeDeviceCount = 0;
      this.releaseIfHeld();
    };
    child.on('error', onDown);
    child.on('exit', onDown);
    child.on('close', onDown);
  }

  private handleHelperLine(line: string, domCode: string, evdevKey: number): void {
    let msg: { ready?: number; dev?: string; value?: number; detach?: string };
    try {
      msg = JSON.parse(line) as { ready?: number; dev?: string; value?: number; detach?: string };
    } catch {
      return;
    }

    if (typeof msg.ready === 'number') {
      this.activeDeviceCount = msg.ready;
      if (msg.ready > 0) {
        console.log(
          `[PushToTalk] evdev epoll monitor active for ${domCode} (KEY_${evdevKey}) across ${msg.ready} device(s)`
        );
      }
      return;
    }

    if (typeof msg.detach === 'string') {
      this.activeDeviceCount = Math.max(0, this.activeDeviceCount - 1);
      if (this.pressedDevices.delete(msg.detach) && this.pressedDevices.size === 0) {
        this.releaseIfHeld();
      }
      return;
    }

    if (typeof msg.dev === 'string' && typeof msg.value === 'number') {
      this.handleEvdevValue(msg.dev, msg.value);
    }
  }

  private releaseIfHeld(): void {
    this.pressedDevices.clear();
    if (this.emittedDown) {
      this.emittedDown = false;
      this.onEvent({ kind: 'up', code: this.keyCode, source: 'evdev' });
    }
  }

  private handleEvdevValue(devPath: string, value: number): void {
    if (value === 1) {
      const wasHeld = this.pressedDevices.size > 0;
      this.pressedDevices.add(devPath);
      if (!wasHeld && this.isWindowFocused()) {
        this.emittedDown = true;
        this.onEvent({ kind: 'down', code: this.keyCode, source: 'evdev' });
      }
    } else if (value === 0) {
      this.pressedDevices.delete(devPath);
      if (this.pressedDevices.size === 0 && this.emittedDown) {
        this.emittedDown = false;
        this.onEvent({ kind: 'up', code: this.keyCode, source: 'evdev' });
      }
    }
    // value === 2 is hardware auto-repeat — intentionally ignored while held.
  }

  stop(): void {
    this.unwatchInputDevices();
    this.stopHelper();
    this.enabled = false;
    this.evdevKey = null;
  }

  /** Ends the helper process but keeps the settings (used to restart it on device changes). */
  private stopHelper(): void {
    this.generation += 1;
    this.releaseIfHeld();
    const child = this.helper;
    this.helper = null;
    this.activeDeviceCount = 0;
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      try {
        child.unref?.();
      } catch {
        // ignore
      }
    }
  }
}

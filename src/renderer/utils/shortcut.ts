/**
 * Keyboard shortcuts stored as strings like "Ctrl+Shift+Space": modifiers in the fixed order
 * Ctrl, Alt, Shift, Meta, then one key named from `KeyboardEvent.code` so the layout and the
 * Shift state don't change the name ("KeyA" → "A", "Digit1" → "1", "Space", "F5").
 */

export const DEFAULT_DICTATION_SHORTCUT = 'Ctrl+Shift+Space';
/** Push-to-talk key (a KeyboardEvent.code): hold to record, release to transcribe. */
export const DEFAULT_PUSH_TO_TALK_KEY = 'CapsLock';
/**
 * Default push-to-talk key on macOS. macOS latches Caps Lock in hardware and does not fire a
 * keyUp event when the user lifts their finger, so Right Option (`AltRight`) is used instead.
 */
export const DEFAULT_MAC_PUSH_TO_TALK_KEY = 'AltRight';

export function isMacPlatform(): boolean {
  if (typeof navigator !== 'undefined') {
    const plat = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform
      || navigator.platform
      || navigator.userAgent
      || '';
    return /mac/i.test(plat);
  }
  const proc = (globalThis as { process?: { platform?: string } }).process;
  if (typeof proc?.platform === 'string') {
    return proc.platform === 'darwin';
  }
  return false;
}

export function defaultPushToTalkKey(isMac = false): string {
  return isMac ? DEFAULT_MAC_PUSH_TO_TALK_KEY : DEFAULT_PUSH_TO_TALK_KEY;
}

/**
 * Resolves the active push-to-talk key code for the current platform.
 * On macOS, falls back from `CapsLock` to `AltRight` because macOS does not report physical
 * key-release for Caps Lock in Chromium, which leaves push-to-talk stuck held.
 */
export function resolveEffectivePushToTalkKey(raw: string | undefined, isMac = false): string {
  const trimmed = raw?.trim();
  if (isMac) {
    if (!trimmed || trimmed === 'CapsLock') return DEFAULT_MAC_PUSH_TO_TALK_KEY;
    return trimmed;
  }
  return trimmed || DEFAULT_PUSH_TO_TALK_KEY;
}

/** A readable name for a push-to-talk key code ("CapsLock" -> "Caps Lock", "AltRight" -> "Right Alt"). */
export function pushToTalkKeyLabel(code: string, isMac = false): string {
  const side = code.match(/^(Alt|Control|Shift|Meta)(Left|Right)$/);
  if (side) {
    const mod =
      side[1] === 'Control'
        ? 'Ctrl'
        : side[1] === 'Alt'
          ? isMac
            ? 'Option'
            : 'Alt'
          : side[1] === 'Meta'
            ? isMac
              ? 'Command'
              : 'Super'
            : side[1];
    return `${side[2]} ${mod}`;
  }
  if (code === 'CapsLock') return 'Caps Lock';
  if (code === 'ScrollLock') return 'Scroll Lock';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code.replace(/([a-z])([A-Z])/g, '$1 $2');
}

const MODIFIER_CODES = new Set([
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
  return MODIFIER_CODES.has(code);
}

export interface ShortcutEventLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

export function keyNameFromCode(code: string, key: string): string | null {
  if (!code || MODIFIER_CODES.has(code)) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  const named: Record<string, string> = {
    Space: 'Space',
    Enter: 'Enter',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Insert: 'Insert',
    Delete: 'Delete',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
  };
  if (named[code]) return named[code];
  if (/^Numpad/.test(code)) return code;
  return key && key.length === 1 ? key.toUpperCase() : null;
}

/** The shortcut string for a key event, or null for a lone modifier press. */
export function shortcutFromEvent(e: ShortcutEventLike): string | null {
  const keyName = keyNameFromCode(e.code, e.key);
  if (!keyName) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  parts.push(keyName);
  return parts.join('+');
}

/**
 * Whether a recorded combination is acceptable as a global in-window shortcut: it needs a
 * modifier (other than Shift alone) so typing in a composer can't trigger it; F-keys may stand alone.
 */
export function isUsableShortcut(shortcut: string): boolean {
  const parts = shortcut.split('+');
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (/^F\d+$/.test(key)) return true;
  return mods.some((m) => m === 'Ctrl' || m === 'Alt' || m === 'Meta');
}

export function matchesShortcut(e: ShortcutEventLike, shortcut: string | undefined): boolean {
  if (!shortcut) return false;
  return shortcutFromEvent(e) === shortcut;
}

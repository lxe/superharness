import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { IconButton } from '../ui';
import { isMacPlatform, isUsableShortcut, shortcutFromEvent } from '../utils/shortcut';

const KEYCAP_BASE_CLS =
  'h-8 min-w-[140px] px-3 rounded-lg inline-flex items-center justify-center font-mono text-caption transition-all cursor-pointer select-none focus:outline-none focus-visible:shadow-none focus-visible:ring-1 focus-visible:ring-white/20';

const KEYCAP_RECORDING_CLS =
  'bg-surface-bubble text-ink-primary ring-1 ring-white/20 shadow-[0_1px_2px_rgba(0,0,0,0.28),inset_0_1px_0_rgba(255,255,255,0.08)]';

const KEYCAP_IDLE_CLS =
  'bg-surface-raised hover:bg-surface-bubble text-ink-secondary hover:text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.24),inset_0_1px_0_rgba(255,255,255,0.06)]';

interface Props {
  value: string;
  defaultValue: string;
  onChange: (next: string) => void;
}

/** Click, then press a key combination; Esc cancels. Renders like the app's other kbd chips. */
export const ShortcutRecorder: React.FC<Props> = ({ value, defaultValue, onChange }) => {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!recording) return;
    window.superHarness?.setShortcutRecording?.(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        setRecording(false);
        setHint(null);
        return;
      }
      const combo = shortcutFromEvent(e);
      if (!combo) return; // modifiers only so far
      if (!isUsableShortcut(combo)) {
        setHint('Include Ctrl, Alt or Meta');
        return;
      }
      onChange(combo);
      setRecording(false);
      setHint(null);
    };
    const onDown = (e: MouseEvent) => {
      if (!btnRef.current?.contains(e.target as Node)) {
        setRecording(false);
        setHint(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.superHarness?.setShortcutRecording?.(false);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [recording, onChange]);

  return (
    <div className="flex items-center gap-1.5" data-shortcut-recorder="">
      {hint && <span className="text-micro text-ink-faint">{hint}</span>}
      <button
        ref={btnRef}
        type="button"
        onClick={() => setRecording((v) => !v)}
        aria-label="Record dictation shortcut"
        className={`${KEYCAP_BASE_CLS} ${recording ? KEYCAP_RECORDING_CLS : KEYCAP_IDLE_CLS}`}
      >
        <span className="leading-none sh-cap-center">{recording ? 'Press keys…' : value}</span>
      </button>
      <IconButton
        label="Reset to default"
        disabled={value === defaultValue}
        onClick={() => onChange(defaultValue)}
      >
        <RotateCcw className="w-3.5 h-3.5" />
      </IconButton>
    </div>
  );
};

interface SingleKeyRecorderProps {
  value: string;
  defaultValue: string;
  formatValue: (code: string) => string;
  ariaLabel?: string;
  onChange: (nextCode: string) => void;
}

/**
 * Click, then press any single key (Caps Lock, Right Alt, F13…) to record its KeyboardEvent.code.
 * Shares the exact keycap surface and reset control with `ShortcutRecorder`.
 */
export const SingleKeyRecorder: React.FC<SingleKeyRecorderProps> = ({
  value,
  defaultValue,
  formatValue,
  ariaLabel = 'Record key',
  onChange,
}) => {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const isMac = isMacPlatform();

  useEffect(() => {
    if (!recording) return;
    window.superHarness?.setShortcutRecording?.(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === 'Escape' || e.key === 'Escape') {
        setRecording(false);
        setHint(null);
        return;
      }
      if (isMac && e.code === 'CapsLock') {
        setHint('Caps Lock can’t detect key release on macOS');
        return;
      }
      // Only keys nobody types with can be held to talk: modifiers, locks and function keys.
      // A letter, Space or Enter would stop working in every text field.
      if (!e.code || !isHoldableKey(e.code, isMac)) return;
      onChange(e.code);
      setRecording(false);
      setHint(null);
    };
    const onDown = (e: MouseEvent) => {
      if (!btnRef.current?.contains(e.target as Node)) {
        setRecording(false);
        setHint(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.superHarness?.setShortcutRecording?.(false);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [recording, onChange, isMac]);

  return (
    <div className="flex items-center gap-1.5" data-shortcut-recorder="">
      {hint && <span className="text-micro text-ink-faint">{hint}</span>}
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          setRecording((v) => !v);
          setHint(null);
        }}
        aria-label={ariaLabel}
        className={`${KEYCAP_BASE_CLS} ${recording ? KEYCAP_RECORDING_CLS : KEYCAP_IDLE_CLS}`}
      >
        <span className="leading-none sh-cap-center">
          {recording ? 'Press a key…' : formatValue(value)}
        </span>
      </button>
      <IconButton
        label="Reset to default"
        disabled={value === defaultValue}
        onClick={() => {
          setHint(null);
          onChange(defaultValue);
        }}
      >
        <RotateCcw className="w-3.5 h-3.5" />
      </IconButton>
    </div>
  );
};

/** Keys that can be the push-to-talk key: modifiers, lock keys, Pause, Menu and F-keys. */
export function isHoldableKey(code: string, isMac = false): boolean {
  if (isMac && code === 'CapsLock') return false;
  return /^(CapsLock|ScrollLock|NumLock|Pause|ContextMenu|F([1-9]|1[0-9]|2[0-4])|(Alt|Control|Shift|Meta)(Left|Right))$/.test(code);
}

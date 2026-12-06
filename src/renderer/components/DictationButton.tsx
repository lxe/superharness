import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import type { DictationSettings, LocalDictationState } from '../../shared/types';
import { getDictationReadiness, type DictationReadiness } from '../../shared/dictationReadiness';
import { Button, IconButton, PopoverSurface, WorkingOrb } from '../ui';
import {
  DEFAULT_DICTATION_SHORTCUT,
  isMacPlatform,
  isModifierKeyCode,
  matchesShortcut,
  resolveEffectivePushToTalkKey,
} from '../utils/shortcut';
import {
  captureEditableSnapshot,
  isTextEditable,
  restoreEditableSnapshot,
  type EditableSnapshot,
  type TextEditableElement,
} from '../utils/shortcutGuard';

/**
 * Desktop dictation: a mic button in each composer. Tap to record (live level bars and a stop
 * mark), tap again to stop and transcribe; the text lands at the cursor. Esc cancels. Audio goes
 * to the main process over IPC, which proxies it to settings.dictation like /api/dictate does.
 */

const DEFAULT_UNREADY: DictationReadiness = {
  ready: false,
  code: 'not_configured',
  reason: 'Dictation isn’t enabled yet. Enable built-in dictation or configure a server in Settings.',
  openSettings: true,
};

interface DictationContextValue {
  settings?: DictationSettings;
  readiness: DictationReadiness;
  openSetup: () => void;
  notifyHoldEnded: (composerId: string) => void;
}

const DictationContext = createContext<DictationContextValue>({
  readiness: DEFAULT_UNREADY,
  openSetup: () => {},
  notifyHoldEnded: () => {},
});

interface RegisteredComposer {
  id: string;
  textarea: () => HTMLTextAreaElement | null;
  setValue: (next: string) => void;
  isActive: () => boolean;
  toggle: () => void;
  beginHold: () => boolean;
  endHold: () => void;
  cancelHold: () => void;
}

/** Mounted composers, so the shortcut can find the one to record into. */
const composers = new Map<string, RegisteredComposer>();
let lastFocusedComposerId: string | null = null;
/** Bumped whenever real dictated text is inserted, cancelling any pending pre-hold rollbacks. */
let dictationInsertGen = 0;

function restoreRegisteredComposer(el: TextEditableElement, value: string): boolean {
  for (const c of composers.values()) {
    if (c.textarea() === el) {
      c.setValue(value);
      return true;
    }
  }
  return false;
}

function matchesPushToTalkDomEvent(e: KeyboardEvent, pttKey: string): boolean {
  if (!pttKey) return false;
  if (e.code === pttKey) return true;
  // Some layouts map Caps Lock to Compose (it then arrives with an empty code): accept that,
  // but not a Compose key elsewhere (Right Alt, Menu), which reports its own code.
  if (pttKey === 'CapsLock' && (!e.code || e.code === 'CapsLock') && (e.key === 'Compose' || e.key === 'CapsLock')) return true;
  return false;
}

function hasCompetingModifierDomEvent(e: KeyboardEvent, pttKey: string): boolean {
  if (pttKey.startsWith('Alt')) return e.ctrlKey || e.metaKey;
  if (pttKey.startsWith('Control')) return e.altKey || e.metaKey;
  if (pttKey.startsWith('Meta') || pttKey.startsWith('OS')) return e.ctrlKey || e.altKey;
  if (pttKey.startsWith('Shift')) return e.ctrlKey || e.altKey || e.metaKey;
  return false;
}

function pickShortcutTarget(): RegisteredComposer | null {
  const all = [...composers.values()];
  const active = all.find((c) => c.isActive());
  if (active) return active;
  const focused = all.find((c) => {
    const el = c.textarea();
    return el && (document.activeElement === el || el.contains(document.activeElement));
  });
  if (focused) return focused;
  const last = lastFocusedComposerId ? composers.get(lastFocusedComposerId) : undefined;
  if (last && last.textarea()?.isConnected) return last;
  return all[0] ?? null;
}

export const DictationProvider: React.FC<{
  settings?: DictationSettings;
  openSetup: () => void;
  children: React.ReactNode;
}> = ({ settings, openSetup, children }) => {
  const [localState, setLocalState] = useState<LocalDictationState | null>(null);
  const clearHoldRef = useRef<((composerId?: string) => void) | null>(null);

  useEffect(() => {
    let alive = true;
    const bridge = typeof window !== 'undefined' ? window.superHarness : undefined;
    if (typeof bridge?.getLocalDictationState === 'function') {
      void bridge
        .getLocalDictationState()
        .then((st) => {
          if (alive) setLocalState(st);
        })
        .catch(() => {});
    }
    const unsub =
      typeof bridge?.onLocalDictationState === 'function'
        ? bridge.onLocalDictationState((st) => {
            if (alive) setLocalState(st);
          })
        : undefined;
    return () => {
      alive = false;
      unsub?.();
    };
  }, []);

  const readiness = useMemo(() => getDictationReadiness(settings, localState), [settings, localState]);
  const notifyHoldEnded = useCallback((composerId: string) => {
    clearHoldRef.current?.(composerId);
  }, []);

  const shortcut = settings?.shortcut || DEFAULT_DICTATION_SHORTCUT;

  // Toggle shortcut: ONLY registered when dictation is enabled, downloaded, warmed, and ready.
  useEffect(() => {
    if (!readiness.ready) return;
    let suppressedCode: string | null = null;
    let suppressUntil = 0;
    let toggleSnap: EditableSnapshot | null = null;
    const timers = new Set<number>();

    const scheduleRollback = (snap: EditableSnapshot | null) => {
      if (!snap) return;
      for (const delay of [0, 32]) {
        const t = window.setTimeout(() => {
          timers.delete(t);
          restoreEditableSnapshot(snap, restoreRegisteredComposer);
        }, delay);
        timers.add(t);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!matchesShortcut(e, shortcut)) return;
      // A shortcut field being recorded in Settings gets the keys instead.
      if ((e.target as HTMLElement | null)?.closest?.('[data-shortcut-recorder]')) return;
      const target = pickShortcutTarget();
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      suppressedCode = e.code;
      suppressUntil = Date.now() + 300;
      const snap = captureEditableSnapshot(document.activeElement);
      toggleSnap = snap;
      scheduleRollback(snap);
      if (e.repeat) return;
      target.textarea()?.focus();
      target.toggle();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (suppressedCode && e.code === suppressedCode) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        suppressedCode = null;
      }
    };
    const onBlockMutation = (e: Event) => {
      if (Date.now() >= suppressUntil) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (toggleSnap) restoreEditableSnapshot(toggleSnap, restoreRegisteredComposer);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('keypress', onBlockMutation, true);
    window.addEventListener('beforeinput', onBlockMutation, true);
    window.addEventListener('compositionstart', onBlockMutation, true);
    window.addEventListener('compositionupdate', onBlockMutation, true);
    return () => {
      for (const t of timers) window.clearTimeout(t);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('keypress', onBlockMutation, true);
      window.removeEventListener('beforeinput', onBlockMutation, true);
      window.removeEventListener('compositionstart', onBlockMutation, true);
      window.removeEventListener('compositionupdate', onBlockMutation, true);
    };
  }, [shortcut, readiness.ready]);

  // Push to talk: hold the key to record, release it to stop and transcribe.
  // ONLY active when dictation is enabled, downloaded, warmed, and ready.
  // Primary input on Electron comes from the main process (`evdev` on Linux when readable,
  // bypassing Wayland/fcitx5/compose:caps IME swallowing; `before-input-event` otherwise).
  const isMac = isMacPlatform();
  const pushToTalk = Boolean(settings?.pushToTalk);
  const pttKey = resolveEffectivePushToTalkKey(settings?.pushToTalkKey, isMac);
  useEffect(() => {
    if (!pushToTalk || !readiness.ready) {
      clearHoldRef.current = null;
      return;
    }
    if (isMac && pttKey === 'CapsLock') {
      clearHoldRef.current = null;
      return;
    }

    const isModifierPtt = isModifierKeyCode(pttKey);
    let held: RegisteredComposer | null = null;
    let heldByNative = false;
    let holdSnapshot: EditableSnapshot | null = null;
    let holdInsertGen = 0;
    let preCompSnapshot: EditableSnapshot | null = null;
    let suppressUntil = 0;
    const timers = new Set<number>();

    const isRecordingShortcut = (target?: EventTarget | null) => {
      const el = (target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      return Boolean(el?.closest?.('[data-shortcut-recorder]'));
    };

    // Bounded edge-only suppression for non-modifier PTT keys (e.g. Linux CapsLock -> Compose).
    // Never tied permanently to `Boolean(held)` so a missed keyUp can NEVER brick the keyboard.
    const isSuppressing = () => !isModifierPtt && Date.now() < suppressUntil;

    const rollbackSnapshot = (snap: EditableSnapshot | null, expectedInsertGen = holdInsertGen) => {
      if (!snap || dictationInsertGen !== expectedInsertGen) return;
      restoreEditableSnapshot(snap, restoreRegisteredComposer);
    };

    const clearHoldState = (composerId?: string) => {
      if (composerId && held && held.id !== composerId) return;
      held = null;
      heldByNative = false;
      holdSnapshot = null;
      suppressUntil = 0;
    };
    clearHoldRef.current = clearHoldState;

    const triggerDown = (fromNative: boolean) => {
      if (isRecordingShortcut()) return;
      // Self-heal if a prior hold ended without a matching keyUp (e.g. Esc or mic error).
      if (held && !held.isActive()) {
        clearHoldState();
      }
      if (held) return;
      const target = pickShortcutTarget();
      if (!target) return;

      let snap: EditableSnapshot | null = null;
      const gen = dictationInsertGen;

      if (!isModifierPtt) {
        // Capture clean pre-key snapshot for non-modifier keys (e.g. Linux CapsLock -> Compose).
        const activeEl = document.activeElement;
        const freshSnap = captureEditableSnapshot(activeEl);
        snap =
          preCompSnapshot &&
          freshSnap &&
          preCompSnapshot.el === freshSnap.el &&
          Date.now() - preCompSnapshot.capturedAt < 600
            ? preCompSnapshot
            : freshSnap;
      }

      const started = target.beginHold();
      if (!started) return;

      held = target;
      heldByNative = fromNative;
      holdSnapshot = snap;
      holdInsertGen = gen;

      if (snap && !isModifierPtt) {
        suppressUntil = Date.now() + 180;
        // Blurring disables Wayland `text-input-v3` while CapsLock is pressed,
        // instructing fcitx5/IBus to discard any pending Compose sequence immediately.
        snap.el.blur();
        rollbackSnapshot(snap, gen);
        for (const delay of [0, 36]) {
          const t = window.setTimeout(() => {
            timers.delete(t);
            rollbackSnapshot(snap, gen);
          }, delay);
          timers.add(t);
        }
      }
    };

    const triggerUp = () => {
      if (!held) return;
      const target = held;
      const snap = holdSnapshot;
      const gen = holdInsertGen;
      held = null;
      heldByNative = false;
      holdSnapshot = null;
      suppressUntil = isModifierPtt ? 0 : Date.now() + 80;

      if (snap && !isModifierPtt) {
        rollbackSnapshot(snap, gen);
      }
      target.endHold();

      if (snap && !isModifierPtt) {
        for (const delay of [0, 40]) {
          const t = window.setTimeout(() => {
            timers.delete(t);
            rollbackSnapshot(snap, gen);
          }, delay);
          timers.add(t);
        }
        // Return focus & caret once key-release / IME settle has passed (if nothing else took focus
        // and dictation hasn't already inserted text).
        const restoreFocusTimer = window.setTimeout(() => {
          timers.delete(restoreFocusTimer);
          if (held || dictationInsertGen !== gen) return;
          const cur = document.activeElement;
          if (
            snap.el.isConnected &&
            (!cur || cur === document.body || cur === document.documentElement)
          ) {
            snap.el.focus();
            if (snap.selectionStart !== null && snap.selectionEnd !== null) {
              try {
                snap.el.setSelectionRange(snap.selectionStart, snap.selectionEnd);
              } catch {
                // ignore
              }
            }
          }
        }, 85);
        timers.add(restoreFocusTimer);
      }
    };

    const offNative = window.superHarness?.onPushToTalkEvent?.((ev) => {
      if (ev.code !== pttKey) return;
      if (ev.kind === 'down') {
        // Only the evdev helper sees the key-up outside the window; a before-input press
        // still needs the blur fallback to stop recording on Alt-Tab / system dialogs.
        triggerDown(ev.source === 'evdev');
      } else if (ev.kind === 'up') {
        triggerUp();
      }
    });

    const onDown = (e: KeyboardEvent) => {
      if (isRecordingShortcut(e.target)) return;
      if (!matchesPushToTalkDomEvent(e, pttKey)) {
        if (held) {
          if (e.key === 'Escape' || e.code === 'Escape') {
            const target = held;
            clearHoldState();
            target.cancelHold();
          } else if (!held.isActive()) {
            clearHoldState();
          }
        }
        return;
      }
      if (!isModifierPtt) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      } else if (hasCompetingModifierDomEvent(e, pttKey)) {
        return;
      }
      if (e.repeat || heldByNative) return;
      triggerDown(false);
    };
    const onUp = (e: KeyboardEvent) => {
      if (!matchesPushToTalkDomEvent(e, pttKey) || isRecordingShortcut(e.target)) return;
      if (!isModifierPtt && (held || heldByNative)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
      if (heldByNative) return;
      triggerUp();
    };
    const onCompositionStart = (e: Event) => {
      if (isModifierPtt || isRecordingShortcut(e.target)) return;
      if (isSuppressing()) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (isTextEditable(e.target)) e.target.blur();
        rollbackSnapshot(holdSnapshot);
        return;
      }
      // Record the clean pre-composition value so if this composition was triggered by
      // CapsLock -> Compose right before evdev's `down` arrives, we can revert cleanly.
      const snap = captureEditableSnapshot(e.target);
      if (snap) preCompSnapshot = snap;
    };
    const onBlockWhileHeld = (e: Event) => {
      if (!isSuppressing() || isRecordingShortcut(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      rollbackSnapshot(holdSnapshot);
    };
    // Releasing the key in another window or macOS permission dialog would leave it recording;
    // stop immediately when focus leaves or the tab/window hides.
    const onBlur = () => {
      if (!heldByNative && held) {
        triggerUp();
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden && !heldByNative && held) {
        triggerUp();
      }
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    if (!isModifierPtt) {
      window.addEventListener('keypress', onBlockWhileHeld, true);
      window.addEventListener('beforeinput', onBlockWhileHeld, true);
      window.addEventListener('compositionstart', onCompositionStart, true);
      window.addEventListener('compositionupdate', onBlockWhileHeld, true);
      window.addEventListener('compositionend', onBlockWhileHeld, true);
    }
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      for (const t of timers) window.clearTimeout(t);
      if (held) {
        const target = held;
        clearHoldState();
        target.cancelHold();
      }
      clearHoldRef.current = null;
      offNative?.();
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      if (!isModifierPtt) {
        window.removeEventListener('keypress', onBlockWhileHeld, true);
        window.removeEventListener('beforeinput', onBlockWhileHeld, true);
        window.removeEventListener('compositionstart', onCompositionStart, true);
        window.removeEventListener('compositionupdate', onBlockWhileHeld, true);
        window.removeEventListener('compositionend', onBlockWhileHeld, true);
      }
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [pushToTalk, pttKey, readiness.ready, isMac]);

  return (
    <DictationContext.Provider value={{ settings, readiness, openSetup, notifyHoldEnded }}>
      {children}
    </DictationContext.Provider>
  );
};

type Phase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'recording' }
  | { kind: 'transcribing' }
  | { kind: 'notice'; message: string; setup?: boolean };

const BAR_COUNT = 5;
const BAR_MIN_HEIGHT = 3;
const BAR_MAX_HEIGHT = 13;
const BAR_VIEWBOX_HEIGHT = 14;
const BAR_WIDTH = 2;
const BAR_PITCH = 4;
const BAR_OFFSET_X = 1;
const MIN_RECORDING_MS = 250;

function pickMimeType(): string {
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

/** Inserts `text` at the textarea's selection, adding a space where words would touch. */
export function insertAtSelection(
  value: string,
  start: number,
  end: number,
  text: string
): { next: string; caret: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
  const insert = `${lead}${text}${trail}`;
  return { next: before + insert + after, caret: before.length + lead.length + text.length };
}

interface DictationButtonProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (next: string) => void;
}

const PREFERRED_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  channelCount: 1,
};

function isPermissionDeniedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return name === 'NotAllowedError' || name === 'PermissionDeniedError';
}

export function formatMicrophoneError(err: unknown): string {
  if (isPermissionDeniedError(err)) return 'Microphone access was denied.';
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'Microphone is busy or reconnecting — try again.';
  }
  return 'No microphone available.';
}

/**
 * Acquires a live microphone stream resiliently across USB hotplugs on Linux/PipeWire
 * and macOS: tries preferred mono voice-processed constraints first, falls back to
 * unconstrained default audio, and finally forces Chromium's AudioService to re-enumerate
 * `audioinput` devices so a freshly reconnected USB mic is picked up without restarting.
 */
export async function acquireMicrophoneStream(
  mediaDevices: Pick<MediaDevices, 'getUserMedia' | 'enumerateDevices'> = navigator.mediaDevices,
  settleDelayMs = 150
): Promise<MediaStream> {
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
    const err = new Error('MediaDevices API unavailable');
    err.name = 'NotFoundError';
    throw err;
  }

  let lastErr: unknown;
  try {
    return await mediaDevices.getUserMedia({ audio: PREFERRED_AUDIO_CONSTRAINTS });
  } catch (err) {
    if (isPermissionDeniedError(err)) throw err;
    lastErr = err;
  }

  // Fallback 1: drop mono/APM constraints (some freshly reconnected stereo USB mics reject them)
  try {
    return await mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    if (isPermissionDeniedError(err)) throw err;
    lastErr = err;
  }

  // Fallback 2: force AudioService device re-enumeration after hotplug and try live audioinput IDs
  if (typeof mediaDevices.enumerateDevices === 'function') {
    if (settleDelayMs > 0) {
      await new Promise((r) => setTimeout(r, settleDelayMs));
    }
    try {
      const devices = await mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput' && Boolean(d.deviceId));
      // Prefer 'default' first, then explicit concrete devices (skip 'communications' duplicates)
      const ordered = [
        ...inputs.filter((d) => d.deviceId === 'default'),
        ...inputs.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications'),
      ];
      for (const dev of ordered) {
        try {
          return await mediaDevices.getUserMedia({
            audio: { deviceId: { exact: dev.deviceId } },
          });
        } catch (err) {
          if (isPermissionDeniedError(err)) throw err;
          lastErr = err;
        }
      }
    } catch (err) {
      if (isPermissionDeniedError(err)) throw err;
      lastErr = err;
    }
  }

  throw lastErr ?? Object.assign(new Error('No microphone available'), { name: 'NotFoundError' });
}

export const DictationButton: React.FC<DictationButtonProps> = ({ textareaRef, value, onChange }) => {
  const { settings, readiness, openSetup, notifyHoldEnded } = useContext(DictationContext);
  const ready = readiness.ready;
  const shortcut = settings?.shortcut || DEFAULT_DICTATION_SHORTCUT;
  const id = useId();

  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const barRectRefs = useRef<Array<SVGRectElement | null>>([]);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const readinessRef = useRef(readiness);
  readinessRef.current = readiness;
  const releaseRequestedRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const recRef = useRef<{
    stream: MediaStream;
    recorder: MediaRecorder;
    ctx: AudioContext;
    raf: number;
    chunks: Blob[];
    startedAt: number;
    cancelled: boolean;
  } | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const showNotice = useCallback((message: string, setup = false) => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setPhase({ kind: 'notice', message, setup });
    if (!setup) {
      noticeTimer.current = window.setTimeout(() => {
        setPhase((p) => (p.kind === 'notice' ? { kind: 'idle' } : p));
      }, 4000);
    }
  }, []);

  const teardown = useCallback(() => {
    notifyHoldEnded(id);
    const rec = recRef.current;
    recRef.current = null;
    if (!rec) return;
    cancelAnimationFrame(rec.raf);
    rec.stream.getTracks().forEach((t) => t.stop());
    void rec.ctx.close().catch(() => {});
  }, [id, notifyHoldEnded]);

  const insertText = useCallback(
    (text: string) => {
      dictationInsertGen += 1;
      const el = textareaRef.current;
      const cur = valueRef.current;
      const start = el ? el.selectionStart : cur.length;
      const end = el ? el.selectionEnd : cur.length;
      const { next, caret } = insertAtSelection(cur, start, end, text);
      onChangeRef.current(next);
      requestAnimationFrame(() => {
        const t = textareaRef.current;
        if (!t) return;
        t.focus();
        t.setSelectionRange(caret, caret);
      });
    },
    [textareaRef]
  );

  const start = useCallback(async () => {
    if (!readiness.ready) {
      notifyHoldEnded(id);
      showNotice(
        readiness.reason || 'Dictation isn’t enabled yet. Set it up in Settings → Dictation.',
        Boolean(readiness.openSettings ?? true)
      );
      return;
    }
    setPhase({ kind: 'starting' });
    let stream: MediaStream;
    try {
      stream = await acquireMicrophoneStream();
    } catch (err) {
      console.warn('[Dictation] getUserMedia failed:', err instanceof Error ? `${err.name}: ${err.message}` : err);
      notifyHoldEnded(id);
      showNotice(formatMicrophoneError(err));
      return;
    }
    if (
      phaseRef.current.kind !== 'starting' ||
      releaseRequestedRef.current ||
      !readinessRef.current.ready
    ) {
      // Cancelled (Esc), push-to-talk key released, or dictation became unready while mic opened.
      releaseRequestedRef.current = false;
      stream.getTracks().forEach((t) => t.stop());
      notifyHoldEnded(id);
      if (!readinessRef.current.ready) {
        showNotice(
          readinessRef.current.reason || 'Dictation isn’t ready.',
          Boolean(readinessRef.current.openSettings ?? true)
        );
      } else {
        setPhase({ kind: 'idle' });
      }
      return;
    }
    const mimeType = pickMimeType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.6;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    const rec = { stream, recorder, ctx, raf: 0, chunks: [] as Blob[], startedAt: Date.now(), cancelled: false };
    recRef.current = rec;

    // If the USB mic is unplugged mid-recording, tear down cleanly instead of hanging.
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (recRef.current === rec && !rec.cancelled) {
          rec.cancelled = true;
          teardown();
          showNotice('Microphone disconnected.');
        }
      };
    }

    const targetLevels = new Array<number>(BAR_COUNT).fill(0);
    const displayLevels = new Array<number>(BAR_COUNT).fill(0);
    let lastSample = 0;
    const tick = (now: number) => {
      rec.raf = requestAnimationFrame(tick);
      if (now - lastSample >= 55) {
        lastSample = now;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.min(1, Math.pow(Math.sqrt(sum / buf.length) * 4.2, 0.85));
        for (let i = 0; i < BAR_COUNT - 1; i++) {
          targetLevels[i] = targetLevels[i + 1];
        }
        targetLevels[BAR_COUNT - 1] = rms;
      }
      for (let i = 0; i < BAR_COUNT; i++) {
        displayLevels[i] += (targetLevels[i] - displayLevels[i]) * 0.28;
        const rect = barRectRefs.current[i];
        if (!rect) continue;
        const h = BAR_MIN_HEIGHT + displayLevels[i] * (BAR_MAX_HEIGHT - BAR_MIN_HEIGHT);
        const y = (BAR_VIEWBOX_HEIGHT - h) / 2;
        rect.setAttribute('height', h.toFixed(2));
        rect.setAttribute('y', y.toFixed(2));
      }
    };
    rec.raf = requestAnimationFrame(tick);

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) rec.chunks.push(e.data);
    };
    recorder.onerror = () => {
      rec.cancelled = true;
      teardown();
      showNotice('Recording stopped unexpectedly.');
    };
    recorder.onstop = async () => {
      const durationMs = Date.now() - rec.startedAt;
      teardown();
      if (rec.cancelled) {
        setPhase({ kind: 'idle' });
        return;
      }
      if (durationMs < MIN_RECORDING_MS || rec.chunks.length === 0) {
        setPhase({ kind: 'idle' });
        return;
      }
      setPhase({ kind: 'transcribing' });
      try {
        const blob = new Blob(rec.chunks, { type: recorder.mimeType || 'audio/webm' });
        const audio = new Uint8Array(await blob.arrayBuffer());
        const res = await window.superHarness.transcribeAudio(audio, blob.type);
        if (!res.ok) {
          showNotice(res.error || 'Transcription failed.');
          return;
        }
        if (res.text?.trim()) insertText(res.text.trim());
        setPhase({ kind: 'idle' });
      } catch (err) {
        showNotice(err instanceof Error ? err.message : 'Transcription failed.');
      }
    };
    recorder.start(250);
    setPhase({ kind: 'recording' });
  }, [id, insertText, notifyHoldEnded, readiness.openSettings, readiness.ready, readiness.reason, showNotice, teardown]);

  const stop = useCallback(
    (cancel: boolean) => {
      notifyHoldEnded(id);
      const p = phaseRef.current;
      if (p.kind === 'starting' && cancel) {
        setPhase({ kind: 'idle' });
        return;
      }
      const rec = recRef.current;
      if (!rec) return;
      rec.cancelled = cancel;
      if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    },
    [id, notifyHoldEnded]
  );

  const beginHold = useCallback((): boolean => {
    if (!readiness.ready) return false;
    releaseRequestedRef.current = false;
    const p = phaseRef.current.kind;
    if (p === 'idle' || p === 'notice') {
      void start();
      return true;
    }
    return false;
  }, [readiness.ready, start]);

  const endHold = useCallback(() => {
    const p = phaseRef.current.kind;
    if (p === 'recording') {
      stop(false);
    } else if (p === 'starting') {
      releaseRequestedRef.current = true;
    }
  }, [stop]);

  const cancelHold = useCallback(() => {
    releaseRequestedRef.current = false;
    const p = phaseRef.current.kind;
    if (p === 'recording' || p === 'starting') {
      stop(true);
    }
  }, [stop]);

  // If dictation becomes unready while recording (e.g., server stops or errors), cancel cleanly.
  useEffect(() => {
    if (readiness.ready) return;
    const p = phaseRef.current.kind;
    if (p === 'recording' || p === 'starting') {
      stop(true);
      showNotice(
        readiness.reason || 'Dictation server stopped.',
        Boolean(readiness.openSettings ?? true)
      );
    }
  }, [readiness.ready, readiness.reason, readiness.openSettings, showNotice, stop]);

  const toggle = useCallback(() => {
    releaseRequestedRef.current = false;
    const p = phaseRef.current.kind;
    if (p === 'recording') stop(false);
    else if (p === 'starting') stop(true);
    else if (p === 'idle' || p === 'notice') void start();
  }, [start, stop]);

  // Register with the shortcut dispatcher and remember which composer was focused last.
  useEffect(() => {
    composers.set(id, {
      id,
      textarea: () => textareaRef.current,
      setValue: (next: string) => onChangeRef.current(next),
      isActive: () => phaseRef.current.kind === 'recording' || phaseRef.current.kind === 'starting',
      toggle,
      beginHold,
      endHold,
      cancelHold,
    });
    const el = textareaRef.current;
    const onFocus = () => {
      lastFocusedComposerId = id;
    };
    el?.addEventListener('focus', onFocus);
    return () => {
      notifyHoldEnded(id);
      composers.delete(id);
      if (lastFocusedComposerId === id) lastFocusedComposerId = null;
      el?.removeEventListener('focus', onFocus);
    };
  }, [id, textareaRef, toggle, beginHold, endHold, cancelHold, notifyHoldEnded]);

  // Esc cancels a recording (before any other Escape handler sees it).
  const recordingish = phase.kind === 'recording' || phase.kind === 'starting';
  useEffect(() => {
    if (!recordingish) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      stop(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recordingish, stop]);

  useEffect(
    () => () => {
      if (recRef.current) recRef.current.cancelled = true;
      recRef.current?.recorder.state !== 'inactive' && recRef.current?.recorder.stop();
      teardown();
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    },
    [teardown]
  );

  const notice = phase.kind === 'notice' ? phase : null;

  return (
    <div className="relative shrink-0 flex items-center">
      {phase.kind === 'recording' ? (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => stop(false)}
          title={`Stop and transcribe (${shortcut}) · Esc to cancel`}
          aria-label="Stop recording and transcribe"
          className="h-7 px-2.5 rounded-full inline-flex items-center gap-2 text-ink-primary bg-white/[0.1] hover:bg-white/[0.14] transition-colors cursor-pointer"
        >
          <svg
            width={BAR_OFFSET_X * 2 + BAR_COUNT * BAR_WIDTH + (BAR_COUNT - 1) * (BAR_PITCH - BAR_WIDTH)}
            height={BAR_VIEWBOX_HEIGHT}
            viewBox={`0 0 ${BAR_OFFSET_X * 2 + BAR_COUNT * BAR_WIDTH + (BAR_COUNT - 1) * (BAR_PITCH - BAR_WIDTH)} ${BAR_VIEWBOX_HEIGHT}`}
            aria-hidden="true"
            className="shrink-0"
          >
            {Array.from({ length: BAR_COUNT }, (_, i) => (
              <rect
                key={i}
                ref={(el) => {
                  barRectRefs.current[i] = el;
                }}
                x={BAR_OFFSET_X + i * BAR_PITCH}
                y={(BAR_VIEWBOX_HEIGHT - BAR_MIN_HEIGHT) / 2}
                width={BAR_WIDTH}
                height={BAR_MIN_HEIGHT}
                rx={BAR_WIDTH / 2}
                fill="currentColor"
              />
            ))}
          </svg>
          <svg
            width={10}
            height={10}
            viewBox="0 0 10 10"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect x={1} y={1} width={8} height={8} rx={2} fill="currentColor" />
          </svg>
        </button>
      ) : phase.kind === 'transcribing' || phase.kind === 'starting' ? (
        <IconButton
          ref={triggerRef}
          shape="circle"
          label={phase.kind === 'starting' ? 'Opening microphone' : 'Transcribing'}
          onClick={() => phase.kind === 'starting' && stop(true)}
        >
          <WorkingOrb tone="master" size="sm" />
        </IconButton>
      ) : (
        <IconButton
          ref={triggerRef}
          shape="circle"
          label={ready ? `Dictate (${shortcut})` : readiness.reason || 'Dictation isn’t enabled'}
          onClick={toggle}
          className={ready ? undefined : 'opacity-45 hover:opacity-100'}
        >
          <Mic className="w-4 h-4" strokeWidth={1.75} />
        </IconButton>
      )}

      {notice && (
        <PopoverSurface
          width="auto"
          onClose={() => setPhase({ kind: 'idle' })}
          ignoreRef={triggerRef}
          className="absolute right-0 bottom-full mb-2 z-50 w-64 p-3 space-y-2.5"
        >
          <p className="text-caption text-ink-secondary leading-snug">
            {notice.message}
          </p>
          {notice.setup && (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                setPhase({ kind: 'idle' });
                openSetup();
              }}
            >
              Open Dictation Settings
            </Button>
          )}
        </PopoverSurface>
      )}
    </div>
  );
};

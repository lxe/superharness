export type TextEditableElement = HTMLTextAreaElement | HTMLInputElement;

export interface EditableSnapshot {
  el: TextEditableElement;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  capturedAt: number;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

export function isTextEditable(el: EventTarget | null | undefined): el is TextEditableElement {
  if (!el || typeof el !== 'object') return false;
  const tag = (el as HTMLElement).tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

export function captureEditableSnapshot(
  el: EventTarget | null | undefined
): EditableSnapshot | null {
  if (!isTextEditable(el)) return null;
  return {
    el,
    value: el.value,
    selectionStart: el.selectionStart,
    selectionEnd: el.selectionEnd,
    capturedAt: Date.now(),
  };
}

/**
 * Restores an editable element's text and caret if a shortcut key or OS IME/Compose preedit
 * accidentally mutated it. Uses the native prototype value setter + bubbles `input` event so
 * both React controlled inputs and uncontrolled inputs revert cleanly without leaving stray text.
 */
export function restoreEditableSnapshot(
  snap: EditableSnapshot,
  onRegisteredRestore?: (el: TextEditableElement, value: string) => boolean
): boolean {
  const { el, value, selectionStart, selectionEnd } = snap;
  if (!el.isConnected) return false;
  if (el.value === value) return false;

  const handledByComposer = onRegisteredRestore ? onRegisteredRestore(el, value) : false;
  if (!handledByComposer || el.value !== value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    try {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } catch {
      // ignore synthetic event errors in non-DOM test environments
    }
  }

  if (selectionStart !== null && selectionEnd !== null) {
    try {
      el.setSelectionRange(selectionStart, selectionEnd);
    } catch {
      // ignore selection errors on unsupported input types
    }
  }
  return true;
}

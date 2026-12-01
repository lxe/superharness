/**
 * Scoped Select-All (`Ctrl+A` / `Cmd+A`) for viewer panels and transcript panes.
 *
 * Without scoping, pressing `Ctrl+A` / `Cmd+A` while focused in the File Preview drawer or a
 * conversation transcript selects the entire Electron window (sidebar + chat + preview).
 * Containers marked with `data-select-scope` (and optional outer `data-select-scope-root`)
 * capture Select All and restrict the DOM selection strictly to that pane's content while
 * leaving native `<input>`, `<textarea>`, and `[contenteditable]` Select All untouched.
 */

export function isSelectAllKeyEvent(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  code?: string;
}): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  return e.key.toLowerCase() === 'a' || e.code === 'KeyA';
}

export function isEditableElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest?.('[contenteditable="true"], [contenteditable=""]'));
}

function asElement(node: Node | null | undefined): Element | null {
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement ?? null;
}

export function resolveSelectAllScope(
  activeElement: Element | null | undefined,
  selectionAnchorNode: Node | null | undefined
): HTMLElement | null {
  if (isEditableElement(activeElement)) return null;

  const direct = activeElement?.closest?.('[data-select-scope]');
  if (direct) return direct as HTMLElement;

  const root = activeElement?.closest?.('[data-select-scope-root]');
  if (root) {
    const inner = root.querySelector?.('[data-select-scope]');
    if (inner) return inner as HTMLElement;
  }

  const selEl = asElement(selectionAnchorNode);
  if (selEl && !isEditableElement(selEl)) {
    const fromSel = selEl.closest?.('[data-select-scope]');
    if (fromSel) return fromSel as HTMLElement;
  }

  return null;
}

export function selectAllInElement(scope: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel) return false;
  const range = document.createRange();
  range.selectNodeContents(scope);
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

let installed = false;

export function installScopedSelectAll(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;

  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (!isSelectAllKeyEvent(e)) return;
      const sel = window.getSelection();
      const scope = resolveSelectAllScope(document.activeElement, sel?.anchorNode ?? null);
      if (!scope) return;
      e.preventDefault();
      e.stopPropagation();
      selectAllInElement(scope);
    },
    true
  );
}

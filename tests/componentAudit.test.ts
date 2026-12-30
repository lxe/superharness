import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');

function readRel(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Component-level UI & Electron overlay contract audit', () => {
  it('ensures every full-screen overlay and popover opts out of Electron drag regions (sh-no-drag)', () => {
    const overlayFiles = [
      'src/renderer/components/ImageLightbox.tsx',
      'src/renderer/components/SettingsModal.tsx',
      'src/renderer/ui/Modal.tsx',
      'src/renderer/ui/Menu.tsx',
    ];
    for (const file of overlayFiles) {
      const src = readRel(file);
      expect(src, `${file} must declare sh-no-drag so Electron drag regions cannot steal clicks`).toContain(
        'sh-no-drag'
      );
    }
    const css = readRel('src/renderer/styles.css');
    expect(css).toContain('[role="dialog"]');
    expect(css).toContain('-webkit-app-region: no-drag');
  });

  it('ensures all main window top bars share an identical h-12 seam height', () => {
    const headerFiles = [
      'src/renderer/components/Sidebar.tsx',
      'src/renderer/components/SessionHeader.tsx',
      'src/renderer/components/DraftSessionPane.tsx',
      'src/renderer/components/FilePreviewDrawer.tsx',
    ];
    for (const file of headerFiles) {
      const src = readRel(file);
      expect(src, `${file} top bar must use h-12 to align seamlessly across panes`).toMatch(
        /sh-drag-region h-12\b/
      );
    }
  });

  it('ensures ImageLightbox renders via portal and does not block empty-backdrop clicks', () => {
    const src = readRel('src/renderer/components/ImageLightbox.tsx');
    expect(src).toContain('createPortal');
    expect(src).toContain('Close preview (Esc)');
    // The full-width main image canvas wrapper must not swallow backdrop clicks
    expect(src).not.toMatch(/flex-1 w-full max-w-5xl[\s\S]{0,120}stopPropagation/);
  });

  it('ensures interactive popovers in Sidebar, SessionHeader, and DraftSessionPane wire onClose dismissal', () => {
    for (const file of [
      'src/renderer/components/Sidebar.tsx',
      'src/renderer/components/SessionHeader.tsx',
      'src/renderer/components/DraftSessionPane.tsx',
    ]) {
      const src = readRel(file);
      const popoverCount = (src.match(/<PopoverSurface\b/g) || []).length;
      const onCloseCount = (src.match(/<PopoverSurface[\s\S]{0,240}onClose=/g) || []).length;
      expect(
        onCloseCount,
        `Every PopoverSurface in ${file} must pass onClose for outside-click/Escape dismissal`
      ).toBe(popoverCount);
    }
  });

  it('prevents layout-shifting display toggles (group-hover:hidden / group-hover:flex) in SettingsModal rows', () => {
    const src = readRel('src/renderer/components/SettingsModal.tsx');
    expect(src).not.toMatch(/\bgroup-hover:(?:hidden|flex|block)\b/);
  });

  it('gates Settings remote Start/Stop controls on the canControlDaemon capability', () => {
    const src = readRel('src/renderer/components/SettingsModal.tsx');
    expect(
      src,
      'Harnesses without a controllable daemon (e.g. Muse) must not render Remote on/off or Start/Stop'
    ).toContain('canControlDaemon');
  });

  it('renders Select as a custom popover with a Lucide ChevronDown, not a native <select>', () => {
    // a226550 replaced the native <select> (which needed appearance-none) with a popover dropdown.
    const src = readRel('src/renderer/ui/Input.tsx');
    expect(src).toContain('ChevronDown');
    expect(src).not.toContain('<select');
  });

  it('reuses ShortcutRecorder / SingleKeyRecorder for all keycap inputs in SettingsModal', () => {
    const src = readRel('src/renderer/components/SettingsModal.tsx');
    expect(src).toContain('<ShortcutRecorder');
    expect(src).toContain('<SingleKeyRecorder');
    expect(src).not.toContain('PushToTalkKeyField');
  });

  it('never references nonexistent bg-surface-base or hardcoded hex surfaces in core components', () => {
    const componentDir = path.join(ROOT, 'src/renderer/components');
    const files = fs
      .readdirSync(componentDir)
      .filter((f) => f.endsWith('.tsx') && !f.endsWith('.stories.tsx'));
    for (const f of files) {
      const src = readRel(`src/renderer/components/${f}`);
      expect(src, `${f} must not reference nonexistent bg-surface-base`).not.toContain('bg-surface-base');
      expect(src, `${f} must use semantic surface tokens instead of hardcoded hex backgrounds`).not.toMatch(
        /\bbg-\[#[0-9a-fA-F]{3,8}\]/
      );
    }
  });

  it('does not double-nudge Badge children in QueuedMessagesTray', () => {
    const src = readRel('src/renderer/components/QueuedMessagesTray.tsx');
    expect(src).not.toContain('translate-y-[1px]');
  });

  it('keeps pane resize handles off left-side scrollbars and shields iframes while resizing', () => {
    const appSrc = readRel('src/renderer/App.tsx');
    const handleLines = appSrc
      .split('\n')
      .filter((line) => line.includes('cursor-col-resize') && line.includes('w-1.5'));
    expect(handleLines.length).toBeGreaterThanOrEqual(2);
    for (const line of handleLines) {
      expect(line, 'Resize handle must not pull negatively over the left pane scrollbar').not.toMatch(
        /-ml-\S+/
      );
    }
    expect(appSrc).toContain('(resizingSidebar || resizingPreview)');
    expect(appSrc).toContain('(e.buttons & 1) === 0');
    expect(appSrc).toContain("window.addEventListener('blur', finish)");
  });
});

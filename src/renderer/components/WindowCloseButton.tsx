import React, { createContext, useContext } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '../ui';

/**
 * Linux and Windows windows have no title bar (titleBarStyle: 'hidden'), so nothing on screen
 * closes them. This puts a close button in the window's top-right corner. It closes the window
 * the usual way: to the tray when Settings → Close to tray is on, otherwise the app quits.
 * macOS keeps its own window buttons on the left, and the browser page has no window to close.
 */
export const SHOW_WINDOW_CLOSE =
  typeof navigator !== 'undefined' &&
  /\bElectron\//.test(navigator.userAgent) &&
  !/Mac/i.test(navigator.userAgent);

/** True for the pane whose header touches the window's right edge, under the close button. */
export const WindowEdgeContext = createContext(false);

/** Extra right padding for a header that sits under the close button; empty otherwise. */
export function useWindowCloseInset(): string {
  const atEdge = useContext(WindowEdgeContext);
  return SHOW_WINDOW_CLOSE && atEdge ? 'pr-14' : '';
}

export function WindowCloseButton(): React.ReactElement | null {
  if (!SHOW_WINDOW_CLOSE) return null;
  return (
    <div className="sh-no-drag fixed top-0 right-0 z-40 h-12 w-12 flex items-center justify-center">
      <IconButton
        size="md"
        label="Close window"
        onClick={() => void window.superHarness.closeWindow()}
        className="hover:!bg-rose-500/80 hover:!text-white"
      >
        <X className="w-4 h-4" strokeWidth={1.75} />
      </IconButton>
    </div>
  );
}

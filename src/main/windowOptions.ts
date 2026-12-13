import type { BrowserWindowConstructorOptions } from 'electron';

export type MainWindowChromeOptions = Pick<
  BrowserWindowConstructorOptions,
  'frame' | 'titleBarStyle' | 'trafficLightPosition'
>;

/**
 * Builds the platform window chrome options for Superharness's main BrowserWindow.
 *
 * By default (`useSystemTitleBar: false`), Superharness uses frameless/hidden-titlebar chrome
 * with its own in-window drag region and close button (Linux/Windows) or inset macOS traffic lights.
 * When `useSystemTitleBar` is true, Electron creates a standard OS-framed window with the native
 * title bar, borders, and compositor shadows.
 */
export function buildMainWindowChromeOptions(opts: {
  useSystemTitleBar: boolean;
  platform: NodeJS.Platform;
}): MainWindowChromeOptions {
  if (opts.useSystemTitleBar) {
    return { frame: true };
  }
  return {
    titleBarStyle: 'hidden',
    // macOS: centre the window buttons vertically in the 48px top bar. The sidebar's top bar
    // leaves room for them (see MAC_WINDOW_BUTTONS_INSET in Sidebar.tsx).
    ...(opts.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 17 } } : {}),
  };
}

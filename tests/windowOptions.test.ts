import { describe, expect, it } from 'vitest';
import { buildMainWindowChromeOptions } from '../src/main/windowOptions';

describe('buildMainWindowChromeOptions', () => {
  it('uses hidden title bar by default on Linux and Windows', () => {
    expect(buildMainWindowChromeOptions({ useSystemTitleBar: false, platform: 'linux' })).toEqual({
      titleBarStyle: 'hidden',
    });
    expect(buildMainWindowChromeOptions({ useSystemTitleBar: false, platform: 'win32' })).toEqual({
      titleBarStyle: 'hidden',
    });
  });

  it('uses hidden title bar with inset traffic lights by default on macOS', () => {
    expect(buildMainWindowChromeOptions({ useSystemTitleBar: false, platform: 'darwin' })).toEqual({
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 16, y: 17 },
    });
  });

  it('uses native OS frame without hidden title bar or traffic light overrides when enabled', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      expect(buildMainWindowChromeOptions({ useSystemTitleBar: true, platform })).toEqual({
        frame: true,
      });
    }
  });
});

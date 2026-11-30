import { describe, expect, it } from 'vitest';
import { DEFAULT_PUSH_TO_TALK_KEY, pushToTalkKeyLabel } from '../src/renderer/utils/shortcut';

describe('push-to-talk key', () => {
  it('defaults to Caps Lock and names keys readably', () => {
    expect(DEFAULT_PUSH_TO_TALK_KEY).toBe('CapsLock');
    expect(pushToTalkKeyLabel('CapsLock')).toBe('Caps Lock');
    expect(pushToTalkKeyLabel('AltRight')).toBe('Right Alt');
    expect(pushToTalkKeyLabel('ControlLeft')).toBe('Left Ctrl');
    expect(pushToTalkKeyLabel('F13')).toBe('F13');
    expect(pushToTalkKeyLabel('KeyQ')).toBe('Q');
  });
});

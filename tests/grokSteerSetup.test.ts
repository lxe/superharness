import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { enableGrokTerminalSteer, readGrokFollowUpBehavior } from '../src/main/adapters/grokAdapter';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cfg-')), 'config.toml');

describe('Grok terminal steering setup', () => {
  it('adds a [ui] section when there is none and keeps a copy of the old file', () => {
    const f = tmp();
    fs.writeFileSync(f, '[cli]\ninstaller = "internal"\n\n[[marketplace.sources]]\nname = "x"\n');
    expect(readGrokFollowUpBehavior(f)).toBe('queue');
    enableGrokTerminalSteer(f);
    expect(readGrokFollowUpBehavior(f)).toBe('steer');
    expect(fs.readFileSync(f, 'utf8')).toBe('[cli]\ninstaller = "internal"\n\n[[marketplace.sources]]\nname = "x"\n\n[ui]\nfollow_up_behavior = "steer"\n');
    expect(fs.readFileSync(`${f}.bak-superharness`, 'utf8')).toContain('installer = "internal"');
  });

  it('replaces an existing value inside [ui] and leaves other keys alone', () => {
    const f = tmp();
    fs.writeFileSync(f, '[ui]\ntheme = "dark"\nfollow_up_behavior = "queue"\n\n[cli]\nx = 1\n');
    enableGrokTerminalSteer(f);
    expect(fs.readFileSync(f, 'utf8')).toBe('[ui]\ntheme = "dark"\nfollow_up_behavior = "steer"\n\n[cli]\nx = 1\n');
  });

  it('creates the file when Grok has no config yet', () => {
    const f = tmp();
    enableGrokTerminalSteer(f);
    expect(fs.readFileSync(f, 'utf8')).toBe('[ui]\nfollow_up_behavior = "steer"\n');
  });
});

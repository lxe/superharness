import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findITermApp, interactiveTerminalArgv, resolveMacTerminalBundle } from '../src/main/services/systemLauncher';

describe('macOS preferred terminal', () => {
  it('prefers iTerm2 when installed in Applications or the user Applications folder', () => {
    expect(findITermApp('/Users/demo', (file) => file === '/Applications/iTerm.app')).toBe('/Applications/iTerm.app');
    expect(findITermApp('/Users/demo', (file) => file === '/Users/demo/Applications/iTerm2.app')).toBe('/Users/demo/Applications/iTerm2.app');
    expect(resolveMacTerminalBundle('', true)).toBe('com.googlecode.iterm2');
    expect(resolveMacTerminalBundle('', false)).toBe('com.apple.Terminal');
    expect(resolveMacTerminalBundle('open -b com.apple.Terminal {cwd}', true)).toBe('com.apple.Terminal');
    expect(resolveMacTerminalBundle('ghostty --working-directory={cwd}', true)).toBeNull();
  });

  it('launches a shell interactively with login configuration and keeps it open after the command', () => {
    expect(interactiveTerminalArgv('/bin/zsh', '/tmp', [])).toEqual(['/bin/zsh', '-il']);
    const argv = interactiveTerminalArgv('/bin/zsh', "/tmp/project's folder", ['/usr/bin/tool', 'a b', "it's quoted"]);
    expect(argv.slice(0, 2)).toEqual(['/bin/zsh', '-ilc']);
    expect(argv[2]).toContain(`cd '/tmp/project'\\''s folder'`);
    expect(argv[2]).toContain(`'/usr/bin/tool' 'a b' 'it'\\''s quoted'`);
    expect(argv[2]).toContain(`exec '/bin/zsh' -i`);
  });

  it.skipIf(!fs.existsSync('/bin/zsh'))('actually loads an interactive zsh rc before invoking the CLI', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-terminal-test-'));
    try {
      fs.writeFileSync(path.join(dir, '.zshrc'), 'export SH_TEST_INTERACTIVE=loaded\n');
      const output = path.join(dir, 'received.txt');
      const [bin, ...args] = interactiveTerminalArgv('/bin/zsh', dir, ['/bin/sh', '-c', 'printf "%s" "$SH_TEST_INTERACTIVE" > "$1"', 'test', output]);
      execFileSync(bin, args, { env: { ...process.env, ZDOTDIR: dir }, stdio: ['ignore', 'ignore', 'ignore'], timeout: 5000 });
      expect(fs.readFileSync(output, 'utf8')).toBe('loaded');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

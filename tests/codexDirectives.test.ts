import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanCodexDirectivesForPreview,
  parseCodexDirectiveBlocks,
} from '../src/shared/codexDirectives';
import { segmentBlocks } from '../src/renderer/components/CoalescedBlockView';
import { cleanTextPreview } from '../src/main/utils/system';
import type { UnifiedBlock } from '../src/shared/types';

describe('Codex ::browser-complete directives', () => {
  it('converts standalone ::browser-complete directives into notice blocks', () => {
    expect(
      parseCodexDirectiveBlocks('::browser-complete{title="Checked browser extension availability"}')
    ).toEqual([{ type: 'notice', title: 'Checked browser extension availability' }]);
  });

  it('splits mixed prose + directive lines and unescapes quotes', () => {
    const blocks = parseCodexDirectiveBlocks(
      'Checking tabs.\n::browser-complete{title="Checked \\"Chrome\\" tab"}\nDone!'
    );
    expect(blocks).toEqual([
      { type: 'text', text: 'Checking tabs.' },
      { type: 'notice', title: 'Checked "Chrome" tab' },
      { type: 'text', text: 'Done!' },
    ]);
  });

  it('preserves ::browser-complete inside fenced code blocks', () => {
    const md = 'Example:\n```txt\n::browser-complete{title="Literal example"}\n```';
    expect(parseCodexDirectiveBlocks(md)).toEqual([{ type: 'text', text: md }]);
  });

  it('coalesces ::browser-complete with preceding tool_call inside segmentBlocks', () => {
    const blocks: UnifiedBlock[] = [
      { type: 'text', text: "I'll check browser access." },
      { type: 'tool_call', server: 'cua_repl', name: 'js', args: 'await cua.getState()' },
      { type: 'text', text: '::browser-complete{title="Checked browser extension availability"}' },
      { type: 'text', text: 'No extension-connected browser is exposed right now.' },
    ];

    const segs = segmentBlocks(blocks);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toMatchObject({ kind: 'single', block: { type: 'text' } });
    expect(segs[1].kind).toBe('trace');
    if (segs[1].kind === 'trace') {
      expect(segs[1].blocks).toEqual([
        { type: 'tool_call', server: 'cua_repl', name: 'js', args: 'await cua.getState()' },
        { type: 'notice', title: 'Checked browser extension availability' },
      ]);
    }
    expect(segs[2]).toMatchObject({ kind: 'single', block: { type: 'text' } });
  });

  it('cleans directives in sidebar preview strings', () => {
    expect(
      cleanCodexDirectivesForPreview('::browser-complete{title="Booked flight"}')
    ).toBe('Booked flight');
    expect(
      cleanTextPreview('::browser-complete{title="Checked browser extension availability"}')
    ).toBe('Checked browser extension availability');
  });
});

describe('Composer dock squircle radius consistency', () => {
  const root = path.resolve(__dirname, '..');

  it('uses rounded-2xl across SessionComposer, LiveStepsBar, and QueuedMessagesTray', () => {
    const composer = fs.readFileSync(
      path.join(root, 'src/renderer/components/SessionComposer.tsx'),
      'utf8'
    );
    const stepsBar = fs.readFileSync(
      path.join(root, 'src/renderer/components/LiveStepsBar.tsx'),
      'utf8'
    );
    const queueTray = fs.readFileSync(
      path.join(root, 'src/renderer/components/QueuedMessagesTray.tsx'),
      'utf8'
    );
    expect(composer).not.toContain('rounded-[22px]');
    expect(composer).toContain('relative rounded-2xl transition-all');
    expect(stepsBar).toContain('rounded-2xl bg-surface-subtle');
    expect(queueTray).toContain('rounded-2xl bg-surface-subtle');
  });
});

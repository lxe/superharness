// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { parseFileLinkHref, renderMarkdownHtml } from '../src/renderer/utils/format';

describe('parseFileLinkHref', () => {
  it('opens the bare absolute paths Codex writes', () => {
    expect(parseFileLinkHref('/home/lxe/h3-studio-lite/prompts/video-refiner.md')).toEqual({
      filePath: '/home/lxe/h3-studio-lite/prompts/video-refiner.md',
      startLine: undefined,
      endLine: undefined,
    });
  });

  it('reads Codex line suffixes', () => {
    expect(parseFileLinkHref('/repo/server/refiner/index.ts:36')).toEqual({
      filePath: '/repo/server/refiner/index.ts',
      startLine: 36,
      endLine: 36,
    });
    expect(parseFileLinkHref('/repo/a.ts:36:5')).toMatchObject({ filePath: '/repo/a.ts', startLine: 36, endLine: 36 });
    expect(parseFileLinkHref('/repo/a.ts:36-40')).toMatchObject({ filePath: '/repo/a.ts', startLine: 36, endLine: 40 });
    expect(parseFileLinkHref('/repo/a.ts#L12-L20')).toMatchObject({ filePath: '/repo/a.ts', startLine: 12, endLine: 20 });
  });

  it('decodes percent-encoded paths', () => {
    expect(parseFileLinkHref('/repo/My%20Notes/a.md')?.filePath).toBe('/repo/My Notes/a.md');
  });

  it('keeps file:// and sandbox: links working', () => {
    expect(parseFileLinkHref('file:///tmp/demo/View.swift#L42-L88')).toEqual({
      filePath: '/tmp/demo/View.swift',
      startLine: 42,
      endLine: 88,
    });
    expect(parseFileLinkHref('file:///tmp/demo/View.swift:7')).toMatchObject({ filePath: '/tmp/demo/View.swift', startLine: 7 });
    expect(parseFileLinkHref('sandbox:/tmp/cards/01.png')?.filePath).toBe('/tmp/cards/01.png');
  });

  it('ignores web links and relative paths', () => {
    expect(parseFileLinkHref('https://example.com/a.ts')).toBeNull();
    expect(parseFileLinkHref('//example.com/a.ts')).toBeNull();
    expect(parseFileLinkHref('prompts/video-refiner.md')).toBeNull();
    expect(parseFileLinkHref('#section')).toBeNull();
  });

  it('survives markdown rendering of a Codex reply', () => {
    const html = renderMarkdownHtml('See [generation contract](/home/lxe/h3/server/refiner/index.ts:36).');
    const href = html.match(/href="([^"]+)"/)?.[1] ?? '';
    expect(parseFileLinkHref(href)).toMatchObject({ filePath: '/home/lxe/h3/server/refiner/index.ts', startLine: 36 });
  });
});

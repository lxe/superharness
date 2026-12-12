// @vitest-environment jsdom
// The renderer sanitizes Markdown with DOMPurify, which needs a DOM.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionTranscriptResult, UnifiedBlock } from '../src/shared/types';
import {
  clearMarkdownCache,
  getMarkdownCacheSize,
  renderMarkdownHtml,
} from '../src/renderer/utils/format';
import {
  isTranscriptEquivalent,
  RendererTranscriptCache,
} from '../src/renderer/utils/transcriptCache';
import { segmentBlocks } from '../src/renderer/components/CoalescedBlockView';

function makeRes(
  sessionId: string,
  count: number,
  overrides?: Partial<SessionTranscriptResult>
): SessionTranscriptResult {
  return {
    sessionId,
    messages: Array.from({ length: count }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      timestamp: 1000 + i,
      blocks: [{ type: 'text', text: `msg ${i}` }],
    })),
    totalCount: count,
    hasMore: false,
    sourceMtimeMs: 5000,
    ...overrides,
  };
}

describe('RendererTranscriptCache', () => {
  it('hydrates cached sessions in O(1), promotes MRU, and evicts LRU', () => {
    const cache = new RendererTranscriptCache(4);
    for (let i = 1; i <= 4; i++) {
      cache.set(`s${i}`, makeRes(`s${i}`, 5), 40);
    }
    // Promote s1
    expect(cache.get('s1')?.result.sessionId).toBe('s1');
    // Insert s5 -> s2 evicted
    cache.set('s5', makeRes('s5', 5), 40);
    expect(cache.has('s2')).toBe(false);
    expect(cache.has('s1')).toBe(true);
    expect(cache.size()).toBe(4);
  });

  it('deduplicates concurrent prefetches and skips master/draft sessions', async () => {
    const cache = new RendererTranscriptCache(8);
    const fetcher = vi.fn(async (id: string) => makeRes(id, 10));

    expect(await cache.prefetch('master:root', fetcher)).toBeNull();
    expect(await cache.prefetch('draft:123', fetcher)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();

    const [a, b, c] = await Promise.all([
      cache.prefetch('codex:1', fetcher, 40),
      cache.prefetch('codex:1', fetcher, 40),
      cache.prefetch('codex:1', fetcher, 40),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a?.sessionId).toBe('codex:1');
    expect(b).toBe(a);
    expect(c).toBe(a);

    // Subsequent fresh prefetch hits memory cache without calling fetcher
    await cache.prefetch('codex:1', fetcher, 40);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('detects real transcript differences cleanly via isTranscriptEquivalent', () => {
    const a = makeRes('s1', 5, { liveActivity: { isWorking: false, lastEventAt: 5000 } });
    const same = makeRes('s1', 5, { liveActivity: { isWorking: false, lastEventAt: 5000 } });
    expect(isTranscriptEquivalent(a, same)).toBe(true);

    // Changed mtime
    expect(isTranscriptEquivalent(a, { ...same, sourceMtimeMs: 6000 })).toBe(false);
    // Changed working state
    expect(
      isTranscriptEquivalent(a, { ...same, liveActivity: { isWorking: true, lastEventAt: 5000 } })
    ).toBe(false);
    // Changed queued messages
    expect(
      isTranscriptEquivalent(a, {
        ...same,
        liveActivity: {
          isWorking: false,
          lastEventAt: 5000,
          queuedMessages: [{ id: 'q1', text: 'next', createdAt: 1, source: 'native' }],
        },
      })
    ).toBe(false);
    // Added block to last message
    const extended = makeRes('s1', 5, { liveActivity: { isWorking: false, lastEventAt: 5000 } });
    extended.messages[4].blocks.push({ type: 'text', text: 'more' });
    expect(isTranscriptEquivalent(a, extended)).toBe(false);
  });
});

describe('renderMarkdownHtml sanitizes script-bearing transcript content', () => {
  const ACTIVE = [
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)', // unclosed: the old paired-tag regex let this through
    '<svg onload=alert(1)><circle r=5></circle></svg>',
    '<svg><foreignObject><img src=x onerror=alert(1)></foreignObject><use href="data:image/svg+xml,x#a"/></svg>',
    '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))',
    '<a href="  javascript:alert(1)">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '[page](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '<iframe src="https://example.com"></iframe><object data="x"></object><embed src="x">',
    '<form action="https://evil.example"><input type="text" name="q"><button formaction="https://evil.example">go</button></form>',
    '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/x.css">',
    '<style>body{background:url(https://evil.example/track)}</style><div style="background:url(https://evil.example/track)">styled</div>',
    '<details open ontoggle=alert(1)><summary>s</summary></details>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>',
  ];

  function activeContent(html: string): string[] {
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    const found: string[] = [];
    for (const el of Array.from(doc.body.querySelectorAll('*'))) {
      const tag = el.tagName.toLowerCase();
      if (['script', 'iframe', 'object', 'embed', 'form', 'style', 'meta', 'base', 'link', 'foreignobject', 'use', 'math'].includes(tag)) {
        found.push(`<${tag}>`);
      }
      if (tag === 'input' && el.getAttribute('type') !== 'checkbox') found.push('<input non-checkbox>');
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith('on') || name === 'style' || name === 'formaction') found.push(`${tag}[${name}]`);
        if (/^(?:javascript|vbscript):|^data:(?!image\/)/.test(value)) found.push(`${tag}[${name}=${value.slice(0, 20)}]`);
      }
    }
    return found;
  }

  it.each(ACTIVE)('drops active content: %s', (payload) => {
    clearMarkdownCache();
    expect(activeContent(renderMarkdownHtml(`Before\n\n${payload}\n\nAfter`))).toEqual([]);
  });

  it('keeps the Markdown Superharness supports', () => {
    clearMarkdownCache();
    const html = renderMarkdownHtml(
      [
        '# Title',
        '- [x] done',
        '- [ ] todo',
        '',
        '| a | b |',
        '|:--|--:|',
        '| 1 | 2 |',
        '',
        '[site](https://example.com) and [thread](codex://thread/abc-123) and <kbd>Ctrl</kbd>',
        '',
        '![shot](/tmp/shot.png) ![inline](data:image/png;base64,iVBORw0KGgo=)',
        '',
        '```diff',
        '- old',
        '+ new',
        '```',
      ].join('\n')
    );
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    expect(doc.querySelector('h1')?.textContent).toBe('Title');
    const boxes = Array.from(doc.querySelectorAll('input[type=checkbox]'));
    expect(boxes.map((b) => [b.hasAttribute('checked'), b.hasAttribute('disabled')])).toEqual([
      [true, true],
      [false, true],
    ]);
    expect(doc.querySelectorAll('table td')).toHaveLength(2);
    expect(doc.querySelector('th')?.getAttribute('align')).toBe('left');
    expect(Array.from(doc.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com',
      'codex://thread/abc-123',
    ]);
    expect(doc.querySelector('kbd')?.textContent).toBe('Ctrl');
    const imgs = Array.from(doc.querySelectorAll('img'));
    expect(imgs[0].getAttribute('src')).toBe('sh-media://local?path=%2Ftmp%2Fshot.png');
    expect(imgs[0].getAttribute('data-sh-preview-path')).toBe('/tmp/shot.png');
    expect(imgs[1].getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(doc.querySelector('code.language-diff')?.textContent).toBe('- old\n+ new');
    expect(doc.querySelector('button[data-sh-copy-code] svg path')).not.toBeNull();
  });

  it('serves cache hits without parsing or sanitizing again', () => {
    clearMarkdownCache();
    const md = 'Cached **text** <img src=x onerror=alert(1)>';
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    try {
      const first = renderMarkdownHtml(md);
      const sanitizeCalls = parse.mock.calls.length;
      expect(sanitizeCalls).toBeGreaterThan(0);
      expect(renderMarkdownHtml(md)).toBe(first);
      expect(parse.mock.calls.length).toBe(sanitizeCalls);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('renderMarkdownHtml LRU cache', () => {
  it('caches parsed markdown, strips script tags, and bounds cache size', () => {
    clearMarkdownCache();
    expect(getMarkdownCacheSize()).toBe(0);

    const md = '# Heading\n\nHello **world** <script>alert(1)</script>';
    const html1 = renderMarkdownHtml(md);
    expect(html1).toContain('<h1>Heading</h1>');
    expect(html1).toContain('<strong>world</strong>');
    expect(html1).not.toContain('<script>');
    expect(getMarkdownCacheSize()).toBe(1);

    const html2 = renderMarkdownHtml(md);
    expect(html2).toBe(html1);
    expect(getMarkdownCacheSize()).toBe(1);

    // Insert 650 unique entries -> bounded at 600
    for (let i = 0; i < 650; i++) {
      renderMarkdownHtml(`Item **${i}**`);
    }
    expect(getMarkdownCacheSize()).toBeLessThanOrEqual(600);
  });

  it('renders fenced code blocks with language header or floating copy button and escapes HTML', () => {
    clearMarkdownCache();

    const tagged = renderMarkdownHtml('```ts\nconst x = a < b && "hi";\n```');
    expect(tagged).toContain('<div class="sh-code-block" data-has-lang="true">');
    expect(tagged).toContain('<div class="sh-code-header">');
    expect(tagged).toContain('<span class="sh-code-lang">ts</span>');
    expect(tagged).toContain('data-sh-copy-code="true"');
    // Quotes in text need no escaping; the sanitizer's serializer writes them plainly.
    expect(tagged).toContain('<code class="language-ts">const x = a &lt; b &amp;&amp; "hi";</code>');

    const untagged = renderMarkdownHtml('```\nplain <tag> text\n```');
    expect(untagged).toContain('<div class="sh-code-block" data-has-lang="false">');
    expect(untagged).not.toContain('sh-code-header');
    expect(untagged).toContain('sh-code-copy sh-code-copy-float');
    expect(untagged).toContain('data-sh-copy-code="true"');
    expect(untagged).toContain('<code>plain &lt;tag&gt; text</code>');

    const xssLang = renderMarkdownHtml('```"onclick=alert(1)\nhi\n```');
    const langDoc = new DOMParser().parseFromString(xssLang, 'text/html');
    expect(langDoc.querySelector('[onclick]')).toBeNull();
    expect(langDoc.querySelector('.sh-code-lang')?.textContent).toBe('"onclick=alert(1)');
  });

  it('renders local markdown images and carousel blocks into previewable sh-media figures', () => {
    clearMarkdownCache();
    const md = [
      '![Hero shot](./hero.png)',
      '',
      '````carousel',
      '![Dark UI](/home/lxe/brain/dark.png)',
      '<!-- slide -->',
      '![Light UI](file:///home/lxe/brain/light.png)',
      '````',
    ].join('\n');

    const html = renderMarkdownHtml(md, { baseDir: '/home/lxe/brain' });
    expect(html).toContain('sh-media://local?path=%2Fhome%2Flxe%2Fbrain%2Fhero.png');
    expect(html).toContain('sh-media://local?path=%2Fhome%2Flxe%2Fbrain%2Fdark.png');
    expect(html).toContain('sh-media://local?path=%2Fhome%2Flxe%2Fbrain%2Flight.png');
    expect(html).toContain('class="sh-md-carousel" data-slide-count="2"');
    expect(html).toContain('data-slide-index="0"');
    expect(html).toContain('data-slide-index="1"');
    expect(html).toContain('<figcaption class="sh-md-figcaption">Dark UI</figcaption>');
  });
});

describe('segmentBlocks', () => {
  it('coalesces consecutive trace blocks while keeping text, image, and question standalone', () => {
    const blocks: UnifiedBlock[] = [
      { type: 'thinking', text: 'plan' },
      { type: 'command', command: 'ls' },
      { type: 'file_change', changes: [{ path: 'a.ts', kind: 'edit' }] },
      { type: 'text', text: 'Updated a.ts' },
      { type: 'tool_call', name: 'read_file' },
      { type: 'question', questions: [{ question: 'Ok?', options: ['Yes'] }] },
      { type: 'image', path: '/tmp/a.png' },
    ];

    const segs = segmentBlocks(blocks);
    expect(segs).toHaveLength(5);
    expect(segs[0].kind).toBe('trace');
    if (segs[0].kind === 'trace') expect(segs[0].blocks).toHaveLength(3);
    expect(segs[1]).toMatchObject({ kind: 'single', block: { type: 'text' } });
    expect(segs[2].kind).toBe('trace');
    if (segs[2].kind === 'trace') expect(segs[2].blocks).toHaveLength(1);
    expect(segs[3]).toMatchObject({ kind: 'single', block: { type: 'question' } });
    expect(segs[4]).toMatchObject({ kind: 'single', block: { type: 'image' } });
  });
});

describe('GPU compositor & offscreen animation guards', () => {
  const root = path.resolve(__dirname, '..');

  it('never uses <foreignObject>, <feGaussianBlur>, or plus-lighter FBO readback inside SegmentedControl', () => {
    const src = fs.readFileSync(path.join(root, 'src/renderer/ui/SegmentedControl.tsx'), 'utf8');
    expect(src).not.toContain('<foreignObject');
    expect(src).not.toContain('<feGaussianBlur');
    expect(src).not.toContain('blur(1.8px)');
    expect(src).not.toContain('plus-lighter');
  });

  it('animates SuperHarnessMark pieces on composited SVG layers rather than non-compositable SVG <g> groups', () => {
    const src = fs.readFileSync(path.join(root, 'src/renderer/components/SuperHarnessMark.tsx'), 'utf8');
    expect(src).not.toContain('<g');
    const css = fs.readFileSync(path.join(root, 'src/renderer/styles.css'), 'utf8');
    expect(css).not.toContain('transform-box: fill-box');
  });

  it('pauses sh-working-shimmer and sh-nav-title-shimmer when hidden, offscreen, or reduced-motion', () => {
    const css = fs.readFileSync(path.join(root, 'src/renderer/styles.css'), 'utf8');
    expect(css).toContain('.sh-window-hidden .sh-working-shimmer');
    expect(css).toContain('.sh-window-hidden .sh-nav-title-shimmer');
    expect(css).toContain("[data-sh-offscreen='true'] .sh-nav-title-shimmer");
    expect(css).toContain("[data-sh-offscreen='true'] .sh-working-shimmer");
    expect(css).not.toContain('.sh-working-shimmer::after');
  });

  it('wires useAnimationVisibilityRef on animated ListRow items so offscreen rows pause', () => {
    const src = fs.readFileSync(path.join(root, 'src/renderer/ui/ListRow.tsx'), 'utf8');
    expect(src).toContain('useAnimationVisibilityRef');
  });
});

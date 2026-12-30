import { Marked, type Token, type Tokens } from 'marked';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import DOMPurify from 'dompurify';
import type { HarnessGroup, HarnessKind, UnifiedSession } from '../../shared/types';

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const COPY_BTN_ICONS =
  '<svg class="sh-code-copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>' +
  '<svg class="sh-code-check-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

const IMAGE_OFF_ICON_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" x2="22" y1="2" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" x2="6" y1="13.5" y2="21"/><line x1="18" x2="21" y1="12" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/></svg>';

const RETRY_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>';

function normalizePosixPath(input: string): string {
  const isAbs = input.startsWith('/');
  const parts = input.split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
    } else {
      out.push(seg);
    }
  }
  return (isAbs ? '/' : '') + out.join('/');
}

/**
 * Resolves a markdown image `href` (remote URL, `file://`, absolute local path, or relative
 * path against an optional markdown file directory) to a renderer-loadable `src` URL.
 */
export function resolveMarkdownImageSrc(
  rawHref: string,
  baseDir?: string
): { src: string; localPath?: string } {
  const trimmed = (rawHref || '').trim();
  if (!trimmed) return { src: '' };
  if (/^(?:https?:|data:|blob:|sh-media:)/i.test(trimmed)) {
    return { src: trimmed };
  }
  if (/^file:\/\//i.test(trimmed)) {
    let stripped = trimmed.replace(/^file:\/\//i, '');
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // keep raw
    }
    return { src: mediaUrlForPath(stripped), localPath: stripped };
  }
  if (/^sandbox:/i.test(trimmed)) {
    let stripped = trimmed.replace(/^sandbox:\/{0,2}/i, '');
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // keep raw
    }
    if (stripped && !stripped.startsWith('/') && !stripped.startsWith('~/')) {
      stripped = `/${stripped}`;
    }
    return { src: mediaUrlForPath(stripped), localPath: stripped };
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    // keep raw
  }
  if (decoded.startsWith('/') || decoded.startsWith('~/')) {
    return { src: mediaUrlForPath(decoded), localPath: decoded };
  }
  if (baseDir && baseDir.trim()) {
    const joined = normalizePosixPath(`${baseDir.replace(/\/+$/, '')}/${decoded}`);
    return { src: mediaUrlForPath(joined), localPath: joined };
  }
  return { src: trimmed };
}

let activeMarkdownBaseDir: string | undefined;

/** An inline code span that is nothing but a web address (`http://host:8090/v1`). */
export const CODE_URL_RE = /^https?:\/\/[^\s<>"'`]+$/i;

/** Marks code spans inside a link so they don't become links themselves. */
function markCodeInLinks(tokens: Token[] | undefined): void {
  for (const t of tokens ?? []) {
    if (t.type === 'codespan') (t as Tokens.Codespan & { shInLink?: boolean }).shInLink = true;
    markCodeInLinks((t as { tokens?: Token[] }).tokens);
  }
}

/** First character that could open any of the four math delimiters. */
const MATH_START_RE = /\$|\\\(|\\\[/;

/**
 * Math token from the `mathBlock` / `math` marked extensions. `tex` is the source without its
 * delimiters; `display` is true for `$$…$$` and `\[…\]`, false for `$…$` and `\(…\)`.
 */
interface MathToken extends Tokens.Generic {
  type: 'math' | 'mathBlock';
  raw: string;
  tex: string;
  display: boolean;
}

/** `$$…$$` or `\[…\]` starting a block, possibly over several lines (blank lines included). */
const MATH_BLOCK_RE = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n+|$)/;
const MATH_DISPLAY_INLINE_RE = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])/;
/**
 * `$…$` follows Pandoc's rule so dollar amounts stay text: no space after the opening `$`, none
 * before the closing one, and the closing `$` is not followed by a digit. Requiring it not be
 * followed by a letter also keeps shell variables like `$HOME/$USER` literal.
 */
const MATH_INLINE_RE = /^(?:\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\w$])|\\\(([\s\S]+?)\\\))/;

function mathToken(type: MathToken['type'], raw: string, tex: string | undefined, display: boolean): MathToken | undefined {
  const trimmed = (tex ?? '').trim();
  return trimmed ? { type, raw, tex: trimmed, display } : undefined;
}

// Preserve KaTeX layout and accessible MathML without allowing raw styles, SVG or
// MathML from the transcript. Only the current synchronous parse owns these slots.
let mathSlots: string[] = [];
function renderMathToken(token: Tokens.Generic): string {
  const math = token as MathToken;
  try {
    const html = katex.renderToString(math.tex, {
      displayMode: math.display,
      throwOnError: true,
      strict: false,
      trust: false,
      output: 'htmlAndMathml',
    });
    const slot = `<span data-sh-math="${mathSlots.push(html) - 1}"></span>`;
    return math.type === 'mathBlock' ? `<div class="sh-md-math">${slot}</div>` : slot;
  } catch {
    // KaTeX could not parse it: show the source as written instead of an error box.
    const text = escapeHtmlAttr(math.raw.trim());
    return math.type === 'mathBlock' ? `<p>${text}</p>` : text;
  }
}

const markdownParser = new Marked({
  breaks: true,
  gfm: true,
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start(src: string) {
        const idx = src.search(/^ {0,3}(?:\$\$|\\\[)/m);
        return idx >= 0 ? idx : undefined;
      },
      tokenizer(src: string) {
        const m = MATH_BLOCK_RE.exec(src);
        return m ? mathToken('mathBlock', m[0], m[1] ?? m[2], true) : undefined;
      },
      renderer: renderMathToken,
    },
    {
      name: 'math',
      level: 'inline',
      start(src: string) {
        const idx = src.search(MATH_START_RE);
        return idx >= 0 ? idx : undefined;
      },
      tokenizer(src: string) {
        const display = MATH_DISPLAY_INLINE_RE.exec(src);
        if (display) return mathToken('math', display[0], display[1] ?? display[2], true);
        const inline = MATH_INLINE_RE.exec(src);
        return inline ? mathToken('math', inline[0], inline[1] ?? inline[2], false) : undefined;
      },
      renderer: renderMathToken,
    },
  ],
  walkTokens(token) {
    if (token.type === 'link') markCodeInLinks(token.tokens);
  },
  tokenizer: {
    // Require standard double-tilde `~~...~~` for strikethrough. GFM's single-tilde
    // `~...~` rule treats coding prose like `~2s ... ~/path` or `~2s ... `root@host:~#``
    // as a giant strikethrough span and breaks inline backticks inside it.
    del(src: string) {
      const cap = /^~~(?=\S)(?!~)([\s\S]*?\S)~~(?!~)/.exec(src);
      if (cap) {
        return {
          type: 'del',
          raw: cap[0],
          text: cap[1],
          tokens: this.lexer.inlineTokens(cap[1]),
        };
      }
      return undefined;
    },
  },
  renderer: {
    codespan(token: Tokens.Codespan): string {
      const text = token.text;
      const code = `<code>${escapeHtmlAttr(text)}</code>`;
      if ((token as Tokens.Codespan & { shInLink?: boolean }).shInLink || !CODE_URL_RE.test(text.trim())) return code;
      return `<a href="${escapeHtmlAttr(text.trim())}" class="sh-code-link">${code}</a>`;
    },
    code({ text, lang }: Tokens.Code): string {
      const rawLang = (lang || '').trim().split(/\s+/)[0] || '';
      if (rawLang.toLowerCase() === 'carousel') {
        const slides = text
          .split(/^\s*<!--\s*slide\s*-->\s*$/im)
          .map((s) => s.trim())
          .filter(Boolean);
        if (slides.length > 0) {
          const renderedSlides = slides
            .map((slide, idx) => {
              const inner = markdownParser.parse(slide, { async: false }) as string;
              return (
                `<div class="sh-md-carousel-slide" data-slide-index="${idx}">` +
                inner +
                `</div>`
              );
            })
            .join('');
          const countLabel = slides.length === 1 ? '1 slide' : `${slides.length} slides`;
          return (
            `<div class="sh-md-carousel" data-slide-count="${slides.length}">` +
            `<div class="sh-md-carousel-header">` +
            `<span class="sh-md-carousel-count">${countLabel}</span>` +
            `<span class="sh-md-carousel-hint">Scroll slides · Click image to zoom</span>` +
            `</div>` +
            `<div class="sh-md-carousel-track">${renderedSlides}</div>` +
            `</div>\n`
          );
        }
      }
      const safeLang = rawLang ? escapeHtmlAttr(rawLang) : '';
      const safeCode = escapeHtmlAttr(text);
      const langClass = safeLang ? ` class="language-${safeLang}"` : '';
      if (safeLang) {
        return (
          `<div class="sh-code-block" data-has-lang="true">` +
          `<div class="sh-code-header">` +
          `<span class="sh-code-lang">${safeLang}</span>` +
          `<button type="button" class="sh-code-copy" data-sh-copy-code="true" aria-label="Copy code" title="Copy"></button>` +
          `</div>` +
          `<pre><code${langClass}>${safeCode}</code></pre>` +
          `</div>\n`
        );
      }
      return (
        `<div class="sh-code-block" data-has-lang="false">` +
        `<button type="button" class="sh-code-copy sh-code-copy-float" data-sh-copy-code="true" aria-label="Copy code" title="Copy"></button>` +
        `<pre><code>${safeCode}</code></pre>` +
        `</div>\n`
      );
    },
    image({ href, title, text }: Tokens.Image): string {
      const { src, localPath } = resolveMarkdownImageSrc(href || '', activeMarkdownBaseDir);
      if (!src) return '';
      const caption = (text || title || '').trim();
      const safeSrc = escapeHtmlAttr(src);
      const safeAlt = escapeHtmlAttr(caption);
      const name = caption || (localPath ? localPath.split('/').pop() || 'Image' : 'Image');
      const safeName = escapeHtmlAttr(name);
      const pathAttr = localPath ? ` data-sh-preview-path="${escapeHtmlAttr(localPath)}"` : '';
      const captionHtml = caption
        ? `<figcaption class="sh-md-figcaption">${safeAlt}</figcaption>`
        : '';
      return (
        `<figure class="sh-md-figure">` +
        `<img class="sh-md-img" src="${safeSrc}" alt="${safeAlt}" data-sh-preview-src="${safeSrc}" data-sh-preview-name="${safeName}"${pathAttr} loading="lazy" />` +
        captionHtml +
        `</figure>`
      );
    },
  },
});

const copyResetTimers = new WeakMap<HTMLElement, number>();
let markdownCopyInstalled = false;
let markdownImageFallbackInstalled = false;

export interface BrokenMarkdownImageMeta {
  title: string;
  status: string;
  filename?: string;
  tooltip: string;
}

/**
 * Derives non-duplicated title, status, and optional filename metadata for a
 * markdown `<img>` that failed to load on desktop.
 */
export function describeBrokenMarkdownImage(opts: {
  alt?: string;
  name?: string;
  localPath?: string;
  src?: string;
}): BrokenMarkdownImageMeta {
  const alt = (opts.alt || '').trim();
  const name = (opts.name || '').trim();
  const localPath = (opts.localPath || '').trim();
  const src = (opts.src || '').trim();

  let filename = '';
  if (localPath) {
    filename = localPath.split(/[\\/]/).pop() || '';
  } else if (src && !/^data:/i.test(src)) {
    try {
      const parsed = new URL(src, 'http://localhost');
      const pathParam = parsed.searchParams.get('path');
      const raw = pathParam || parsed.pathname;
      const base = decodeURIComponent(raw).split(/[\\/]/).pop() || '';
      if (base && base !== 'media' && base !== 'local') filename = base;
    } catch {
      // ignore unparseable src
    }
  }

  const primary = alt || (name && name !== 'Image' ? name : '') || filename || 'Image unavailable';
  const showFilename =
    Boolean(filename) && filename.toLowerCase() !== primary.toLowerCase();

  return {
    title: primary,
    status: primary === 'Image unavailable' ? 'Could not be loaded' : 'Image unavailable',
    filename: showFilename ? filename : undefined,
    tooltip: localPath || src || primary,
  };
}

function withCacheBust(rawSrc: string): string {
  if (!rawSrc || /^(?:data:|blob:)/i.test(rawSrc)) return rawSrc;
  const sep = rawSrc.includes('?') ? '&' : '?';
  return `${rawSrc}${sep}_sh_retry=${Date.now()}`;
}

function renderBrokenImageFallbackElement(img: HTMLImageElement): HTMLElement {
  const meta = describeBrokenMarkdownImage({
    alt: img.getAttribute('alt') || '',
    name: img.dataset.shPreviewName || '',
    localPath: img.dataset.shPreviewPath || '',
    src: img.dataset.shOrigSrc || img.getAttribute('src') || '',
  });

  const card = document.createElement('div');
  card.className = 'sh-md-img-fallback';
  card.setAttribute('role', 'status');
  card.title = meta.tooltip;

  const iconWrap = document.createElement('span');
  iconWrap.className = 'sh-md-img-fallback-icon';
  iconWrap.innerHTML = IMAGE_OFF_ICON_SVG;

  const body = document.createElement('div');
  body.className = 'sh-md-img-fallback-body';

  const titleEl = document.createElement('div');
  titleEl.className = 'sh-md-img-fallback-title';
  titleEl.textContent = meta.title;

  const metaEl = document.createElement('div');
  metaEl.className = 'sh-md-img-fallback-meta';

  const statusSpan = document.createElement('span');
  statusSpan.textContent = meta.status;
  metaEl.appendChild(statusSpan);

  if (meta.filename) {
    const sep = document.createElement('span');
    sep.className = 'sh-md-img-fallback-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';
    const fileSpan = document.createElement('span');
    fileSpan.className = 'sh-md-img-fallback-file';
    fileSpan.textContent = meta.filename;
    metaEl.appendChild(sep);
    metaEl.appendChild(fileSpan);
  }

  body.appendChild(titleEl);
  body.appendChild(metaEl);

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'sh-md-img-retry';
  retryBtn.dataset.shRetryImg = 'true';
  retryBtn.setAttribute('aria-label', 'Retry loading image');
  retryBtn.title = 'Retry loading image';
  retryBtn.innerHTML = `${RETRY_ICON_SVG}<span class="sh-cap-center">Retry</span>`;

  card.appendChild(iconWrap);
  card.appendChild(body);
  card.appendChild(retryBtn);
  return card;
}

/**
 * Installs delegated capture-phase error/load listeners and Retry handling for
 * `.sh-md-img` elements rendered via `renderMarkdownHtml`, replacing Chromium's
 * native broken-image icon with a calm Superharness degraded surface.
 */
export function installMarkdownImageFallback(): void {
  if (markdownImageFallbackInstalled || typeof document === 'undefined') return;
  markdownImageFallbackInstalled = true;

  document.addEventListener(
    'error',
    (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement) || !target.classList.contains('sh-md-img')) return;
      if (!target.dataset.shOrigSrc) {
        target.dataset.shOrigSrc = target.getAttribute('src') || '';
      }
      target.dataset.shBroken = 'true';
      const figure = target.closest('.sh-md-figure') as HTMLElement | null;
      if (figure) {
        figure.dataset.imageBroken = 'true';
        const existing = figure.querySelector('.sh-md-img-fallback');
        if (existing) existing.remove();
        figure.appendChild(renderBrokenImageFallbackElement(target));
      } else {
        const next = target.nextElementSibling;
        if (next && next.classList.contains('sh-md-img-fallback')) next.remove();
        target.insertAdjacentElement('afterend', renderBrokenImageFallbackElement(target));
      }
    },
    true
  );

  document.addEventListener(
    'load',
    (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement) || !target.classList.contains('sh-md-img')) return;
      if (target.dataset.shBroken !== 'true') return;
      delete target.dataset.shBroken;
      const figure = target.closest('.sh-md-figure') as HTMLElement | null;
      if (figure) {
        delete figure.dataset.imageBroken;
        figure.querySelector('.sh-md-img-fallback')?.remove();
      } else {
        const next = target.nextElementSibling;
        if (next && next.classList.contains('sh-md-img-fallback')) next.remove();
      }
    },
    true
  );

  document.addEventListener('click', (e: MouseEvent) => {
    const btn = (e.target as HTMLElement | null)?.closest?.<HTMLButtonElement>('[data-sh-retry-img]');
    if (!btn) return;
    const fallback = btn.closest('.sh-md-img-fallback');
    const figure = btn.closest('.sh-md-figure') as HTMLElement | null;
    const img =
      (figure?.querySelector('img.sh-md-img') as HTMLImageElement | null) ||
      (fallback?.previousElementSibling instanceof HTMLImageElement &&
      fallback.previousElementSibling.classList.contains('sh-md-img')
        ? fallback.previousElementSibling
        : null);
    if (!img) return;
    e.preventDefault();
    e.stopPropagation();
    const orig = img.dataset.shOrigSrc || img.getAttribute('src') || '';
    if (!orig) return;
    img.src = withCacheBust(orig);
  });
}

/**
 * Installs a single delegated click handler for `.sh-code-copy` buttons rendered inside
 * markdown blocks across chat transcripts, split panes, and the file preview drawer.
 */
export function installMarkdownCodeCopy(): void {
  if (markdownCopyInstalled || typeof document === 'undefined') return;
  markdownCopyInstalled = true;
  document.addEventListener('click', (e: MouseEvent) => {
    const btn = (e.target as HTMLElement | null)?.closest?.<HTMLButtonElement>('[data-sh-copy-code]');
    if (!btn) return;
    const block = btn.closest('.sh-code-block');
    const codeText = block?.querySelector('pre code')?.textContent ?? '';
    if (!codeText) return;
    e.preventDefault();
    e.stopPropagation();
    void navigator.clipboard?.writeText(codeText).catch(() => {});
    btn.dataset.copied = 'true';
    btn.setAttribute('aria-label', 'Copied');
    btn.setAttribute('title', 'Copied');
    const prev = copyResetTimers.get(btn);
    if (prev !== undefined) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
      delete btn.dataset.copied;
      btn.setAttribute('aria-label', 'Copy code');
      btn.setAttribute('title', 'Copy');
      copyResetTimers.delete(btn);
    }, 1600);
    copyResetTimers.set(btn, timer);
  });
}

/**
 * Allowlist for transcript HTML. Agent text, tool output and fetched pages are untrusted, so
 * everything Markdown can produce (plus our own code-block chrome) is kept and nothing active is:
 * no scripts, event handlers, frames, forms, objects, styles, or SVG.
 * Agent HTML embeds are not rendered here; they run in their own sandboxed iframe.
 */
const SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    'a', 'b', 'blockquote', 'br', 'button', 'code', 'del', 'details', 'div', 'em', 'figcaption',
    'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'kbd', 'li', 'mark',
    'ol', 'p', 'pre', 's', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody',
    'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
  ],
  ALLOWED_ATTR: [
    'href', 'title', 'src', 'alt', 'class', 'align', 'start', 'colspan', 'rowspan', 'loading',
    'data-has-lang', 'data-slide-index', 'data-slide-count', 'data-sh-copy-code', 'data-sh-math',
    'data-sh-preview-src', 'data-sh-preview-name', 'data-sh-preview-path',
    'type', 'checked', 'disabled', 'aria-label', 'aria-hidden', 'open',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  // http(s), mail, local media, and the session deep-link schemes parseSessionLinkHref knows;
  // relative URLs (web mode's `media?…`) pass. `data:` is allowed on <img> only (DOMPurify default).
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|file|blob|sh-media|sidecar|conversation|session|sh|super-harness|superharness|antigravity|agy|codex|claude|muse|pi|opencode|grok|acp):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

let purifier: ReturnType<typeof DOMPurify> | null = null;

function sanitizeHtml(html: string): string {
  if (!purifier) {
    if (typeof window === 'undefined') throw new Error('No DOM to sanitize with');
    purifier = DOMPurify(window);
    // Task-list checkboxes are the only inputs Markdown makes; buttons are only our copy button.
    purifier.addHook('uponSanitizeElement', (node, data) => {
      const el = node as Element;
      if (data.tagName === 'input' && el.getAttribute?.('type') !== 'checkbox') el.remove();
    });
    purifier.addHook('afterSanitizeAttributes', (node) => {
      const el = node as Element;
      if (el.tagName === 'INPUT') el.setAttribute('disabled', '');
      if (el.tagName === 'BUTTON') el.setAttribute('type', 'button');
    });
  }
  // The copy icons are constant markup, added after sanitizing: walking their SVG nodes would
  // cost more than the rest of a code-heavy message.
  const body = purifier.sanitize(html, { ...SANITIZE_CONFIG, RETURN_DOM: true });
  if (!body) throw new Error("Failed to sanitize Markdown");
  if (mathSlots.length) {
    for (const el of body.querySelectorAll('span[data-sh-math]')) {
      const index = Number(el.getAttribute('data-sh-math'));
      const math = mathSlots[index];
      if (!math) continue;
      // Each slot can be consumed only once, even in malformed Markdown.
      mathSlots[index] = '';
      el.outerHTML = math;
    }
  }
  for (const table of Array.from(body.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('sh-md-table-wrap')) continue;
    const wrap = body.ownerDocument.createElement('div');
    wrap.className = 'sh-md-table-wrap';
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }
  return body.innerHTML
    .replace(/(<button [^>]*data-sh-copy-code="true"[^>]*>)<\/button>/g, `$1${COPY_BTN_ICONS}</button>`);
}

const MARKDOWN_CACHE_MAX = 600;
const MARKDOWN_CACHE_MAX_INPUT = 120_000;
const markdownHtmlCache = new Map<string, string>();

export function clearMarkdownCache(): void {
  markdownHtmlCache.clear();
}

export function getMarkdownCacheSize(): number {
  return markdownHtmlCache.size;
}

export function renderMarkdownHtml(md: string, opts?: { baseDir?: string }): string {
  const baseDir = opts?.baseDir?.trim() || undefined;
  const cacheKey = baseDir ? `${baseDir}\0${md}` : md;
  const cacheable = cacheKey.length <= MARKDOWN_CACHE_MAX_INPUT;
  if (cacheable) {
    const cached = markdownHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      // Promote to MRU
      markdownHtmlCache.delete(cacheKey);
      markdownHtmlCache.set(cacheKey, cached);
      return cached;
    }
  }
  const prevSlots = mathSlots;
  mathSlots = [];
  const prevBaseDir = activeMarkdownBaseDir;
  activeMarkdownBaseDir = baseDir;
  try {
    const html = sanitizeHtml(markdownParser.parse(md, { async: false }) as string);
    if (cacheable) {
      markdownHtmlCache.set(cacheKey, html);
      if (markdownHtmlCache.size > MARKDOWN_CACHE_MAX) {
        const oldest = markdownHtmlCache.keys().next().value;
        if (oldest !== undefined) markdownHtmlCache.delete(oldest);
      }
    }
    return html;
  } catch {
    // Never fall back to the raw input as HTML.
    return `<p>${escapeHtmlAttr(md)}</p>`;
  } finally {
    mathSlots = prevSlots;
    activeMarkdownBaseDir = prevBaseDir;
  }
}

export interface ParsedSidecarLink {
  sidecarId: string;
  viewPath: string;
  isSwarmBoard: boolean;
}

/**
 * Parses Antigravity UI plugin links emitted via the `sidecar://` scheme
 * (e.g. `sidecar://swarm/swarm_board/?auto_open=false`).
 */
export function parseSidecarLinkHref(href: string): ParsedSidecarLink | null {
  const trimmed = href.trim();
  if (!/^sidecar:\/\//i.test(trimmed)) return null;
  const rest = trimmed.slice('sidecar://'.length);
  const [withoutQuery] = rest.split(/[?#]/, 1);
  const segments = withoutQuery.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  // Plugin sidecars use `<plugin>/<sidecar-folder>/<view-path>` (e.g. `swarm/swarm_board/...`).
  const isSwarmBoard =
    segments[0].toLowerCase() === 'swarm' &&
    (segments.length === 1 || segments[1].toLowerCase() === 'swarm_board');
  const sidecarId = isSwarmBoard
    ? 'swarm/swarm_board'
    : segments.length >= 2
      ? `${segments[0]}/${segments[1]}`
      : segments[0];
  const viewPath = rest.slice(sidecarId.length) || '/';
  return { sidecarId, viewPath, isSwarmBoard };
}

/** Web mode (see webServer.ts) serves local files at `media?…` instead of the `sh-media:` protocol. */
const MEDIA_BASE =
  typeof window !== 'undefined' && (window as { __SH_WEB__?: boolean }).__SH_WEB__ ? 'media' : 'sh-media://local';

export function mediaUrlForPath(filePath: string): string {
  return `${MEDIA_BASE}?path=${encodeURIComponent(filePath)}`;
}

export interface ParsedSessionLink {
  unifiedId?: string;
  harnessHint?: HarnessGroup;
  nativeId: string;
}

const SESSION_LINK_SCHEMES: Record<string, HarnessGroup | undefined> = {
  conversation: undefined,
  session: undefined,
  sh: undefined,
  'super-harness': undefined,
  superharness: undefined,
  antigravity: 'antigravity',
  agy: 'antigravity',
  codex: 'codex',
  claude: 'claude',
  muse: 'muse',
  pi: 'pi',
  opencode: 'opencode',
  grok: 'grok',
  acp: 'acp',
};

const KNOWN_HARNESS_PREFIXES = new Set<HarnessGroup>(['antigravity', 'codex', 'claude', 'muse', 'pi', 'opencode', 'grok', 'acp']);

/**
 * Parses deep links to sessions/conversations across all supported harnesses
 * (e.g. `conversation://<uuid>`, `session://<id>`, `codex://thread/<uuid>`,
 * `claude://session/<uuid>`, `muse://session/<uuid>`, `super-harness://session/<id>`).
 */
export function parseSessionLinkHref(href: string): ParsedSessionLink | null {
  const trimmed = href.trim();
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\/(.+)$/i);
  if (!schemeMatch) return null;

  const scheme = schemeMatch[1].toLowerCase();
  if (!(scheme in SESSION_LINK_SCHEMES)) return null;

  const harnessHint = SESSION_LINK_SCHEMES[scheme];
  // Strip query string / fragment and split path segments
  const cleanRest = schemeMatch[2].split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  if (!cleanRest) return null;

  let rawTarget: string;
  try {
    rawTarget = decodeURIComponent(cleanRest);
  } catch {
    rawTarget = cleanRest;
  }

  const segments = rawTarget.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  // Allow optional path prefixes like `session/<id>`, `thread/<id>`, `conversation/<id>`, `chat/<id>`
  let idPart = segments[0];
  if (
    segments.length >= 2 &&
    /^(?:session|sessions|thread|threads|conversation|conversations|chat|chats)$/i.test(segments[0])
  ) {
    idPart = segments[1];
  } else if (segments.length > 1) {
    idPart = segments[segments.length - 1];
  }
  idPart = idPart.trim();
  if (!idPart) return null;

  // Check if idPart is already a unified session id (`claude:<uuid>`, `antigravity:<uuid>`, etc.)
  const colonIdx = idPart.indexOf(':');
  if (colonIdx > 0) {
    const prefix = idPart.slice(0, colonIdx).toLowerCase() as HarnessGroup;
    const nativeId = idPart.slice(colonIdx + 1).trim();
    if (KNOWN_HARNESS_PREFIXES.has(prefix) && nativeId) {
      return {
        unifiedId: `${prefix}:${nativeId}`,
        harnessHint: prefix,
        nativeId,
      };
    }
  }

  return {
    harnessHint,
    nativeId: idPart,
  };
}

/**
 * Resolves a parsed session link against the live list of UnifiedSessions.
 */
export function resolveSessionLink(
  href: string,
  sessions: UnifiedSession[]
): UnifiedSession | null {
  const parsed = parseSessionLinkHref(href);
  if (!parsed) return null;

  const targetUnified = parsed.unifiedId?.toLowerCase();
  const targetNative = parsed.nativeId.toLowerCase();

  if (targetUnified) {
    const exact = sessions.find((s) => s.id.toLowerCase() === targetUnified);
    if (exact) return exact;
  }

  if (parsed.harnessHint) {
    const hinted = sessions.find(
      (s) => s.harnessGroup === parsed.harnessHint && s.nativeId.toLowerCase() === targetNative
    );
    if (hinted) return hinted;
  }

  const byNative = sessions.find((s) => s.nativeId.toLowerCase() === targetNative);
  if (byNative) return byNative;

  if (targetNative.length >= 8) {
    const prefixMatches = sessions.filter(
      (s) =>
        (!parsed.harnessHint || s.harnessGroup === parsed.harnessHint) &&
        s.nativeId.toLowerCase().startsWith(targetNative)
    );
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  return null;
}

export interface ParsedFileLink {
  filePath: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Parses a transcript link that points at a local file: `file://` and Codex `sandbox:` URLs,
 * plus the bare absolute paths Codex writes (`[index.ts](/repo/server/index.ts:36)`).
 * Line numbers come from `#L36`, `#L36-L40`, `:36`, `:36:5` or `:36-40`.
 */
export function parseFileLinkHref(href: string): ParsedFileLink | null {
  const trimmed = href.trim();
  let filePath: string;
  let hash = '';
  if (/^(?:file:\/\/|sandbox:)/i.test(trimmed)) {
    const isSandbox = /^sandbox:/i.test(trimmed);
    try {
      const u = new URL(trimmed);
      filePath = decodeURIComponent(u.pathname);
      if (isSandbox && u.hostname) filePath = `/${decodeURIComponent(u.hostname)}${filePath}`;
      hash = u.hash;
    } catch {
      return null;
    }
  } else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const hashIdx = trimmed.indexOf('#');
    filePath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
    try {
      filePath = decodeURIComponent(filePath);
    } catch {
      // keep raw
    }
  } else {
    return null;
  }
  if (!filePath.startsWith('/')) filePath = `/${filePath}`;

  let startLine: number | undefined;
  let endLine: number | undefined;
  const hashMatch = hash.replace(/^#/, '').match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    startLine = Number(hashMatch[1]);
    endLine = hashMatch[2] ? Number(hashMatch[2]) : startLine;
  } else {
    const colonMatch = filePath.match(/^(.+?):(\d+)(?::\d+|-(\d+))?$/);
    if (colonMatch) {
      filePath = colonMatch[1];
      startLine = Number(colonMatch[2]);
      endLine = colonMatch[3] ? Number(colonMatch[3]) : startLine;
    }
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) endLine = startLine;
  return { filePath, startLine, endLine };
}

export function embedUrlForPath(filePath: string, token: string): string {
  return `${MEDIA_BASE}?path=${encodeURIComponent(filePath)}&embed=1&token=${encodeURIComponent(token)}`;
}

export type TextEmbedSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'embed'; filePath: string; title: string };

function decodeEmbedFilePath(src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      const u = new URL(trimmed);
      return decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  }
  if (/^sandbox:/i.test(trimmed)) {
    let stripped = trimmed.replace(/^sandbox:\/{0,2}/i, '');
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // keep raw
    }
    if (stripped && !stripped.startsWith('/')) stripped = `/${stripped}`;
    return stripped || null;
  }
  if (trimmed.startsWith('/')) return trimmed;
  return null;
}

/**
 * Splits markdown text containing `<agent-embed src="file:///...html">` tags
 * into alternating markdown and inline HTML preview segments while ignoring
 * examples inside fenced code blocks or inline code spans.
 */
export function splitAgentEmbeds(raw: string): TextEmbedSegment[] {
  if (!raw || !raw.toLowerCase().includes('<agent-embed')) {
    return [{ kind: 'markdown', text: raw }];
  }

  // Match fenced code blocks, inline code spans, or <agent-embed ...> tags in one pass
  const tokenRe =
    /(```[\s\S]*?```|`[^`\n]+`|<agent-embed\b([^>]*?)(?:\/>|>\s*<\/agent-embed>))/gi;

  const segments: TextEmbedSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushMarkdown = (chunk: string) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === 'markdown') {
      prev.text += chunk;
    } else {
      segments.push({ kind: 'markdown', text: chunk });
    }
  };

  while ((match = tokenRe.exec(raw)) !== null) {
    const full = match[0];
    const attrs = match[2];
    if (attrs === undefined) {
      // Code block or inline code — keep untouched
      pushMarkdown(raw.slice(cursor, match.index + full.length));
      cursor = match.index + full.length;
      continue;
    }

    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const rawSrc = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '';
    const filePath = decodeEmbedFilePath(rawSrc);
    if (!filePath || !/\.html?$/i.test(filePath)) {
      pushMarkdown(raw.slice(cursor, match.index + full.length));
      cursor = match.index + full.length;
      continue;
    }

    const before = raw.slice(cursor, match.index);
    if (before.trim()) pushMarkdown(before);
    const title = filePath.split('/').pop() || 'Interactive preview';
    segments.push({ kind: 'embed', filePath, title });
    cursor = match.index + full.length;
  }

  const tail = raw.slice(cursor);
  if (tail.trim() || segments.length === 0) {
    pushMarkdown(tail);
  }

  return segments;
}

export interface HarnessVisual {
  label: string;
  glyph: string;
  subtleColor: string;
}

export function getHarnessVisual(harness: HarnessKind): HarnessVisual {
  switch (harness) {
    case 'master':
      return { label: 'Master', glyph: '✦', subtleColor: 'text-zinc-300' };
    case 'codex':
      return { label: 'Codex', glyph: '⌘', subtleColor: 'text-zinc-400' };
    case 'claude-tmux':
      return { label: 'Claude · tmux', glyph: '❯', subtleColor: 'text-zinc-400' };
    case 'claude-desktop':
      return { label: 'Claude', glyph: '✳', subtleColor: 'text-zinc-400' };
    case 'claude-cli':
      return { label: 'Claude CLI', glyph: '✳', subtleColor: 'text-zinc-500' };
    case 'antigravity':
      return { label: 'Antigravity', glyph: '▲', subtleColor: 'text-zinc-400' };
    case 'muse':
      return { label: 'Muse', glyph: 'μ', subtleColor: 'text-zinc-400' };
    case 'pi':
      return { label: 'Pi', glyph: 'π', subtleColor: 'text-zinc-400' };
    case 'opencode':
      return { label: 'OpenCode', glyph: '▣', subtleColor: 'text-zinc-400' };
    case 'grok':
      return { label: 'Grok', glyph: '⊘', subtleColor: 'text-zinc-400' };
    case 'acp':
      return { label: 'ACP', glyph: '⇄', subtleColor: 'text-zinc-400' };
  }
}

export function formatRelativeTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const diff = Math.max(0, Date.now() - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

export function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export interface ParsedTaskNotification {
  status?: string;
  taskIds: string[];
  summary?: string;
  result?: string;
  outputFile?: string;
  extraText?: string;
}

function extractXmlTag(src: string, tag: string): string | undefined {
  const m = src.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m?.[1]?.trim() || undefined;
}

/**
 * Parses Claude's XML `<task-notification>` envelopes into clean structured fields
 * so they never collapse into smashed single-line raw tags or misaligned bullets.
 */
export function parseTaskNotification(raw: string): ParsedTaskNotification | null {
  const match = raw.match(/<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/i);
  if (!match) return null;

  const inner = match[1];
  const status = extractXmlTag(inner, 'status');
  const rawTaskId = extractXmlTag(inner, 'task-id');
  const rawSummary = extractXmlTag(inner, 'summary');
  const rawResult = extractXmlTag(inner, 'result');
  const outputFile = extractXmlTag(inner, 'output-file');

  const taskIds = (rawTaskId || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !s.startsWith('__orphan_summary__'));

  const summary =
    rawSummary && !rawSummary.startsWith('__orphan_summary__') ? rawSummary : undefined;

  // Preserve any plain prose outside the XML envelope
  const remainder = raw
    .replace(/<task-notification\b[^>]*>[\s\S]*?<\/task-notification>/gi, '')
    .trim();

  // If neither summary nor result was in named tags, strip remaining tags cleanly
  const fallbackBody =
    !summary && !rawResult
      ? inner
          .replace(/<(?:task-id|tool-use-id|status|output-file)[^>]*>[\s\S]*?<\/(?:task-id|tool-use-id|status|output-file)>/gi, '')
          .replace(/<\/?[a-z0-9_-]+[^>]*>/gi, '')
          .trim()
      : undefined;

  return {
    status,
    taskIds,
    summary,
    result: rawResult || fallbackBody || undefined,
    outputFile,
    extraText: remainder || undefined,
  };
}

/**
 * Strips known XML system/agent envelope tags so markdown lists and paragraphs
 * inside collapsible system cards parse and indent cleanly.
 */
export function unwrapSystemEnvelope(raw: string): string {
  return raw
    .replace(
      /<\/?(?:task-notification|cross-session-message|teammate-message|subagent[_-]notification|system-reminder|environment_context|local-command-caveat|turn_aborted|INSTRUCTIONS|SYSTEM_MESSAGE)\b[^>]*>/gi,
      '\n'
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

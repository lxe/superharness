import DOMPurify from 'dompurify';
import { Marked, type Tokens } from 'marked';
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

const markdownParser = new Marked({
  breaks: true,
  gfm: true,
  renderer: {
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
    'type', 'checked', 'disabled', 'aria-label', 'aria-hidden', 'open',
  ],
  ALLOW_DATA_ATTR: true,
  // http(s), mail, local media, and the session deep-link schemes parseSessionLinkHref knows;
  // relative URLs (web mode's `media?…`) pass. `data:` is allowed on <img> only (DOMPurify default).
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|file|blob|sh-media|conversation|session|sh|super-harness|superharness|antigravity|agy|codex|claude|muse|pi|opencode|grok|acp):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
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
  return purifier
    .sanitize(html, SANITIZE_CONFIG)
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
    activeMarkdownBaseDir = prevBaseDir;
  }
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

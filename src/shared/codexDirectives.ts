import type { UnifiedBlock } from './types';

const STANDALONE_BROWSER_COMPLETE_RE = /^\s*::browser-complete\{([^}\n]*)\}\s*$/;
const INLINE_BROWSER_COMPLETE_RE = /::browser-complete\{([^}\n]*)\}/g;

function extractDirectiveTitle(attrStr: string): string {
  const doubleQuoted = attrStr.match(/\btitle\s*=\s*"((?:[^"\\]|\\.)*)"/);
  if (doubleQuoted) {
    return doubleQuoted[1].replace(/\\(["\\])/g, '$1').trim();
  }
  const singleQuoted = attrStr.match(/\btitle\s*=\s*'((?:[^'\\]|\\.)*)'/);
  if (singleQuoted) {
    return singleQuoted[1].replace(/\\(['\\])/g, '$1').trim();
  }
  return '';
}

/**
 * Splits Codex assistant text containing standalone `::browser-complete{title="..."}`
 * directives (outside fenced code blocks) into normal `text` blocks and `notice`
 * blocks so raw Codex Desktop UI directives never leak into chat prose.
 */
export function parseCodexDirectiveBlocks(text: string): UnifiedBlock[] {
  if (!text || !text.includes('::browser-complete{')) {
    return text.trim() ? [{ type: 'text', text }] : [];
  }

  const lines = text.split('\n');
  const blocks: UnifiedBlock[] = [];
  let textBuf: string[] = [];
  let activeFence: string | null = null;

  const flushText = () => {
    const joined = textBuf.join('\n').trim();
    textBuf = [];
    if (joined) {
      blocks.push({ type: 'text', text: joined });
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      textBuf.push(line);
      continue;
    }

    if (!activeFence) {
      const m = line.match(STANDALONE_BROWSER_COMPLETE_RE);
      if (m) {
        flushText();
        const title = extractDirectiveTitle(m[1]) || 'Completed browser action';
        blocks.push({ type: 'notice', title });
        continue;
      }
    }

    textBuf.push(line);
  }

  flushText();
  return blocks;
}

/**
 * Replaces raw `::browser-complete{title="..."}` directives in single-line previews
 * with their human-readable title.
 */
export function cleanCodexDirectivesForPreview(text: string): string {
  if (!text.includes('::browser-complete{')) return text;
  return text.replace(INLINE_BROWSER_COMPLETE_RE, (_full, attrs: string) =>
    extractDirectiveTitle(attrs)
  );
}

import path from 'node:path';

/**
 * Extracts a local filesystem path embedded in a Superharness media URL
 * (`sh-media://local?path=...`, `/media?path=...`, `/api/media?path=...`, or `file:///...`).
 */
export function extractLocalPathFromImageSrc(srcUrl: string): string | null {
  const trimmed = srcUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:')) return null;

  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.protocol === 'file:') {
      // Handle file:///path/to/file.png (and Windows file:///C:/...)
      const decoded = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(decoded)) return decoded.slice(1);
      return decoded || null;
    }
    if (
      parsed.protocol === 'sh-media:' ||
      parsed.pathname.endsWith('/media') ||
      parsed.pathname === '/media'
    ) {
      const p = parsed.searchParams.get('path');
      if (p && p.trim()) return p.trim();
    }
  } catch {
    // ignore malformed URLs
  }
  return null;
}

/**
 * Decodes a base64 `data:image/...` URL into its MIME type and raw byte buffer.
 */
export function decodeImageDataUrl(
  dataUrl: string
): { mimeType: string; buffer: Buffer } | null {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) return null;
  return { mimeType, buffer };
}

/**
 * Suggests a sensible default filename for "Save Image As…".
 */
export function suggestSaveImageFilename(
  localPath: string | null,
  srcUrl: string,
  mimeType?: string
): string {
  if (localPath) {
    const base = path.basename(localPath);
    if (base && base !== '.' && base !== '..') return base;
  }
  if (!srcUrl.startsWith('data:')) {
    try {
      const u = new URL(srcUrl, 'http://localhost');
      const base = path.basename(decodeURIComponent(u.pathname));
      if (base && base.includes('.') && !base.startsWith('.')) return base;
    } catch {
      // ignore
    }
  }
  const extByMime: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
  };
  const ext = (mimeType && extByMime[mimeType.toLowerCase()]) || 'png';
  return `image.${ext}`;
}

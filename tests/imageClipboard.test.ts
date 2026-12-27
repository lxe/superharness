import { describe, expect, it } from 'vitest';
import {
  decodeImageDataUrl,
  extractLocalPathFromImageSrc,
  suggestSaveImageFilename,
} from '../src/main/imageClipboard';

describe('imageClipboard helpers', () => {
  it('extracts local paths from sh-media://, web /media, and file:// URLs', () => {
    expect(
      extractLocalPathFromImageSrc(
        'sh-media://local?path=%2Fhome%2Flxe%2Fexec-467317e1-d1d3-4eba-8271-fe5af2ac5c0f.png'
      )
    ).toBe('/home/lxe/exec-467317e1-d1d3-4eba-8271-fe5af2ac5c0f.png');

    expect(
      extractLocalPathFromImageSrc('http://127.0.0.1:47890/api/media?path=%2Ftmp%2Fshot%201.jpg')
    ).toBe('/tmp/shot 1.jpg');

    expect(extractLocalPathFromImageSrc('/media?path=%2Ftmp%2Fpic.webp')).toBe('/tmp/pic.webp');
    expect(extractLocalPathFromImageSrc('file:///home/lxe/my%20photo.png')).toBe(
      '/home/lxe/my photo.png'
    );
    expect(extractLocalPathFromImageSrc('data:image/png;base64,AAAA')).toBeNull();
    expect(extractLocalPathFromImageSrc('https://example.com/photo.png')).toBeNull();
  });

  it('decodes base64 data:image URLs', () => {
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const decoded = decodeImageDataUrl(`data:image/png;base64,${raw.toString('base64')}`);
    expect(decoded).toEqual({ mimeType: 'image/png', buffer: raw });
    expect(decodeImageDataUrl('data:text/plain;base64,AAAA')).toBeNull();
    expect(decodeImageDataUrl('https://example.com/a.png')).toBeNull();
  });

  it('suggests sensible default filenames for Save Image As', () => {
    expect(
      suggestSaveImageFilename('/home/lxe/exec-467317e1.png', 'sh-media://local?path=...')
    ).toBe('exec-467317e1.png');
    expect(suggestSaveImageFilename(null, 'https://example.com/img/yard.jpg')).toBe('yard.jpg');
    expect(suggestSaveImageFilename(null, 'data:image/webp;base64,AAAA', 'image/webp')).toBe(
      'image.webp'
    );
  });
});

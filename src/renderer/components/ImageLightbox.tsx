import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight, Copy, ImageOff, X } from 'lucide-react';

export interface PreviewImageItem {
  src: string;
  name?: string;
  path?: string;
}

export interface ImageLightboxProps {
  images: PreviewImageItem[];
  initialIndex: number;
  onClose: () => void;
}

/**
 * Full-screen obsidian image preview lightbox rendered in a document.body portal
 * with explicit `sh-no-drag` so Electron's top window drag region can never steal
 * clicks on the close button or controls.
 */
export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  images,
  initialIndex,
  onClose,
}) => {
  const [index, setIndex] = useState(
    Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1)))
  );
  const [brokenSrcs, setBrokenSrcs] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setIndex(Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1))));
    setCopied(false);
  }, [initialIndex, images.length]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const current = images[index];

  const handleCopyCurrent = useCallback(async () => {
    if (!current || brokenSrcs[current.src]) return;
    let ok = false;
    try {
      if (window.superHarness?.copyImage) {
        ok = await window.superHarness.copyImage(current.src, current.path);
      }
      // Fallback for WebP/SVG/remote images or web mode: rasterize loaded <img> to PNG
      if (!ok && imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = imgRef.current.naturalWidth;
        canvas.height = imgRef.current.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(imgRef.current, 0, 0);
          if (window.superHarness?.copyImage) {
            ok = await window.superHarness.copyImage(canvas.toDataURL('image/png'));
          }
          if (!ok && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
            const blob = await new Promise<Blob | null>((resolve) =>
              canvas.toBlob((b) => resolve(b), 'image/png')
            );
            if (blob) {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
              ok = true;
            }
          }
        }
      }
    } catch {
      ok = false;
    }
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }
  }, [current, brokenSrcs]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && images.length > 1) {
        e.preventDefault();
        setIndex((i) => (i - 1 + images.length) % images.length);
      } else if (e.key === 'ArrowRight' && images.length > 1) {
        e.preventDefault();
        setIndex((i) => (i + 1) % images.length);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const sel = window.getSelection?.()?.toString() ?? '';
        if (!sel) {
          e.preventDefault();
          void handleCopyCurrent();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [images.length, onClose, handleCopyCurrent]);

  if (!current) return null;

  const overlay = (
    <div
      className="sh-no-drag fixed inset-0 z-[100] bg-black/82 backdrop-blur-sm flex flex-col items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={current.name || 'Image preview'}
    >
      {/* Top bar */}
      <div className="w-full max-w-5xl flex items-center justify-between gap-4 pb-4 text-caption text-ink-secondary shrink-0">
        <div
          className="flex items-center gap-2 min-w-0"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="truncate font-medium text-ink-primary">
            {current.name || 'Image'}
          </span>
          {images.length > 1 && (
            <span className="text-micro tabular-nums text-ink-faint shrink-0">
              {index + 1} / {images.length}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {!brokenSrcs[current.src] && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void handleCopyCurrent();
              }}
              title={copied ? 'Copied image' : 'Copy image (Ctrl+C)'}
              aria-label={copied ? 'Copied image' : 'Copy image'}
              className="sh-no-drag h-9 px-3 rounded-full bg-surface-popover/90 border border-line-subtle text-ink-secondary hover:text-ink-primary hover:bg-surface-raised hover:border-line-strong flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 focus:outline-none focus-visible:shadow-none"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-micro font-medium text-emerald-400">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span className="text-micro font-medium">Copy</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title="Close preview (Esc)"
            aria-label="Close preview (Esc)"
            className="sh-no-drag w-9 h-9 rounded-full bg-surface-popover/90 border border-line-subtle text-ink-secondary hover:text-ink-primary hover:bg-surface-raised hover:border-line-strong flex items-center justify-center transition-colors cursor-pointer shrink-0 focus:outline-none focus-visible:shadow-none"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main image canvas — clicking empty space around the image closes cleanly */}
      <div className="relative flex-1 w-full max-w-5xl flex items-center justify-center min-h-0">
        {images.length > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => (i - 1 + images.length) % images.length);
            }}
            aria-label="Previous image"
            className="sh-no-drag absolute left-2 z-10 w-9 h-9 rounded-full bg-surface-popover/90 border border-line-subtle text-ink-secondary hover:text-ink-primary hover:bg-surface-raised flex items-center justify-center transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}

        {brokenSrcs[current.src] ? (
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex flex-col items-center justify-center gap-3 text-center max-w-md rounded-[var(--radius-xl)] border border-dashed border-line-subtle bg-surface-subtle/95 px-8 py-9 shadow-2xl"
          >
            <span className="w-12 h-12 rounded-[var(--radius-lg)] bg-surface-code shadow-[inset_0_0_0_1px_var(--sh-line-hairline)] flex items-center justify-center text-ink-muted">
              <ImageOff className="w-5 h-5" />
            </span>
            <div className="space-y-1 min-w-0 max-w-full">
              <div className="text-label font-medium text-ink-secondary truncate">
                {current.name || 'Image unavailable'}
              </div>
              <div className="text-caption text-ink-faint">
                This image could not be loaded.
              </div>
            </div>
          </div>
        ) : (
          <img
            ref={imgRef}
            src={current.src}
            alt={current.name || 'Preview'}
            onError={() =>
              setBrokenSrcs((prev) => (prev[current.src] ? prev : { ...prev, [current.src]: true }))
            }
            onClick={(e) => e.stopPropagation()}
            className={`max-w-full max-h-[78vh] rounded-xl border border-line-subtle object-contain shadow-2xl select-none ${
              /\.svg(?:$|[?#])/i.test(current.path || current.name || current.src)
                ? 'bg-white p-2'
                : 'bg-black/50'
            }`}
          />
        )}

        {images.length > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIndex((i) => (i + 1) % images.length);
            }}
            aria-label="Next image"
            className="sh-no-drag absolute right-2 z-10 w-9 h-9 rounded-full bg-surface-popover/90 border border-line-subtle text-ink-secondary hover:text-ink-primary hover:bg-surface-raised flex items-center justify-center transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Thumbnail strip when multiple images */}
      {images.length > 1 && (
        <div
          className="pt-4 flex items-center gap-2 overflow-x-auto max-w-full shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          {images.map((img, i) => (
            <button
              key={`${img.src}-${i}`}
              type="button"
              onClick={() => setIndex(i)}
              aria-label={`View image ${i + 1}`}
              className={`w-12 h-12 rounded-lg overflow-hidden border transition-all shrink-0 cursor-pointer focus:outline-none focus-visible:shadow-none ${
                i === index
                  ? 'border-ink-primary ring-1 ring-ink-primary/40 opacity-100'
                  : 'border-line-subtle opacity-55 hover:opacity-90'
              }`}
            >
              {brokenSrcs[img.src] ? (
                <div className="w-full h-full bg-surface-subtle flex items-center justify-center text-ink-faint">
                  <ImageOff className="w-4 h-4" />
                </div>
              ) : (
                <img
                  src={img.src}
                  alt={img.name || `Image ${i + 1}`}
                  onError={() =>
                    setBrokenSrcs((prev) => (prev[img.src] ? prev : { ...prev, [img.src]: true }))
                  }
                  className="w-full h-full object-cover"
                />
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(overlay, document.body);
  }
  return overlay;
};

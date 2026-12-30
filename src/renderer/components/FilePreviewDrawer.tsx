import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  ImageOff,
  Maximize2,
  Minus,
  Plus,
  RotateCw,
  Terminal,
  X,
} from 'lucide-react';
import type { FilePreviewData } from '../../shared/types';
import { Badge, Button, IconButton, WorkingOrb } from '../ui';
import { mediaUrlForPath, parseFileLinkHref, renderMarkdownHtml } from '../utils/format';
import { ImageLightbox, type PreviewImageItem } from './ImageLightbox';
import { useWindowCloseInset } from './WindowCloseButton';

export interface PreviewTarget {
  path: string;
  startLine?: number;
  endLine?: number;
}

interface Props {
  target: PreviewTarget;
  width?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  onClose: () => void;
  onNavigate: (next: PreviewTarget) => void;
  onLaunchExternal: (
    path: string,
    mode: 'editor' | 'file-manager' | 'terminal' | 'system',
    line?: number
  ) => void;
}

type SvgBackdrop = 'light' | 'grid' | 'dark';
const SVG_ZOOM_STEPS = [50, 75, 100, 150, 200, 300, 400] as const;

const SVG_CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: '#e5e7eb',
  backgroundImage:
    'linear-gradient(45deg, #cbd5e1 25%, transparent 25%), linear-gradient(-45deg, #cbd5e1 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #cbd5e1 75%), linear-gradient(-45deg, transparent 75%, #cbd5e1 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
};

export const FilePreviewDrawer: React.FC<Props> = ({
  target,
  width = 520,
  canGoBack = false,
  canGoForward = false,
  onNavigateBack,
  onNavigateForward,
  onPointerEnter,
  onPointerLeave,
  onClose,
  onNavigate,
  onLaunchExternal,
}) => {
  const windowCloseInset = useWindowCloseInset();
  const [data, setData] = useState<FilePreviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>(() =>
    target.startLine !== undefined ? 'source' : 'rendered'
  );
  const [copied, setCopied] = useState(false);
  const [imageBroken, setImageBroken] = useState(false);
  const [imageRetryNonce, setImageRetryNonce] = useState(0);
  const [htmlReloadNonce, setHtmlReloadNonce] = useState(0);
  const [svgBackdrop, setSvgBackdrop] = useState<SvgBackdrop>('light');
  const [svgZoom, setSvgZoom] = useState<number | null>(null);
  const [svgNaturalSize, setSvgNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [lightbox, setLightbox] = useState<{ images: PreviewImageItem[]; index: number } | null>(
    null
  );
  const highlightRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setViewMode(target.startLine !== undefined ? 'source' : 'rendered');
    setImageBroken(false);
    setImageRetryNonce(0);
    setHtmlReloadNonce(0);
    setSvgZoom(null);
    setSvgNaturalSize(null);
    void window.superHarness
      .readFilePreview(target.path, target.startLine, target.endLine)
      .then((res) => {
        if (!active) return;
        setData(res);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [target.path, target.startLine, target.endLine]);

  useEffect(() => {
    if (!loading && highlightRef.current) {
      highlightRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [loading, data?.path, target.startLine]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !lightbox) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, lightbox]);

  const parentDir = useMemo(() => {
    const cleaned = target.path.replace(/\/+$/, '');
    const idx = cleaned.lastIndexOf('/');
    return idx > 0 ? cleaned.slice(0, idx) : '/';
  }, [target.path]);

  const renderedMd = useMemo(() => {
    if (data?.kind === 'markdown' && data.content) {
      return renderMarkdownHtml(data.content, { baseDir: parentDir });
    }
    return '';
  }, [data, parentDir]);

  const lines = useMemo(() => {
    if (!data?.content) return [];
    return data.content.split('\n');
  }, [data?.content]);

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement | null;
    const imgEl = el?.closest?.<HTMLImageElement>('img[data-sh-preview-src]:not([data-sh-broken="true"])');
    if (imgEl) {
      e.preventDefault();
      e.stopPropagation();
      const allImgs = Array.from(
        e.currentTarget.querySelectorAll<HTMLImageElement>(
          'img[data-sh-preview-src]:not([data-sh-broken="true"])'
        )
      );
      const images: PreviewImageItem[] = allImgs.map((node) => ({
        src: node.dataset.shPreviewSrc || node.src,
        name: node.dataset.shPreviewName || node.alt || undefined,
        path: node.dataset.shPreviewPath || undefined,
      }));
      const clickedIndex = Math.max(0, allImgs.indexOf(imgEl));
      if (images.length > 0) {
        setLightbox({ images, index: clickedIndex });
      }
      return;
    }

    const linkEl = el?.closest?.<HTMLAnchorElement>('a[href]');
    if (linkEl) {
      const href = linkEl.getAttribute('href') || '';
      const parsed = parseFileLinkHref(href);
      if (parsed) {
        e.preventDefault();
        e.stopPropagation();
        onNavigate({ path: parsed.filePath, startLine: parsed.startLine, endLine: parsed.endLine });
      }
    }
  };

  const handleCopy = () => {
    void navigator.clipboard.writeText(target.path);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const isRenderableText = data?.kind === 'markdown' || data?.kind === 'html' || data?.kind === 'svg';
  const isFullBleedFrame =
    !loading &&
    !data?.error &&
    (data?.kind === 'pdf' ||
      ((data?.kind === 'html' || data?.kind === 'svg') && viewMode === 'rendered'));

  const stepSvgZoom = (dir: -1 | 1) => {
    setSvgZoom((prev) => {
      const current = prev ?? 100;
      if (dir > 0) {
        return SVG_ZOOM_STEPS.find((s) => s > current) ?? SVG_ZOOM_STEPS[SVG_ZOOM_STEPS.length - 1];
      }
      const lower = [...SVG_ZOOM_STEPS].reverse().find((s) => s < current);
      return lower ?? SVG_ZOOM_STEPS[0];
    });
  };

  return (
    <aside
      tabIndex={-1}
      data-select-scope-root="true"
      data-preview-browser="true"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={{ width }}
      className="max-w-[calc(100%-320px)] shrink-0 h-full flex flex-col border-l border-line-subtle bg-surface-rail focus:outline-none focus-visible:shadow-none"
    >
      <div
        className={`sh-drag-region h-12 px-4 border-b border-line-hairline flex items-center justify-between gap-2 shrink-0 ${windowCloseInset}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {(onNavigateBack || onNavigateForward) && (
            <div className="flex items-center gap-0.5 shrink-0 -ml-1.5">
              <IconButton
                size="xs"
                label="Back in preview (Alt+← / Mouse Back)"
                disabled={!canGoBack}
                onClick={onNavigateBack}
              >
                <ChevronLeft className="w-4 h-4" />
              </IconButton>
              <IconButton
                size="xs"
                label="Forward in preview (Alt+→ / Mouse Forward)"
                disabled={!canGoForward}
                onClick={onNavigateForward}
              >
                <ChevronRight className="w-4 h-4" />
              </IconButton>
            </div>
          )}
          {data?.isDirectory ? (
            <Folder className="w-4 h-4 text-ink-secondary shrink-0" />
          ) : data?.kind === 'html' ? (
            <Globe className="w-4 h-4 text-ink-muted shrink-0" />
          ) : data?.kind === 'svg' || data?.kind === 'image' ? (
            <ImageIcon className="w-4 h-4 text-ink-muted shrink-0" />
          ) : (
            <FileCode2 className="w-4 h-4 text-ink-muted shrink-0" />
          )}
          <span className="text-label font-medium text-ink-primary truncate">
            {data?.name || target.path.split('/').pop()}
          </span>
          {target.startLine && (
            <Badge mono>
              L{target.startLine}
              {target.endLine && target.endLine !== target.startLine ? `–${target.endLine}` : ''}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {isRenderableText && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setViewMode((m) => (m === 'rendered' ? 'source' : 'rendered'))}
              title={
                viewMode === 'rendered'
                  ? `View raw ${data.kind} source`
                  : `View rendered ${data.kind}`
              }
            >
              {viewMode === 'rendered' ? 'Source' : 'Preview'}
            </Button>
          )}
          {data?.kind === 'html' && viewMode === 'rendered' && (
            <IconButton
              label="Reload HTML preview"
              onClick={() => setHtmlReloadNonce((n) => n + 1)}
            >
              <RotateCw className="w-3.5 h-3.5" />
            </IconButton>
          )}
          {(data?.kind === 'html' || data?.kind === 'svg') && (
            <IconButton
              label="Open in Default Browser"
              onClick={() => onLaunchExternal(target.path, 'system')}
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </IconButton>
          )}
          <IconButton
            label="Open in Default Editor"
            onClick={() => onLaunchExternal(target.path, 'editor', target.startLine)}
          >
            <Code2 className="w-3.5 h-3.5" />
          </IconButton>
          <IconButton
            label="Open in Default File Viewer"
            onClick={() =>
              onLaunchExternal(data?.isDirectory ? target.path : parentDir, 'file-manager')
            }
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </IconButton>
          <IconButton
            label="Open in Terminal"
            onClick={() =>
              onLaunchExternal(data?.isDirectory ? target.path : parentDir, 'terminal')
            }
          >
            <Terminal className="w-3.5 h-3.5" />
          </IconButton>
          <IconButton label="Copy path" onClick={handleCopy}>
            {copied ? (
              <Check className="w-3.5 h-3.5 text-status-success" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </IconButton>
          <IconButton label="Close preview (Esc)" onClick={onClose}>
            <X className="w-4 h-4" />
          </IconButton>
        </div>
      </div>

      <div className="px-3.5 py-1.5 border-b border-line-hairline bg-surface-code flex items-center justify-between gap-2 text-micro font-mono text-ink-faint">
        <span className="truncate" title={target.path}>
          {target.path}
        </span>
        {data && !data.isDirectory && (
          <span className="shrink-0">
            {data.lineCount ? `${data.lineCount} lines · ` : ''}
            {data.sizeBytes >= 1024
              ? `${(data.sizeBytes / 1024).toFixed(1)} KB`
              : `${data.sizeBytes} B`}
          </span>
        )}
      </div>

      <div
        tabIndex={-1}
        data-select-scope="preview"
        className={`flex-1 ${
          isFullBleedFrame ? 'overflow-hidden' : 'overflow-auto'
        } bg-surface-canvas/40 focus:outline-none focus-visible:shadow-none`}
      >
        {loading ? (
          <div className="py-16 flex items-center justify-center gap-2 text-caption text-ink-faint">
            <WorkingOrb tone="master" size="md" />
            Loading preview…
          </div>
        ) : data?.error ? (
          <div className="p-5 text-caption text-status-danger font-mono">{data.error}</div>
        ) : data?.kind === 'image' ? (
          <div className="p-5 flex items-center justify-center min-h-[260px]">
            {imageBroken ? (
              <div className="flex flex-col items-center justify-center gap-3 text-center max-w-sm rounded-[var(--radius-xl)] border border-dashed border-line-subtle bg-surface-subtle px-6 py-7">
                <span className="w-11 h-11 rounded-[var(--radius-lg)] bg-surface-code shadow-[inset_0_0_0_1px_var(--sh-line-hairline)] flex items-center justify-center text-ink-muted">
                  <ImageOff className="w-5 h-5" />
                </span>
                <div className="space-y-1 min-w-0 max-w-full">
                  <div className="text-label font-medium text-ink-secondary truncate">
                    {data.name || 'Image unavailable'}
                  </div>
                  <div className="text-caption text-ink-faint">
                    This image could not be loaded.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setImageBroken(false);
                    setImageRetryNonce((n) => n + 1);
                  }}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--radius-md)] border border-line-subtle bg-surface-raised/60 hover:bg-surface-raised text-caption font-medium text-ink-secondary hover:text-ink-primary transition-colors cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  <span className="sh-cap-center">Retry</span>
                </button>
              </div>
            ) : (
              <img
                src={
                  imageRetryNonce > 0
                    ? `${mediaUrlForPath(data.path)}&_sh_retry=${imageRetryNonce}`
                    : mediaUrlForPath(data.path)
                }
                alt={data.name}
                onError={() => setImageBroken(true)}
                onClick={() =>
                  setLightbox({
                    images: [{ src: mediaUrlForPath(data.path), name: data.name, path: data.path }],
                    index: 0,
                  })
                }
                className="max-w-full max-h-[75vh] rounded-xl border border-line-subtle object-contain bg-black/30 cursor-zoom-in"
              />
            )}
          </div>
        ) : data?.kind === 'video' ? (
          <div className="p-5 flex items-center justify-center min-h-[260px]">
            <video
              controls
              playsInline
              preload="metadata"
              src={mediaUrlForPath(data.path)}
              className="max-w-full max-h-[75vh] rounded-xl border border-line-subtle bg-black"
            />
          </div>
        ) : data?.kind === 'pdf' ? (
          <iframe
            src={mediaUrlForPath(data.path)}
            title={data.name}
            className="w-full h-full min-h-[400px] border-0 bg-neutral-900"
          />
        ) : data?.kind === 'directory' ? (
          <div className="p-2.5 space-y-0.5">
            {target.path !== '/' && (
              <button
                type="button"
                onClick={() => onNavigate({ path: parentDir })}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-caption text-ink-muted hover:text-ink-primary hover:bg-white/[0.05] cursor-pointer"
              >
                <ArrowUpLeft className="w-3.5 h-3.5" />
                <span>..</span>
              </button>
            )}
            {(data.entries ?? []).map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => onNavigate({ path: entry.path })}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-label text-ink-secondary hover:text-ink-primary hover:bg-white/[0.05] text-left cursor-pointer"
              >
                {entry.isDirectory ? (
                  <Folder className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-ink-faint shrink-0" />
                )}
                <span className="truncate flex-1">{entry.name}</span>
                {entry.sizeBytes !== undefined && (
                  <span className="text-micro font-mono text-ink-faint shrink-0">
                    {entry.sizeBytes >= 1024
                      ? `${(entry.sizeBytes / 1024).toFixed(1)} KB`
                      : `${entry.sizeBytes} B`}
                  </span>
                )}
              </button>
            ))}
          </div>
        ) : data?.kind === 'html' && viewMode === 'rendered' ? (
          <iframe
            key={`${data.path}:${htmlReloadNonce}`}
            src={
              htmlReloadNonce > 0
                ? `${mediaUrlForPath(data.path)}&_sh_reload=${htmlReloadNonce}`
                : mediaUrlForPath(data.path)
            }
            title={data.name}
            sandbox="allow-scripts allow-forms allow-popups allow-downloads"
            className="w-full h-full min-h-[420px] border-0 bg-white block"
          />
        ) : data?.kind === 'svg' && viewMode === 'rendered' ? (
          <div className="h-full flex flex-col min-h-[300px]">
            <div className="px-3.5 py-2 border-b border-line-hairline bg-surface-rail/70 flex items-center justify-between gap-2 shrink-0">
              <div className="inline-flex items-center rounded-md border border-line-hairline bg-surface-code p-0.5 text-micro">
                {(['light', 'grid', 'dark'] as const).map((bg) => (
                  <button
                    key={bg}
                    type="button"
                    onClick={() => setSvgBackdrop(bg)}
                    className={`px-2 py-0.5 rounded capitalize cursor-pointer transition-colors ${
                      svgBackdrop === bg
                        ? 'bg-white/[0.12] text-ink-primary font-medium'
                        : 'text-ink-faint hover:text-ink-secondary'
                    }`}
                  >
                    {bg}
                  </button>
                ))}
              </div>
              <div className="inline-flex items-center gap-1 text-micro font-mono text-ink-secondary">
                <IconButton label="Zoom out" onClick={() => stepSvgZoom(-1)}>
                  <Minus className="w-3.5 h-3.5" />
                </IconButton>
                <button
                  type="button"
                  onClick={() => setSvgZoom(null)}
                  title="Fit SVG to panel"
                  className="px-1.5 py-0.5 rounded hover:bg-white/[0.08] text-ink-secondary hover:text-ink-primary cursor-pointer min-w-[44px] text-center"
                >
                  {svgZoom === null ? 'Fit' : `${svgZoom}%`}
                </button>
                <IconButton label="Zoom in" onClick={() => stepSvgZoom(1)}>
                  <Plus className="w-3.5 h-3.5" />
                </IconButton>
                <IconButton
                  label="Open full-screen lightbox"
                  onClick={() =>
                    setLightbox({
                      images: [{ src: mediaUrlForPath(data.path), name: data.name, path: data.path }],
                      index: 0,
                    })
                  }
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </IconButton>
              </div>
            </div>
            <div
              className={`flex-1 overflow-auto p-4 flex ${
                svgZoom === null ? 'items-center justify-center' : 'items-start justify-start'
              } ${
                svgBackdrop === 'light'
                  ? 'bg-white'
                  : svgBackdrop === 'dark'
                    ? 'bg-surface-canvas'
                    : ''
              }`}
              style={svgBackdrop === 'grid' ? SVG_CHECKERBOARD_STYLE : undefined}
            >
              {imageBroken ? (
                <div className="m-auto flex flex-col items-center justify-center gap-3 text-center max-w-sm rounded-[var(--radius-xl)] border border-dashed border-line-subtle bg-surface-subtle px-6 py-7">
                  <span className="w-11 h-11 rounded-[var(--radius-lg)] bg-surface-code shadow-[inset_0_0_0_1px_var(--sh-line-hairline)] flex items-center justify-center text-ink-muted">
                    <ImageOff className="w-5 h-5" />
                  </span>
                  <div className="space-y-1 min-w-0 max-w-full">
                    <div className="text-label font-medium text-ink-secondary truncate">
                      {data.name || 'SVG unavailable'}
                    </div>
                    <div className="text-caption text-ink-faint">
                      Could not render this SVG. Switch to Source to inspect its markup.
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setImageBroken(false);
                        setImageRetryNonce((n) => n + 1);
                      }}
                      className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--radius-md)] border border-line-subtle bg-surface-raised/60 hover:bg-surface-raised text-caption font-medium text-ink-secondary hover:text-ink-primary transition-colors cursor-pointer"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span className="sh-cap-center">Retry</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('source')}
                      className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--radius-md)] border border-line-subtle bg-surface-raised/60 hover:bg-surface-raised text-caption font-medium text-ink-secondary hover:text-ink-primary transition-colors cursor-pointer"
                    >
                      <span className="sh-cap-center">View Source</span>
                    </button>
                  </div>
                </div>
              ) : (
                <img
                  src={
                    imageRetryNonce > 0
                      ? `${mediaUrlForPath(data.path)}&_sh_retry=${imageRetryNonce}`
                      : mediaUrlForPath(data.path)
                  }
                  alt={data.name}
                  onError={() => setImageBroken(true)}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    setSvgNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                  }}
                  onClick={() =>
                    setLightbox({
                      images: [{ src: mediaUrlForPath(data.path), name: data.name, path: data.path }],
                      index: 0,
                    })
                  }
                  style={
                    svgZoom !== null
                      ? {
                          width: Math.round(((svgNaturalSize?.w || 720) * svgZoom) / 100),
                          height: 'auto',
                          maxWidth: 'none',
                        }
                      : svgNaturalSize && svgNaturalSize.w === 0
                        ? { width: '100%', height: 'auto' }
                        : undefined
                  }
                  className={
                    svgZoom === null
                      ? 'max-w-full max-h-[75vh] object-contain cursor-zoom-in block'
                      : 'cursor-zoom-in block shrink-0'
                  }
                />
              )}
            </div>
          </div>
        ) : data?.kind === 'markdown' && viewMode === 'rendered' ? (
          <div
            className="sh-markdown p-5"
            onClick={handleMarkdownClick}
            dangerouslySetInnerHTML={{ __html: renderedMd }}
          />
        ) : data?.kind === 'binary' ? (
          <div className="p-8 text-center space-y-3">
            <div className="text-body text-ink-secondary">Binary file preview not available</div>
            <Button variant="secondary" onClick={() => onLaunchExternal(target.path, 'editor')}>
              Open in Default Editor
            </Button>
          </div>
        ) : (
          <div className="py-3 font-mono text-caption leading-6">
            {lines.map((line, idx) => {
              const lineNum = idx + 1;
              const isHighlighted =
                target.startLine !== undefined &&
                lineNum >= target.startLine &&
                lineNum <= (target.endLine ?? target.startLine);
              return (
                <div
                  key={lineNum}
                  ref={lineNum === target.startLine ? highlightRef : undefined}
                  className={`flex px-3 ${
                    isHighlighted
                      ? 'bg-indigo-500/20 text-ink-primary'
                      : 'text-ink-secondary hover:bg-white/[0.02]'
                  }`}
                >
                  <span className="w-11 pr-3 text-right select-none text-ink-faint shrink-0">
                    {lineNum}
                  </span>
                  <span className="whitespace-pre-wrap break-all flex-1">{line || ' '}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
    </aside>
  );
};

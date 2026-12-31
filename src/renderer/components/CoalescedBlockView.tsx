import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Copy,
  FileCode2,
  FileText,
  Globe,
  HelpCircle,
  History,
  ImageOff,
  Maximize2,
  Play,
  RotateCcw,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { MessageSourceKind, UnifiedBlock, UnifiedMessage } from '../../shared/types';
import { parseCodexDirectiveBlocks } from '../../shared/codexDirectives';
import { Badge, Button, CollapsibleCard, DisclosureRow, WorkingIndicator } from '../ui';
import {
  embedUrlForPath,
  mediaUrlForPath,
  parseFileLinkHref,
  parseSessionLinkHref,
  parseSidecarLinkHref,
  parseTaskNotification,
  renderMarkdownHtml,
  splitAgentEmbeds,
  unwrapSystemEnvelope,
} from '../utils/format';
import type { PreviewImageItem } from './ImageLightbox';

export type TraceBlock = Extract<
  UnifiedBlock,
  { type: 'thinking' | 'command' | 'file_change' | 'tool_call' | 'web_search' | 'notice' }
>;

export function isTraceBlock(b: UnifiedBlock): b is TraceBlock {
  return b.type !== 'text' && b.type !== 'image' && b.type !== 'video' && b.type !== 'question';
}

export type BlockSegment =
  | { kind: 'single'; block: UnifiedBlock }
  | { kind: 'images'; blocks: Array<Extract<UnifiedBlock, { type: 'image' }>> }
  | { kind: 'trace'; blocks: TraceBlock[] };

/**
 * Groups consecutive trace blocks (thinking / commands / file_changes / tool_calls)
 * into a single collapsible summary and consecutive image blocks into a horizontal
 * thumbnail strip, while leaving prose and questions directly visible.
 */
export function segmentBlocks(blocks: UnifiedBlock[]): BlockSegment[] {
  const expanded: UnifiedBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text.includes('::browser-complete{')) {
      expanded.push(...parseCodexDirectiveBlocks(b.text));
    } else {
      expanded.push(b);
    }
  }
  const segments: BlockSegment[] = [];
  for (const b of expanded) {
    if (isTraceBlock(b)) {
      const last = segments[segments.length - 1];
      if (last && last.kind === 'trace') {
        last.blocks.push(b);
      } else {
        segments.push({ kind: 'trace', blocks: [b] });
      }
    } else if (b.type === 'image') {
      const last = segments[segments.length - 1];
      if (last && last.kind === 'images') {
        last.blocks.push(b);
      } else if (last && last.kind === 'single' && last.block.type === 'image') {
        segments[segments.length - 1] = { kind: 'images', blocks: [last.block, b] };
      } else {
        segments.push({ kind: 'single', block: b });
      }
    } else {
      segments.push({ kind: 'single', block: b });
    }
  }
  return segments;
}

interface TraceGroupProps {
  blocks: TraceBlock[];
  onOpenPath?: (filePath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onOpenSessionLink?: (href: string) => void;
  onPreviewImage?: (images: PreviewImageItem[], index: number) => void;
}

const CoalescedTerminalBody: React.FC<{
  commands: Array<Extract<UnifiedBlock, { type: 'command' }>>;
}> = ({ commands }) => (
  <div className="rounded-xl bg-surface-code shadow-[inset_0_1px_2px_rgba(0,0,0,0.28)] px-3.5 py-2.5 space-y-2.5 max-h-72 overflow-y-auto font-mono text-micro">
    {commands.map((cmd, idx) => (
      <div key={idx} className={idx > 0 ? 'pt-2.5 border-t border-white/[0.05] space-y-1.5' : 'space-y-1.5'}>
        <div className="flex items-start gap-2 text-ink-secondary leading-relaxed">
          <span className="text-ink-faint select-none shrink-0">$</span>
          <code className="break-all flex-1">{cmd.command}</code>
          {cmd.exitCode !== undefined && cmd.exitCode !== null && cmd.exitCode !== 0 && (
            <Badge tone="danger" mono className="shrink-0 mt-0.5">
              exit {cmd.exitCode}
            </Badge>
          )}
        </div>
        {cmd.output?.trim() && (
          <pre className="text-ink-muted whitespace-pre-wrap break-all pl-3.5 leading-relaxed">
            {cmd.output.trim()}
          </pre>
        )}
      </div>
    ))}
  </div>
);

const CoalescedTerminalGroup: React.FC<{
  commands: Array<Extract<UnifiedBlock, { type: 'command' }>>;
}> = ({ commands }) => {
  const firstCmd = commands[0]?.command || '';
  const failedCount = commands.filter(
    (c) => c.exitCode !== undefined && c.exitCode !== null && c.exitCode !== 0
  ).length;

  return (
    <CollapsibleCard
      variant="plain"
      icon={<Terminal className="w-3 h-3 text-ink-faint" />}
      title={
        <span className="font-mono font-normal text-ink-secondary">
          {commands.length} commands
        </span>
      }
      preview={<code className="font-mono text-ink-faint">{firstCmd}</code>}
      meta={
        failedCount > 0 ? (
          <Badge tone="danger" mono>
            {failedCount} failed
          </Badge>
        ) : undefined
      }
    >
      <CoalescedTerminalBody commands={commands} />
    </CollapsibleCard>
  );
};

const SYSTEM_NOTICE_TITLES = new Set([
  'Context compacted',
  'Context compacted automatically',
  'Stopped',
  'Turn interrupted',
  'Subagent activity',
]);

export const CollapsedTraceGroup: React.FC<TraceGroupProps> = React.memo(({ blocks, onOpenPath, onOpenSessionLink, onPreviewImage }) => {
  const { summary, hiddenNoticeBlock } = useMemo(() => {
    let thinkCount = 0;
    let cmdCount = 0;
    let fileCount = 0;
    let toolCount = 0;
    let searchCount = 0;
    let headlineNotice: Extract<UnifiedBlock, { type: 'notice' }> | null = null;
    let firstNoticeTitle: string | null = null;

    for (const b of blocks) {
      if (b.type === 'thinking') thinkCount++;
      else if (b.type === 'command') cmdCount++;
      else if (b.type === 'file_change') fileCount += b.changes.length;
      else if (b.type === 'web_search') searchCount++;
      else if (b.type === 'tool_call') toolCount++;
      else if (b.type === 'notice' && b.title.trim()) {
        if (!firstNoticeTitle) firstNoticeTitle = b.title.trim();
        if (!b.detail && !SYSTEM_NOTICE_TITLES.has(b.title.trim())) {
          headlineNotice = b;
        }
      }
    }

    // When a browser/CUA tool trace ends with a completion headline (e.g. from
    // `::browser-complete{title="..."}`), promote that headline to the disclosure label.
    if (headlineNotice && cmdCount === 0 && fileCount === 0 && searchCount === 0) {
      return { summary: headlineNotice.title.trim(), hiddenNoticeBlock: headlineNotice };
    }

    const parts: string[] = [];
    if (cmdCount > 0) parts.push(cmdCount === 1 ? 'Ran command' : `Ran ${cmdCount} commands`);
    if (fileCount > 0) parts.push(fileCount === 1 ? 'Edited file' : `Edited ${fileCount} files`);
    if (searchCount > 0) parts.push(searchCount === 1 ? 'Searched web' : `${searchCount} searches`);
    if (toolCount > 0) parts.push(toolCount === 1 ? 'Used tool' : `${toolCount} tool calls`);
    if (headlineNotice) parts.push(headlineNotice.title.trim());
    if (parts.length === 0 && thinkCount > 0) parts.push('Thought');
    if (parts.length === 0 && firstNoticeTitle) parts.push(firstNoticeTitle);
    if (parts.length === 0) parts.push(`${blocks.length} steps`);
    return { summary: parts.join(' · '), hiddenNoticeBlock: headlineNotice };
  }, [blocks]);

  // Coalesce all terminal commands in this trace group into one unified terminal block
  const renderItems = useMemo(() => {
    const visibleBlocks = hiddenNoticeBlock
      ? blocks.filter((b) => b !== hiddenNoticeBlock)
      : blocks;
    const allCommands = visibleBlocks.filter(
      (b): b is Extract<UnifiedBlock, { type: 'command' }> => b.type === 'command'
    );
    if (allCommands.length <= 1) {
      return visibleBlocks.map((b, i) => ({ kind: 'block' as const, key: `b-${i}`, block: b }));
    }
    const items: Array<
      | { kind: 'block'; key: string; block: UnifiedBlock }
      | { kind: 'commands'; key: string; commands: Array<Extract<UnifiedBlock, { type: 'command' }>> }
    > = [];
    let insertedCommands = false;
    visibleBlocks.forEach((b, i) => {
      if (b.type === 'command') {
        if (!insertedCommands) {
          insertedCommands = true;
          items.push({ kind: 'commands', key: `cmds-${i}`, commands: allCommands });
        }
        return;
      }
      items.push({ kind: 'block', key: `b-${i}`, block: b });
    });
    return items;
  }, [blocks, hiddenNoticeBlock]);

  if (blocks.length === 1 && blocks[0].type === 'notice' && !blocks[0].detail) {
    return <div className="my-1 text-caption text-ink-muted">{blocks[0].title}</div>;
  }

  return (
    <DisclosureRow label={summary}>
      {renderItems.map((item) =>
        item.kind === 'commands' ? (
          renderItems.length === 1 ? (
            <CoalescedTerminalBody key={item.key} commands={item.commands} />
          ) : (
            <CoalescedTerminalGroup key={item.key} commands={item.commands} />
          )
        ) : (
          <CoalescedBlockView
            key={item.key}
            block={item.block}
            onOpenPath={onOpenPath}
            onOpenSessionLink={onOpenSessionLink}
            onPreviewImage={onPreviewImage}
          />
        )
      )}
    </DisclosureRow>
  );
});

interface AgentEmbedFrameProps {
  filePath: string;
  title: string;
  onOpenPath?: (filePath: string) => void;
}

const AgentEmbedFrame: React.FC<AgentEmbedFrameProps> = React.memo(
  ({ filePath, title, onOpenPath }) => {
    const token = useMemo(
      () => `emb-${Math.random().toString(36).slice(2, 10)}`,
      [filePath]
    );
    const [height, setHeight] = useState(340);
    const [reloadKey, setReloadKey] = useState(0);

    useEffect(() => {
      const onMessage = (ev: MessageEvent) => {
        const data = ev.data as
          | { type?: string; token?: string; height?: number; text?: string }
          | null;
        if (!data || data.token !== token) return;
        if (data.type === 'sh-embed-resize' && typeof data.height === 'number') {
          const clamped = Math.max(96, Math.min(760, Math.ceil(data.height) + 2));
          setHeight((prev) => (Math.abs(prev - clamped) <= 2 ? prev : clamped));
        } else if (data.type === 'sh-embed-copy' && typeof data.text === 'string') {
          void navigator.clipboard?.writeText(data.text).catch(() => {});
        }
      };
      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, [token]);

    const src = useMemo(
      () => `${embedUrlForPath(filePath, token)}&r=${reloadKey}`,
      [filePath, token, reloadKey]
    );

    return (
      <div className="my-2.5 rounded-xl border border-line-hairline bg-surface-subtle/40 overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-line-hairline bg-surface-subtle/60 text-micro text-ink-faint">
          <div className="flex items-center gap-1.5 min-w-0">
            <Globe className="w-3 h-3 shrink-0 text-ink-muted" />
            <span className="truncate font-mono">{title}</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              title="Reload preview"
              className="p-1 rounded hover:bg-white/5 hover:text-ink-primary transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
            {onOpenPath && (
              <button
                type="button"
                onClick={() => onOpenPath(filePath)}
                title="Open in full preview panel"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 hover:text-ink-primary transition-colors cursor-pointer"
              >
                <Maximize2 className="w-3 h-3" />
                <span>Open</span>
              </button>
            )}
          </div>
        </div>
        <div className="p-3">
          <iframe
            key={reloadKey}
            src={src}
            title={title}
            sandbox="allow-scripts allow-forms allow-popups allow-downloads"
            style={{ height }}
            className="w-full border-0 block bg-transparent"
          />
        </div>
      </div>
    );
  }
);

export const InteractiveQuestionCard: React.FC<{
  questions: Extract<UnifiedBlock, { type: 'question' }>['questions'];
  onQuickReply?: (text: string) => void;
}> = ({ questions, onQuickReply }) => {
  const [selected, setSelected] = useState<Record<number, string[]>>({});
  const [submitted, setSubmitted] = useState(false);

  const selectableIndices = useMemo(
    () => questions.map((q, qi) => (q.options.length > 0 ? qi : -1)).filter((qi) => qi >= 0),
    [questions]
  );
  const answeredCount = selectableIndices.filter((qi) => (selected[qi]?.length ?? 0) > 0).length;
  const allAnswered = selectableIndices.length > 0 && answeredCount === selectableIndices.length;

  const toggleOption = (qi: number, opt: string, multiSelect?: boolean) => {
    if (submitted) return;
    setSelected((prev) => {
      if (multiSelect) {
        const cur = prev[qi] ?? [];
        const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
        return { ...prev, [qi]: next };
      }
      return { ...prev, [qi]: [opt] };
    });
  };

  const handleSubmitAll = () => {
    if (!onQuickReply || submitted || !allAnswered) return;
    const lines = questions
      .map((q, qi) => {
        const picks = selected[qi];
        return picks && picks.length > 0 ? `${q.question}: ${picks.join(', ')}` : null;
      })
      .filter((x): x is string => Boolean(x));
    if (lines.length === 0) return;
    setSubmitted(true);
    onQuickReply(lines.join('\n'));
  };

  const remaining = Math.max(0, selectableIndices.length - answeredCount);

  return (
    <div
      data-question-card="true"
      className="my-3 rounded-xl border border-line-subtle bg-surface-subtle/75 p-4 space-y-4"
    >
      <div className="flex items-center justify-between gap-2 text-caption">
        <div className="flex items-center gap-1.5 text-amber-400 font-medium">
          <HelpCircle className="w-4 h-4 shrink-0" />
          <span>
            {questions.length === 1 ? 'Question' : `${questions.length} Questions`}
          </span>
        </div>
        {selectableIndices.length > 1 && (
          <span
            className={`text-micro tabular-nums font-medium ${
              allAnswered ? 'text-emerald-400' : 'text-ink-muted'
            }`}
          >
            {answeredCount}/{selectableIndices.length}
          </span>
        )}
      </div>

      <div className="space-y-4">
        {questions.map((q, qi) => {
          const picks = selected[qi] ?? [];
          return (
            <div key={qi} className="space-y-2">
              <div className="space-y-0.5">
                <div className="text-label font-semibold text-ink-primary">{q.question}</div>
                {q.multiSelect && (
                  <div className="text-micro text-ink-muted">Select all that apply</div>
                )}
              </div>
              {q.options.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {q.options.map((opt, oi) => {
                    const isPicked = picks.includes(opt);
                    return (
                      <button
                        key={oi}
                        type="button"
                        disabled={submitted}
                        data-question-option={`${qi}-${oi}`}
                        aria-pressed={isPicked}
                        onClick={() => toggleOption(qi, opt, q.multiSelect)}
                        className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg border text-left text-caption font-medium transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default ${
                          isPicked
                            ? 'border-emerald-400/55 bg-emerald-500/15 text-ink-primary'
                            : 'border-line-hairline bg-surface-raised/65 hover:bg-surface-hover text-ink-secondary'
                        }`}
                      >
                        <span className="w-5 h-5 inline-flex items-center justify-center shrink-0">
                          {isPicked ? (
                            <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                          ) : q.multiSelect ? (
                            <Square className="w-[18px] h-[18px] text-ink-faint" />
                          ) : (
                            <Circle className="w-[18px] h-[18px] text-ink-faint" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 leading-snug">{opt}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {selectableIndices.length > 0 && (
        <div className="pt-1 flex justify-end">
          <Button
            size="sm"
            variant="primary"
            disabled={!allAnswered || submitted}
            onClick={handleSubmitAll}
            data-question-submit="true"
            className={
              allAnswered && !submitted
                ? '!bg-emerald-500 hover:!bg-emerald-400 !text-black font-semibold'
                : undefined
            }
          >
            {submitted
              ? 'Submitting…'
              : allAnswered
                ? questions.length > 1
                  ? 'Submit answers'
                  : 'Submit'
                : remaining === 1
                  ? 'Select 1 choice'
                  : `Select ${remaining} more`}
          </Button>
        </div>
      )}
    </div>
  );
};

interface Props {
  block: UnifiedBlock;
  onQuickReply?: (text: string) => void;
  onOpenPath?: (filePath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onOpenSessionLink?: (href: string) => void;
  onOpenSidecarLink?: (href: string) => void;
  onPreviewImage?: (images: PreviewImageItem[], index: number) => void;
}

export const CoalescedBlockView: React.FC<Props> = React.memo(
  ({ block, onQuickReply, onOpenPath, onOpenSessionLink, onOpenSidecarLink, onPreviewImage }) => {
  const [imageBroken, setImageBroken] = useState(false);
  const textContent = block.type === 'text' ? block.text : '';
  const textSegments = useMemo(() => {
    if (!textContent) return [];
    return splitAgentEmbeds(textContent);
  }, [textContent]);
  const renderedHtml = useMemo(() => {
    if (!textContent) return '';
    if (textSegments.length === 1 && textSegments[0].kind === 'markdown') {
      return renderMarkdownHtml(textSegments[0].text);
    }
    return '';
  }, [textContent, textSegments]);

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (!href) return;
    e.preventDefault();
    e.stopPropagation();

    if (parseSidecarLinkHref(href)) {
      onOpenSidecarLink?.(href);
      return;
    }

    if (parseSessionLinkHref(href)) {
      onOpenSessionLink?.(href);
      return;
    }

    const parsedFile = parseFileLinkHref(href);
    if (parsedFile) {
      onOpenPath?.(parsedFile.filePath, {
        startLine: parsedFile.startLine,
        endLine: parsedFile.endLine,
      });
      return;
    }
    if (href.startsWith('http://') || href.startsWith('https://')) {
      void window.superHarness.openExternalUrl(href);
    }
  };

  if (block.type === 'text') {
    if (block.text.includes('::browser-complete{')) {
      const parsed = parseCodexDirectiveBlocks(block.text);
      if (parsed.some((sub) => sub.type !== 'text')) {
        return (
          <div className="space-y-1.5">
            {parsed.map((sub, i) =>
              sub.type === 'notice' ? (
                <div key={i} className="text-caption text-ink-muted">
                  {sub.title}
                </div>
              ) : (
                <CoalescedBlockView
                  key={i}
                  block={sub}
                  onQuickReply={onQuickReply}
                  onOpenPath={onOpenPath}
                  onOpenSessionLink={onOpenSessionLink}
                  onOpenSidecarLink={onOpenSidecarLink}
                  onPreviewImage={onPreviewImage}
                />
              )
            )}
          </div>
        );
      }
    }
    if (textSegments.length === 1 && textSegments[0].kind === 'markdown') {
      return (
        <div
          className="sh-markdown"
          onClick={handleMarkdownClick}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      );
    }
    return (
      <div className="space-y-2">
        {textSegments.map((seg, i) =>
          seg.kind === 'embed' ? (
            <AgentEmbedFrame
              key={`${seg.filePath}-${i}`}
              filePath={seg.filePath}
              title={seg.title}
              onOpenPath={onOpenPath}
            />
          ) : (
            <div
              key={i}
              className="sh-markdown"
              onClick={handleMarkdownClick}
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(seg.text) }}
            />
          )
        )}
      </div>
    );
  }

  if (block.type === 'image') {
    const src = block.dataUrl || mediaUrlForPath(block.path);
    if (imageBroken) {
      return (
        <div
          title={block.path || block.name || 'Image unavailable'}
          className="my-1.5 flex items-center gap-3 w-full max-w-[420px] rounded-[var(--radius-lg)] border border-dashed border-line-subtle bg-surface-subtle px-3.5 py-2.5"
        >
          <span className="w-9 h-9 rounded-[var(--radius-md)] bg-surface-code shadow-[inset_0_0_0_1px_var(--sh-line-hairline)] flex items-center justify-center text-ink-muted shrink-0">
            <ImageOff className="w-4 h-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-caption font-medium text-ink-secondary truncate">
              {block.name || 'Image unavailable'}
            </div>
            <div className="text-micro text-ink-faint">
              {block.name ? 'Image unavailable' : 'Could not be loaded'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setImageBroken(false)}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[var(--radius-sm)] border border-line-hairline text-micro font-medium text-ink-muted hover:text-ink-primary hover:bg-surface-raised hover:border-line-subtle transition-colors cursor-pointer shrink-0"
          >
            <span className="sh-cap-center">Retry</span>
          </button>
        </div>
      );
    }
    return (
      <div className="my-1.5">
        <button
          type="button"
          onClick={() =>
            onPreviewImage?.([{ src, name: block.name, path: block.path }], 0)
          }
          title={block.name ? `Preview ${block.name}` : 'Preview image'}
          className="inline-block rounded-xl overflow-hidden border border-line-subtle hover:border-line-strong hover:brightness-110 transition-all cursor-pointer bg-black/40"
        >
          <img
            src={src}
            alt={block.name || 'Attached image'}
            loading="lazy"
            decoding="async"
            onError={() => setImageBroken(true)}
            className="h-20 w-auto max-w-[144px] object-cover block"
          />
        </button>
      </div>
    );
  }

  if (block.type === 'video') {
    const src = mediaUrlForPath(block.path);
    const label = block.name || block.path.split('/').pop() || 'Video attachment';
    return (
      <div className="my-2 max-w-lg rounded-xl overflow-hidden border border-line-subtle bg-black/50">
        <video
          src={src}
          controls
          preload="metadata"
          playsInline
          className="w-full max-h-80 block bg-black"
        />
        <button
          type="button"
          onClick={() => onOpenPath?.(block.path)}
          title={block.path}
          className="w-full text-left px-3 py-1.5 text-micro text-ink-muted hover:text-ink-primary hover:bg-white/[0.04] truncate border-t border-line-hairline transition-colors cursor-pointer"
        >
          {label}
        </button>
      </div>
    );
  }

  if (block.type === 'question') {
    const isAnswered =
      Boolean(block.answered) || block.questions.some((q) => Boolean(q.answer));

    if (isAnswered) {
      return (
        <div className="my-3 rounded-xl border border-line-hairline bg-surface-subtle/60 overflow-hidden">
          <div className="px-4 py-2.5 flex items-center justify-between gap-2 border-b border-line-hairline">
            <div className="flex items-center gap-1.5 text-caption text-ink-muted">
              <HelpCircle className="w-3.5 h-3.5 text-ink-faint shrink-0" />
              <span>
                {block.questions.length} {block.questions.length === 1 ? 'question' : 'questions'}
              </span>
            </div>
            <Badge tone="success" icon={<Check className="w-2.5 h-2.5" />}>
              Answered
            </Badge>
          </div>
          <div className="divide-y divide-line-hairline">
            {block.questions.map((q, qi) => (
              <div key={qi} className="px-4 py-3 space-y-1">
                <div className="text-label font-medium text-ink-primary">{q.question}</div>
                <div className="text-body text-ink-secondary">
                  {q.answer || <span className="text-ink-faint italic">Answered</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      );
    }

    return <InteractiveQuestionCard questions={block.questions} onQuickReply={onQuickReply} />;
  }

  if (block.type === 'thinking') {
    const preview = (block.summary || block.text).replace(/\s+/g, ' ').slice(0, 90);
    return (
      <CollapsibleCard
        variant="plain"
        title="Thought"
        preview={preview}
        bodyClassName="max-h-72 overflow-y-auto"
      >
        <div className="text-caption text-ink-muted whitespace-pre-wrap leading-relaxed">
          {block.text}
        </div>
      </CollapsibleCard>
    );
  }

  if (block.type === 'command') {
    return (
      <CollapsibleCard
        variant="plain"
        icon={<Terminal className="w-3 h-3 text-ink-faint" />}
        title={<code className="font-mono font-normal text-ink-secondary">{block.command}</code>}
        meta={
          block.exitCode !== undefined && block.exitCode !== null && block.exitCode !== 0 ? (
            <Badge tone="danger" mono>
              exit {block.exitCode}
            </Badge>
          ) : undefined
        }
      >
        <pre className="rounded-xl bg-surface-code shadow-[inset_0_1px_2px_rgba(0,0,0,0.28)] px-3.5 py-2.5 max-h-64 overflow-y-auto text-micro text-ink-muted font-mono whitespace-pre-wrap break-all leading-relaxed">
          {block.output?.trim() || '(no output)'}
        </pre>
      </CollapsibleCard>
    );
  }

  if (block.type === 'file_change') {
    const cleanFilePath = (p: string) => p.replace(/^"|"$/g, '');
    const formatDiffLines = (diff: string): string[] => {
      const out: string[] = [];
      for (const rawLine of diff.split('\n')) {
        const m = rawLine.match(/^([+-]\s*)"([\s\S]*)"$/);
        if (m) {
          try {
            const unescaped = JSON.parse(`"${m[2]}"`) as string;
            const prefix = m[1].trim() === '+' ? '+ ' : '- ';
            for (const sub of unescaped.split('\n')) {
              out.push(`${prefix}${sub}`);
            }
            continue;
          } catch {
            // fall through
          }
        }
        out.push(rawLine);
      }
      return out;
    };

    const label =
      block.changes.length === 1
        ? cleanFilePath(block.changes[0].path)
        : `${block.changes.length} files modified`;
    return (
      <CollapsibleCard
        variant="plain"
        icon={<FileCode2 className="w-3 h-3 text-ink-faint" />}
        title={<span className="font-mono font-normal text-ink-secondary">{label}</span>}
        bodyClassName="space-y-2 max-h-72 overflow-y-auto overflow-x-hidden"
      >
        {block.changes.map((ch, idx) => {
          const pathClean = cleanFilePath(ch.path);
          return (
            <div key={idx} className="space-y-1 min-w-0">
              <button
                type="button"
                onClick={() => onOpenPath?.(pathClean)}
                className="text-micro font-mono text-ink-secondary hover:text-brand-antigravity hover:underline truncate block max-w-full text-left cursor-pointer"
              >
                {pathClean}
              </button>
              {ch.diff && (
                <pre className="text-micro font-mono rounded-xl bg-surface-code shadow-[inset_0_1px_2px_rgba(0,0,0,0.28)] p-3 whitespace-pre-wrap break-words overflow-x-hidden leading-relaxed">
                  {formatDiffLines(ch.diff).map((line, i) => {
                    const cls = line.startsWith('+')
                      ? 'text-emerald-300/90 block'
                      : line.startsWith('-')
                        ? 'text-rose-300/90 block'
                        : 'text-ink-faint block';
                    return (
                      <span key={i} className={cls}>
                        {line}
                      </span>
                    );
                  })}
                </pre>
              )}
            </div>
          );
        })}
      </CollapsibleCard>
    );
  }

  if (block.type === 'tool_call') {
    const toolMedia = block.media ?? [];
    const toolImages: PreviewImageItem[] = toolMedia
      .filter((m) => m.kind === 'image')
      .map((m) => ({
        src: mediaUrlForPath(m.path),
        name: m.name || m.path.split('/').pop() || 'Image',
        path: m.path,
      }));
    const hideBinaryPlaceholder =
      toolMedia.length > 0 &&
      Boolean(block.output) &&
      /^Showing binary file of type (image|video)\//i.test(block.output!.trim());

    return (
      <CollapsibleCard
        variant="plain"
        icon={<Wrench className="w-3 h-3 text-ink-faint" />}
        title={
          <span className="font-mono font-normal text-ink-secondary">
            {block.server ? `${block.server}.` : ''}
            {block.name}
          </span>
        }
        bodyClassName={`space-y-2 ${toolMedia.length > 0 ? 'max-h-[420px]' : 'max-h-64'} overflow-y-auto overflow-x-hidden`}
      >
        {(block.args || (block.output && !hideBinaryPlaceholder) || toolMedia.length > 0) && (
          <div className="rounded-xl bg-surface-code shadow-[inset_0_1px_2px_rgba(0,0,0,0.28)] px-3.5 py-2.5 space-y-2">
            {block.args && (
              <pre className="text-micro font-mono text-ink-muted whitespace-pre-wrap break-all">
                {block.args}
              </pre>
            )}
            {toolMedia.length > 0 && (
              <div className="border-t border-line-hairline pt-2.5 flex flex-wrap items-start gap-2.5">
                {toolMedia.map((m, idx) => {
                  const src = mediaUrlForPath(m.path);
                  const label = m.name || m.path.split('/').pop() || (m.kind === 'video' ? 'Video' : 'Image');
                  if (m.kind === 'video') {
                    return (
                      <div
                        key={`${m.path}-${idx}`}
                        className="max-w-sm rounded-lg overflow-hidden border border-line-subtle bg-black/50"
                      >
                        <video
                          src={src}
                          controls
                          preload="metadata"
                          playsInline
                          className="max-h-52 block bg-black"
                        />
                        <div className="px-2 py-1 text-micro font-mono text-ink-muted truncate">
                          {label}
                        </div>
                      </div>
                    );
                  }
                  const imgIdx = toolImages.findIndex((img) => img.path === m.path);
                  return (
                    <button
                      key={`${m.path}-${idx}`}
                      type="button"
                      onClick={() =>
                        onPreviewImage?.(toolImages, Math.max(0, imgIdx))
                      }
                      title={`Preview ${label}`}
                      className="group/thumb flex flex-col rounded-lg overflow-hidden border border-line-subtle hover:border-line-strong bg-black/40 transition-all cursor-pointer text-left max-w-[320px]"
                    >
                      <img
                        src={src}
                        alt={label}
                        loading="lazy"
                        decoding="async"
                        className="max-h-44 w-auto max-w-[320px] object-contain block group-hover/thumb:brightness-110 transition-all"
                      />
                      <span className="px-2 py-1 text-micro font-mono text-ink-muted group-hover/thumb:text-ink-primary truncate border-t border-line-hairline/70">
                        {label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {block.output && !hideBinaryPlaceholder && (
              <pre className="text-micro font-mono text-ink-secondary border-t border-line-hairline pt-2 whitespace-pre-wrap break-all">
                {block.output}
              </pre>
            )}
          </div>
        )}
      </CollapsibleCard>
    );
  }

  if (block.type === 'web_search') {
    return (
      <div className="inline-flex items-center gap-1.5 text-caption text-ink-muted px-1 py-0.5">
        <Globe className="w-3 h-3 text-ink-faint shrink-0" />
        <span className="truncate max-w-md">{block.query}</span>
      </div>
    );
  }

  return (
    <div className="text-caption text-ink-faint px-1 py-0.5">
      {block.title}
      {block.detail ? ` — ${block.detail}` : ''}
    </div>
  );
});

interface UserMessageClassification {
  kind: MessageSourceKind | 'long_human';
  label: string;
  preview: string;
  sizeLabel: string;
  senderName?: string;
}

function formatSizeBadge(charCount: number, lineCount: number): string {
  if (charCount >= 1000) return `${(charCount / 1000).toFixed(1)}k chars`;
  if (lineCount > 1) return `${lineCount} lines`;
  return `${charCount} chars`;
}

function extractReadablePreview(text: string): string {
  const summaryTag = text.match(/<summary>([\s\S]*?)<\/summary>/i);
  if (summaryTag?.[1]) {
    return summaryTag[1].replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  const stripped = text
    .replace(/^Another Claude session sent a message:\s*/i, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 120);
}

function classifyUserMessage(msg: UnifiedMessage): UserMessageClassification {
  const fullText = msg.blocks
    .filter((b): b is Extract<UnifiedBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();

  const charCount = fullText.length;
  const lineCount = fullText ? fullText.split('\n').length : 0;
  const sizeLabel = formatSizeBadge(charCount, lineCount);
  const preview = extractReadablePreview(fullText);
  const metaKind = msg.harnessMeta?.sourceKind;
  let senderName = msg.harnessMeta?.senderName;

  if (!senderName) {
    const m =
      fullText.match(/<cross-session-message[^>]*\bname="([^"]+)"/i) ||
      fullText.match(/<teammate-message[^>]*\bteammate_id="([^"]+)"/i) ||
      fullText.match(/\bsender=([^\s\]]+)/i);
    if (m?.[1]) senderName = m[1];
  }

  if (
    metaKind === 'compaction' ||
    /^This session is being continued from a previous conversation/i.test(fullText) ||
    /^<CONTEXT_SUMMARY>/i.test(fullText) ||
    /^Continuing .* conversation "/i.test(fullText)
  ) {
    return { kind: 'compaction', label: 'Compacted conversation summary', preview, sizeLabel };
  }

  if (
    metaKind === 'agent' ||
    /<cross-session-message\b/i.test(fullText) ||
    /<teammate-message\b/i.test(fullText) ||
    /<subagent[_-]notification\b/i.test(fullText) ||
    /^Another (?:Claude|Codex|agent|session)\b.*sent a message:/i.test(fullText) ||
    (/^\[Message\]/i.test(fullText) && /\bsender=/i.test(fullText)) ||
    (/<SYSTEM_MESSAGE>/i.test(fullText) && /\bsender=/i.test(fullText)) ||
    (charCount > 450 &&
      /^(?:You are (?:"[^"]+"|the |an? )|Human Interface\s*\()/i.test(fullText))
  ) {
    return {
      kind: 'agent',
      label: senderName ? `From agent · ${senderName}` : 'Message from another agent',
      preview,
      sizeLabel,
      senderName,
    };
  }

  if (
    metaKind === 'task' ||
    /^<task-notification\b/i.test(fullText) ||
    (/<SYSTEM_MESSAGE>/i.test(fullText) && /Task id/i.test(fullText))
  ) {
    return { kind: 'task', label: 'Task notification', preview, sizeLabel };
  }

  if (
    metaKind === 'system_meta' ||
    /^# AGENTS\.md instructions/i.test(fullText) ||
    /^<(?:INSTRUCTIONS|environment_context|local-command-caveat|turn_aborted|system-reminder)\b/i.test(
      fullText
    ) ||
    /^\[Image:\s*(?:source:|original )/i.test(fullText)
  ) {
    const label = /^# AGENTS\.md instructions/i.test(fullText)
      ? 'AGENTS.md instructions'
      : /^<environment_context/i.test(fullText)
        ? 'Environment context'
        : 'Context note';
    return { kind: 'system_meta', label, preview, sizeLabel };
  }

  if (charCount > 480 || lineCount > 8) {
    return { kind: 'long_human', label: 'Long message', preview, sizeLabel };
  }

  return { kind: 'human', label: '', preview, sizeLabel };
}

interface UserMessageViewProps {
  msg: UnifiedMessage;
  onOpenPath?: (filePath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onOpenSessionLink?: (href: string) => void;
  onPreviewImage?: (images: PreviewImageItem[], index: number) => void;
  onRetryFailed?: (msg: UnifiedMessage) => void;
  onDismissFailed?: (msgId: string) => void;
}

export const UserMessageView: React.FC<UserMessageViewProps> = React.memo(
  ({ msg, onOpenPath, onOpenSessionLink, onPreviewImage, onRetryFailed, onDismissFailed }) => {
    const [expanded, setExpanded] = useState(false);
    const [showErrorDetail, setShowErrorDetail] = useState(true);
    const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});
    const [activeVideo, setActiveVideo] = useState<{ src: string; name: string } | null>(null);
    const info = useMemo(() => classifyUserMessage(msg), [msg]);

    useEffect(() => {
      if (!activeVideo) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setActiveVideo(null);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [activeVideo]);

    const imageBlocks = useMemo(
      () =>
        msg.blocks.filter(
          (b): b is Extract<UnifiedBlock, { type: 'image' }> => b.type === 'image'
        ),
      [msg.blocks]
    );
    const videoBlocks = useMemo(
      () =>
        msg.blocks.filter(
          (b): b is Extract<UnifiedBlock, { type: 'video' }> => b.type === 'video'
        ),
      [msg.blocks]
    );
    const nonImageBlocks = useMemo(
      () => msg.blocks.filter((b) => b.type !== 'image' && b.type !== 'video'),
      [msg.blocks]
    );
    const previewItems = useMemo<PreviewImageItem[]>(
      () =>
        imageBlocks.map((b) => ({
          src: b.dataUrl || mediaUrlForPath(b.path),
          name: b.name,
          path: b.path,
        })),
      [imageBlocks]
    );

    const renderThumbnailStrip = () =>
      previewItems.length > 0 || videoBlocks.length > 0 ? (
        <div className="flex flex-wrap justify-end items-center gap-2 max-w-[82%]">
          {videoBlocks.map((vb, idx) => {
            const name = vb.name || vb.path.split('/').pop() || 'Recording.mp4';
            const extMatch = name.match(/\.([a-z0-9]+)$/i);
            const extTag = (extMatch ? extMatch[1] : 'MP4').toUpperCase().slice(0, 4);
            const src = mediaUrlForPath(vb.path);
            return (
              <button
                key={`${vb.path}-${idx}`}
                type="button"
                onClick={() => setActiveVideo({ src, name })}
                title={`Play ${name}`}
                className="group inline-flex items-center gap-2.5 h-12 max-w-[260px] px-3 rounded-xl border border-line-subtle bg-surface-subtle hover:bg-surface-overlay hover:border-line-strong transition-colors shrink-0 cursor-pointer focus:outline-none focus-visible:shadow-none"
              >
                <span className="inline-flex items-center justify-center px-1.5 h-6 min-w-[34px] rounded-md bg-slate-500/25 border border-slate-400/25 text-[10px] font-bold tracking-wide text-slate-200 shrink-0">
                  {extTag}
                </span>
                <span className="text-caption font-medium text-ink-primary truncate leading-[1.35] pt-[1px]">
                  {name}
                </span>
                <Play className="w-3.5 h-3.5 text-ink-muted group-hover:text-ink-primary shrink-0 transition-colors" />
              </button>
            );
          })}
          {previewItems.map((img, idx) => {
            const thumbKey = `${img.src}-${idx}`;
            if (brokenThumbs[thumbKey]) {
              return (
                <div
                  key={thumbKey}
                  title={img.name ? `${img.name} — image unavailable` : 'Image unavailable'}
                  className="w-[72px] h-[72px] rounded-xl border border-dashed border-line-subtle bg-surface-subtle flex flex-col items-center justify-center gap-1 px-1.5 text-ink-muted shrink-0"
                >
                  <ImageOff className="w-4 h-4 shrink-0" />
                  <span className="text-[10px] leading-tight text-ink-faint truncate max-w-full">
                    {img.name || 'Unavailable'}
                  </span>
                </div>
              );
            }
            return (
              <button
                key={thumbKey}
                type="button"
                onClick={() => onPreviewImage?.(previewItems, idx)}
                title={img.name ? `Preview ${img.name}` : 'Preview image'}
                className="group relative w-[72px] h-[72px] rounded-xl overflow-hidden border border-line-subtle bg-black/40 hover:border-line-strong hover:brightness-110 transition-all shrink-0 cursor-pointer"
              >
                <img
                  src={img.src}
                  alt={img.name || `Attachment ${idx + 1}`}
                  loading="lazy"
                  decoding="async"
                  onError={() =>
                    setBrokenThumbs((prev) => (prev[thumbKey] ? prev : { ...prev, [thumbKey]: true }))
                  }
                  className="w-full h-full object-cover"
                />
              </button>
            );
          })}
          {activeVideo &&
            createPortal(
              <div
                role="dialog"
                aria-modal="true"
                aria-label={activeVideo.name}
                onClick={() => setActiveVideo(null)}
                className="sh-no-drag fixed inset-0 z-[100] bg-black/88 backdrop-blur-md flex flex-col items-center justify-center p-6 select-none"
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="w-full max-w-4xl rounded-2xl border border-line-subtle bg-surface-canvas overflow-hidden shadow-2xl"
                >
                  <div className="h-12 px-4 border-b border-line-hairline flex items-center justify-between gap-3">
                    <span className="text-label font-medium text-ink-primary truncate">
                      {activeVideo.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveVideo(null)}
                      aria-label="Close video preview"
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-ink-muted hover:text-ink-primary hover:bg-white/[0.08] cursor-pointer focus:outline-none focus-visible:shadow-none"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <video
                    src={activeVideo.src}
                    controls
                    autoPlay
                    playsInline
                    className="w-full max-h-[78vh] bg-black block"
                  />
                </div>
              </div>,
              document.body
            )}
        </div>
      ) : null;

    if (
      info.kind === 'agent' ||
      info.kind === 'compaction' ||
      info.kind === 'task' ||
      info.kind === 'system_meta'
    ) {
      const Icon =
        info.kind === 'agent'
          ? Bot
          : info.kind === 'compaction'
            ? History
            : info.kind === 'task'
              ? Bell
              : FileText;

      const iconClass =
        info.kind === 'agent'
          ? 'text-indigo-300/80'
          : info.kind === 'compaction'
            ? 'text-status-warning/80'
            : 'text-ink-faint';

      const fullRawText = msg.blocks
        .filter((b): b is Extract<UnifiedBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();

      const parsedTask = info.kind === 'task' ? parseTaskNotification(fullRawText) : null;
      const nonTextBlocks = msg.blocks.filter((b) => b.type !== 'text');

      const taskStatusTone =
        parsedTask?.status === 'completed' || parsedTask?.status === 'done'
          ? 'success'
          : parsedTask?.status === 'failed' || parsedTask?.status === 'error'
            ? 'danger'
            : parsedTask?.status === 'stopped' || parsedTask?.status === 'killed'
              ? 'warning'
              : 'neutral';

      const handleSystemMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const anchor = (e.target as HTMLElement | null)?.closest('a');
        if (!anchor) return;
        const href = anchor.getAttribute('href') || '';
        if (!href) return;
        e.preventDefault();
        e.stopPropagation();
        if (parseSessionLinkHref(href)) {
          onOpenSessionLink?.(href);
          return;
        }
        const parsedFile = parseFileLinkHref(href);
        if (parsedFile) {
          onOpenPath?.(parsedFile.filePath, {
            startLine: parsedFile.startLine,
            endLine: parsedFile.endLine,
          });
          return;
        }
        if (href.startsWith('http://') || href.startsWith('https://')) {
          void window.superHarness.openExternalUrl(href);
        }
      };

      return (
        <CollapsibleCard
          icon={<Icon className={`w-3.5 h-3.5 ${iconClass}`} />}
          title={info.label}
          preview={
            parsedTask
              ? (parsedTask.summary || parsedTask.result || info.preview)
                  .replace(/^[-*•]\s+/, '')
                  .replace(/\s+/g, ' ')
                  .slice(0, 96)
              : info.preview
          }
          meta={info.sizeLabel}
          bodyClassName="text-caption text-ink-secondary space-y-2.5 max-h-[520px] overflow-y-auto px-4 py-3"
        >
          {parsedTask ? (
            <div className="space-y-2.5" onClick={handleSystemMarkdownClick}>
              {(parsedTask.status || parsedTask.taskIds.length > 0 || parsedTask.outputFile) && (
                <div className="flex flex-wrap items-center gap-1.5 pb-1.5 border-b border-line-hairline/70">
                  {parsedTask.status && (
                    <Badge tone={taskStatusTone}>{parsedTask.status}</Badge>
                  )}
                  {parsedTask.taskIds.map((tid) => (
                    <Badge key={tid} tone="neutral" size="xs" mono>
                      {tid}
                    </Badge>
                  ))}
                  {parsedTask.outputFile && (
                    <button
                      type="button"
                      onClick={() => onOpenPath?.(parsedTask.outputFile!)}
                      className="ml-auto inline-flex items-center gap-1 text-micro font-mono text-ink-muted hover:text-ink-primary transition-colors cursor-pointer truncate max-w-[260px]"
                      title={parsedTask.outputFile}
                    >
                      <FileText className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {parsedTask.outputFile.split('/').pop() || parsedTask.outputFile}
                      </span>
                    </button>
                  )}
                </div>
              )}

              {parsedTask.summary && (
                <div
                  className="sh-markdown sh-markdown-compact"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(parsedTask.summary) }}
                />
              )}

              {parsedTask.result && (
                <div
                  className="sh-markdown sh-markdown-compact"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(parsedTask.result) }}
                />
              )}

              {parsedTask.extraText && (
                <div
                  className="sh-markdown sh-markdown-compact text-ink-muted"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(parsedTask.extraText) }}
                />
              )}

              {nonTextBlocks.map((b, i) => (
                <CoalescedBlockView
                  key={i}
                  block={b}
                  onOpenPath={onOpenPath}
                  onOpenSessionLink={onOpenSessionLink}
                  onPreviewImage={onPreviewImage}
                />
              ))}
            </div>
          ) : (
            <div className="space-y-2" onClick={handleSystemMarkdownClick}>
              {msg.blocks.map((b, i) =>
                b.type === 'text' ? (
                  <div
                    key={i}
                    className="sh-markdown sh-markdown-compact"
                    dangerouslySetInnerHTML={{
                      __html: renderMarkdownHtml(unwrapSystemEnvelope(b.text)),
                    }}
                  />
                ) : (
                  <CoalescedBlockView
                    key={i}
                    block={b}
                    onOpenPath={onOpenPath}
                    onPreviewImage={onPreviewImage}
                  />
                )
              )}
            </div>
          )}
        </CollapsibleCard>
      );
    }

    const renderFailedBadge = () =>
      msg.error ? (
        <button
          type="button"
          onClick={() => setShowErrorDetail((v) => !v)}
          title={msg.error}
          aria-label={`Message failed to send: ${msg.error}`}
          className="shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-rose-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer"
        >
          <AlertCircle className="w-4 h-4" />
        </button>
      ) : null;

    const renderFailedFooter = () =>
      msg.error ? (
        <div className="flex flex-col items-end gap-1 max-w-[82%]">
          <div className="flex items-center gap-2 text-micro text-rose-300/90">
            <button
              type="button"
              onClick={() => setShowErrorDetail((v) => !v)}
              className="hover:text-rose-200 transition-colors cursor-pointer"
            >
              Not delivered
            </button>
            {onRetryFailed && (
              <>
                <span className="text-ink-faint">·</span>
                <button
                  type="button"
                  onClick={() => onRetryFailed(msg)}
                  className="inline-flex items-center gap-1 text-ink-secondary hover:text-ink-primary transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Retry</span>
                </button>
              </>
            )}
            {onDismissFailed && (
              <>
                <span className="text-ink-faint">·</span>
                <button
                  type="button"
                  onClick={() => onDismissFailed(msg.id)}
                  className="text-ink-faint hover:text-ink-secondary transition-colors cursor-pointer"
                >
                  Dismiss
                </button>
              </>
            )}
          </div>
          {showErrorDetail && (
            <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-1.5 text-micro font-mono text-rose-300/90 break-words max-w-full">
              {msg.error}
            </div>
          )}
        </div>
      ) : null;

    if (info.kind === 'long_human') {
      return (
        <div className="flex flex-col items-end gap-1.5">
          {renderThumbnailStrip()}
          {nonImageBlocks.length > 0 && (
            <div className="flex items-center justify-end gap-2 w-full">
              {renderFailedBadge()}
              <div
                onClick={!expanded ? () => setExpanded(true) : undefined}
                role={!expanded ? 'button' : undefined}
                tabIndex={!expanded ? 0 : undefined}
                aria-label={!expanded ? 'Expand full message' : undefined}
                onKeyDown={
                  !expanded
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setExpanded(true);
                        }
                      }
                    : undefined
                }
                className={`group/bubble max-w-[82%] rounded-2xl bg-surface-bubble px-4 py-3 text-body text-ink-primary sh-shadow-bubble ${
                  !expanded
                    ? 'cursor-pointer hover:bg-surface-hover sh-shadow-bubble-interactive'
                    : 'transition-colors'
                } ${msg.error ? 'ring-1 ring-rose-500/35' : ''}`}
              >
                {expanded ? (
                  <>
                    <div className="space-y-2">
                      {nonImageBlocks.map((b, i) => (
                        <CoalescedBlockView
                          key={i}
                          block={b}
                          onOpenPath={onOpenPath}
                          onOpenSessionLink={onOpenSessionLink}
                          onPreviewImage={onPreviewImage}
                        />
                      ))}
                    </div>
                    <div className="mt-1.5 flex justify-end">
                      <button
                        type="button"
                        onClick={() => setExpanded(false)}
                        className="text-micro text-ink-muted hover:text-ink-primary transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none"
                      >
                        Show less
                      </button>
                    </div>
                  </>
                ) : (
                  <div>
                    <div className="max-h-[5.1em] overflow-hidden sh-bubble-fade-mask">
                      <div className="space-y-2 pointer-events-none">
                        {nonImageBlocks.map((b, i) => (
                          <CoalescedBlockView
                            key={i}
                            block={b}
                            onOpenPath={onOpenPath}
                            onOpenSessionLink={onOpenSessionLink}
                            onPreviewImage={onPreviewImage}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="mt-1 flex justify-center">
                      <span className="inline-flex items-center text-caption leading-none tracking-[0.15em] text-ink-muted group-hover/bubble:text-ink-secondary transition-colors">
                        ···
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
          {renderFailedFooter()}
        </div>
      );
    }

    return (
      <div className="flex flex-col items-end gap-1.5">
        {renderThumbnailStrip()}
        {nonImageBlocks.length > 0 && (
          <div className="flex items-center justify-end gap-2 w-full">
            {renderFailedBadge()}
            <div
              className={`max-w-[82%] rounded-2xl bg-surface-bubble px-4 py-3 text-body text-ink-primary sh-shadow-bubble space-y-2 ${
                msg.error ? 'ring-1 ring-rose-500/35' : ''
              }`}
            >
              {nonImageBlocks.map((b, i) => (
                <CoalescedBlockView
                  key={i}
                  block={b}
                  onOpenPath={onOpenPath}
                  onOpenSessionLink={onOpenSessionLink}
                  onPreviewImage={onPreviewImage}
                />
              ))}
            </div>
          </div>
        )}
        {nonImageBlocks.length === 0 && msg.error && renderFailedBadge()}
        {renderFailedFooter()}
      </div>
    );
  }
);

/**
 * Extracts the complete user-facing prose output from an assistant turn for
 * one-click clipboard copy (excluding internal thinking/tool traces).
 */
export function extractAssistantTurnOutputText(blocks: UnifiedBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'text') continue;
    if (b.text.includes('::browser-complete{')) {
      for (const expanded of parseCodexDirectiveBlocks(b.text)) {
        if (expanded.type === 'text') {
          const trimmed = expanded.text.trim();
          if (trimmed) parts.push(trimmed);
        }
      }
    } else {
      const trimmed = b.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.join('\n\n');
}

interface AssistantMessageViewProps {
  msg: UnifiedMessage;
  suppressedQuestionBlockIndex?: number;
  onOpenPath?: (filePath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onOpenSessionLink?: (href: string) => void;
  onOpenSidecarLink?: (href: string) => void;
  onQuickReply?: (text: string) => void;
  onPreviewImage?: (images: PreviewImageItem[], index: number) => void;
}

export const AssistantMessageView: React.FC<AssistantMessageViewProps> = React.memo(
  ({ msg, suppressedQuestionBlockIndex, onOpenPath, onOpenSessionLink, onOpenSidecarLink, onQuickReply, onPreviewImage }) => {
    const [copiedTurn, setCopiedTurn] = useState(false);
    const copiedTimerRef = useRef<number | null>(null);

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
      };
    }, []);

    const blocksToRender = useMemo(
      () =>
        suppressedQuestionBlockIndex === undefined
          ? msg.blocks
          : msg.blocks.filter((_, idx) => idx !== suppressedQuestionBlockIndex),
      [msg.blocks, suppressedQuestionBlockIndex]
    );
    const segments = useMemo(() => segmentBlocks(blocksToRender), [blocksToRender]);
    const copyableText = useMemo(
      () => (msg.role === 'assistant' ? extractAssistantTurnOutputText(blocksToRender) : ''),
      [msg.role, blocksToRender]
    );

    const handleCopyTurn = useCallback(async () => {
      if (!copyableText) return;
      let ok = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(copyableText);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        try {
          const ta = document.createElement('textarea');
          ta.value = copyableText;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          ok = false;
        }
      }
      if (ok) {
        setCopiedTurn(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => setCopiedTurn(false), 1600);
      }
    }, [copyableText]);

    if (segments.length === 0 && !msg.streaming && !msg.error) {
      return null;
    }
    return (
      <div className="space-y-2.5">
        {segments.map((seg, idx) =>
          seg.kind === 'trace' ? (
            <CollapsedTraceGroup
              key={idx}
              blocks={seg.blocks}
              onOpenPath={onOpenPath}
              onOpenSessionLink={onOpenSessionLink}
              onPreviewImage={onPreviewImage}
            />
          ) : seg.kind === 'images' ? (
            <div key={idx} className="flex flex-wrap items-center gap-2 my-1">
              {(() => {
                const items: PreviewImageItem[] = seg.blocks.map((img) => ({
                  src: img.dataUrl || mediaUrlForPath(img.path),
                  name: img.name || img.path.split('/').pop() || 'Image',
                  path: img.path,
                }));
                return seg.blocks.map((img, i) => {
                  const src = items[i].src;
                  return (
                    <button
                      key={`${img.path || i}-${i}`}
                      type="button"
                      onClick={() => onPreviewImage?.(items, i)}
                      title={items[i].name ? `Preview ${items[i].name}` : 'Preview image'}
                      className="inline-block rounded-xl overflow-hidden border border-line-subtle hover:border-line-strong hover:brightness-110 transition-all cursor-pointer bg-black/40"
                    >
                      <img
                        src={src}
                        alt={items[i].name || 'Image'}
                        loading="lazy"
                        decoding="async"
                        className="h-20 w-auto max-w-[160px] object-cover block"
                      />
                    </button>
                  );
                });
              })()}
            </div>
          ) : (
            <CoalescedBlockView
              key={idx}
              block={seg.block}
              onOpenPath={onOpenPath}
              onOpenSessionLink={onOpenSessionLink}
              onOpenSidecarLink={onOpenSidecarLink}
              onQuickReply={onQuickReply}
              onPreviewImage={onPreviewImage}
            />
          )
        )}
        {msg.streaming && <WorkingIndicator tone="master" startedAt={msg.timestamp} />}
        {msg.error && (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-3.5 py-2.5 text-caption text-rose-300 font-mono">
            {msg.error}
          </div>
        )}
        {!msg.streaming && copyableText && (
          <div className="flex items-center justify-end !-mt-1">
            <button
              type="button"
              onClick={() => void handleCopyTurn()}
              title={copiedTurn ? 'Copied turn output' : 'Copy turn output'}
              aria-label={copiedTurn ? 'Copied turn output' : 'Copy turn output'}
              className={`inline-flex items-center gap-1.5 h-6 px-1.5 -mr-1.5 rounded-md text-micro transition-colors cursor-pointer select-none focus:outline-none focus-visible:shadow-none ${
                copiedTurn
                  ? 'text-status-success'
                  : 'text-ink-faint hover:text-ink-primary hover:bg-white/[0.06]'
              }`}
            >
              {copiedTurn ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Copied</span>
                </>
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        )}
      </div>
    );
  }
);

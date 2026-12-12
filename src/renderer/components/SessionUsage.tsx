import React, { useId, useRef, useState } from 'react';
import type { HarnessGroup, HarnessKind, SessionStats } from '../../shared/types';
import { IconGauge, PopoverSurface } from '../ui';
import { HARNESS_TITLES } from '../utils/harnessMeta';
import { HarnessLogo } from './HarnessLogo';

const cardWidth = 296;
const gutter = 8;
const count = new Intl.NumberFormat();
const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, style: 'percent' });

interface Props {
  harness: HarnessKind;
  group: HarnessGroup | 'master';
  stats?: SessionStats;
  capacity?: number;
}

export function sessionUsage(stats: SessionStats, capacity?: number) {
  const used = stats.contextUsedTokens;
  const limit = stats.contextWindowTokens ?? capacity;
  const ratio = used > 0 && limit && limit > 0 ? used / limit : null;
  const fill = ratio === null ? null : ratio < 0.001 ? '<0.1%' : percent.format(ratio);
  const context = used > 0
    ? count.format(used) + (fill && limit ? ' / ' + count.format(limit) : '') + ' tokens'
    : 'Waiting for the next model call';
  const sent = stats.inputTokens + stats.cacheReadTokens + stats.cacheWriteTokens;
  return { sent, fill, context, value: ratio === null ? null : ratio * 100 };
}

/** Session context and token counts, independent of the sidebar's account quotas. */
export function SessionUsage({ harness, group, stats, capacity }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  if (!stats || !stats.turnCount || group === 'master') {
    return <HarnessLogo harness={harness} size={15} />;
  }

  const name = HARNESS_TITLES[group];
  const { sent, fill, context, value } = sessionUsage(stats, capacity);
  const show = () => {
    const box = trigger.current!.getBoundingClientRect();
    setPosition({
      left: Math.max(gutter, Math.min(box.left - gutter, window.innerWidth - cardWidth - gutter)),
      top: box.bottom,
    });
  };
  const close = () => setPosition(null);
  const open = position !== null;
  return (
    <div
      className="sh-no-drag flex shrink-0"
      onMouseEnter={show}
      onMouseLeave={() => { if (!trigger.current?.matches(':focus-visible')) close(); }}
    >
      <button
        type="button"
        ref={trigger}
        className="flex rounded-full cursor-help hover:bg-surface-hover"
        aria-label={name + ' session usage' + (fill ? ', ' + fill + ' context used' : '')}
        aria-describedby={open ? id : undefined}
        onFocus={show}
        onBlur={close}
        onClick={show}
      >
        <IconGauge
          label={name}
          icon={<HarnessLogo harness={harness} size={16} />}
          progress={{ tone: group, value }}
        />
      </button>
      {open && (
        <div
          className="fixed z-50 pt-2 max-w-[calc(100vw-1rem)]"
          style={{ ...position, width: cardWidth }}
        >
          <PopoverSurface
            id={id}
            role="tooltip"
            width="auto"
            onClose={close}
            ignoreRef={trigger}
            style={{ maxHeight: window.innerHeight - position.top - gutter * 2 }}
            className="p-4 space-y-3 tabular-nums overflow-y-auto"
          >
            <div className="flex items-center gap-2 text-label font-semibold text-ink-primary">
              <HarnessLogo harness={harness} size={16} />
              {name}
              <span className="ml-auto text-micro font-normal text-ink-muted">
                {stats.partial ? 'Loaded messages' : 'This chat'}
              </span>
            </div>
            <div className="rounded-xl bg-surface-canvas px-4 py-3 space-y-1">
              <div className="flex items-center justify-between text-ink-secondary">
                Context used
                <span className="font-semibold text-ink-primary">{fill}</span>
              </div>
              <div className="text-micro text-ink-muted">{context}</div>
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-ink-secondary">
              <dt>Tokens sent</dt>
              <dd className="text-right text-ink-primary">{count.format(sent)}</dd>
              <dt>Tokens received</dt>
              <dd className="text-right text-ink-primary">{count.format(stats.outputTokens)}</dd>
              <dt className="text-micro text-ink-muted">Uncached input</dt>
              <dd className="text-micro text-right text-ink-muted">{count.format(stats.inputTokens)}</dd>
              <dt className="text-micro text-ink-muted">Cache read</dt>
              <dd className="text-micro text-right text-ink-muted">{count.format(stats.cacheReadTokens)}</dd>
              <dt className="text-micro text-ink-muted">Cache write</dt>
              <dd className="text-micro text-right text-ink-muted">{count.format(stats.cacheWriteTokens)}</dd>
            </dl>
            {group === 'pi' && (
              <div className="text-micro text-ink-muted">
                Use <code className="text-ink-secondary">/compact</code> to summarize older messages.
              </div>
            )}
          </PopoverSurface>
        </div>
      )}
    </div>
  );
}

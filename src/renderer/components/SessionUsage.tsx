import React, { useId, useRef, useState } from 'react';
import type { HarnessGroup, HarnessKind, SessionStats } from '../../shared/types';
import { IconGauge, PopoverSurface } from '../ui';
import { HARNESS_TITLES } from '../utils/harnessMeta';
import { HarnessLogo } from './HarnessLogo';

export const sessionUsageWidth = 264;
const gutter = 8;
const count = new Intl.NumberFormat();
const short = new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: 3 });
const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, style: 'percent' });

interface Props {
  harness: HarnessKind;
  group: HarnessGroup | 'master';
  stats?: SessionStats;
  capacity?: number;
}

// Model catalogs use both decimal (512,000) and binary (524,288) limits for 512K.
export function formatContextLimit(limit: number): string {
  if (limit < 1000) return count.format(limit);
  const base = limit % 1000 !== 0 && limit % 1024 === 0 ? 1024 : 1000;
  const thousands = limit / base;
  if (limit >= 999_500) {
    const millions = limit % 1_048_576 === 0 ? limit / 1_048_576 : limit / 1_000_000;
    return Math.round(millions * 10) / 10 + 'M';
  }
  return Math.round(thousands) + 'K';
}

export function sessionUsage(stats: SessionStats, capacity?: number) {
  const used = stats.contextUsedTokens;
  const limit = stats.contextWindowTokens ?? capacity;
  const ratio = used > 0 && limit && limit > 0 ? used / limit : null;
  const fill = ratio === null ? null : ratio < 0.001 ? '<0.1%' : percent.format(ratio);
  const context = used > 0 ? count.format(used) : '—';
  const capacityLabel = fill && limit ? formatContextLimit(limit) : null;
  return { fill, context, capacityLabel, value: ratio === null ? null : ratio * 100 };
}

function TokenMetric({ label, value, className }: { label: string; value: number; className?: string }) {
  const exact = count.format(value);
  return (
    <div className={'flex flex-col-reverse gap-0.5 ' + (className ?? '')}>
      <dt className="text-micro text-ink-muted whitespace-nowrap">{label}</dt>
      <dd className="text-label font-medium text-ink-secondary" title={value >= 10_000 ? exact : undefined} aria-label={exact}>
        {value >= 10_000 ? short.format(value) : exact}
      </dd>
    </div>
  );
}

export function SessionUsageDetails({ stats, capacity }: { stats: SessionStats; capacity?: number }) {
  const { fill, context, capacityLabel } = sessionUsage(stats, capacity);
  const limit = stats.contextWindowTokens ?? capacity;
  const long = context.length + (capacityLabel?.length ?? 0) + (fill?.length ?? 0) > 15;
  return (
    <div className="tabular-nums [container-type:inline-size]">
      <dl
        className="flex items-baseline justify-between gap-3 leading-tight text-ink-primary font-semibold tracking-tight"
        style={{ fontSize: long ? 'min(1.375rem, 7.5cqw)' : 'min(1.375rem, 9cqw)' }}
      >
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-micro font-normal tracking-normal text-ink-muted">Context</dt>
          <dd>{fill ?? '—'}</dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5 text-right">
          <dt className="text-micro font-normal tracking-normal text-ink-muted">Tokens</dt>
          <dd>
            {context}
            {capacityLabel && limit && (
              <span className="font-medium text-ink-secondary" title={count.format(limit)}>
                <span className="text-ink-muted"> / </span>{capacityLabel}
              </span>
            )}
          </dd>
        </div>
      </dl>
      <dl className="grid grid-cols-3 mt-3 border-t border-line-subtle pt-3 text-left">
        <TokenMetric label="Input" value={stats.inputTokens} />
        <TokenMetric label="Cache read" value={stats.cacheReadTokens} className="justify-self-center" />
        <TokenMetric label="Cache write" value={stats.cacheWriteTokens} className="justify-self-end" />
      </dl>
      {stats.partial && <div className="mt-2 text-micro text-ink-muted">Loaded messages only</div>}
    </div>
  );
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
  const { fill, value } = sessionUsage(stats, capacity);
  const show = () => {
    const box = trigger.current!.getBoundingClientRect();
    setPosition({
      left: Math.max(gutter, Math.min(box.left - gutter, window.innerWidth - sessionUsageWidth - gutter)),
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
          style={{ ...position, width: sessionUsageWidth }}
        >
          <PopoverSurface
            id={id}
            role="tooltip"
            width="auto"
            onClose={close}
            ignoreRef={trigger}
            style={{ maxHeight: window.innerHeight - position.top - gutter * 2 }}
            className="p-4 overflow-y-auto"
          >
            <SessionUsageDetails stats={stats} capacity={capacity} />
          </PopoverSurface>
        </div>
      )}
    </div>
  );
}

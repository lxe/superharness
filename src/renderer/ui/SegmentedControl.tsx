import React from 'react';
import { IconGauge, type IconGaugeProps } from './IconGauge';
import { cn } from './cn';
import { WorkingOrb } from './WorkingOrb';
import { useAnimationVisibilityRef } from './animationVisibility';
import { ProgressBar } from './ProgressBar';

export interface SegmentedItem<T extends string> {
  id: T;
  label: string;
  icon?: React.ReactNode;
  working?: boolean;
  /** Gauge variant: a quiet dot on the item (e.g. "Update available"); the text is its accessible name. */
  notice?: string;
  progress?: IconGaugeProps['progress'];
}

export interface SegmentedControlProps<T extends string> {
  items: Array<SegmentedItem<T>>;
  value: T;
  onChange: (value: T) => void;
  onItemMouseEnter?: (id: T, el: HTMLElement) => void;
  onItemMouseLeave?: (id: T) => void;
  onItemContextMenu?: (id: T, e: React.MouseEvent<HTMLButtonElement>) => void;
  /** When true, tabs that provide an `icon` hide their text label and center only the logo. */
  iconOnly?: boolean;
  /** Visual style: `'bar'` (default horizontal progress bar) or `'gauge'` (circular radial gauge around icon). */
  variant?: 'bar' | 'gauge';
  className?: string;
  /**
   * Gauge variant: lets the user drag items to reorder them. `canReorder` picks which items
   * take part (e.g. not "All"); `onReorder` gets the dragged item and the item it was dropped on.
   */
  onReorder?: (dragged: T, target: T) => void;
  canReorder?: (id: T) => boolean;
}

/** Narrowest a gauge tab may get (the 32px ring plus 3px each side), and the dock gap. */
export const GAUGE_CELL_MIN_PX = 38;
export const GAUGE_GAP_PX = 4;

/**
 * Columns for the gauge dock: everything on one row when it fits; otherwise the fewest rows
 * that fit, with items spread evenly across them (7 in a narrow dock: 4 + 3).
 */
export function balancedGaugeColumns(count: number, innerWidth: number, minCell: number, gap: number): number {
  if (count <= 0) return 1;
  const fit = Math.max(1, Math.floor((innerWidth + gap) / (minCell + gap)));
  if (fit >= count) return count;
  const rows = Math.ceil(count / fit);
  return Math.ceil(count / rows);
}

/**
 * Grid placement that centres a short last row under the full ones (7 in 4 columns: 4 on top,
 * 3 centred below). The grid has two tracks per column; every button spans two, and the first
 * button of a short last row starts one track in per missing button, half a cell each.
 */
export function centredGaugePlacement(count: number, columns: number, index: number): string {
  const inLastRow = count % columns;
  const firstOfLastRow = count - inLastRow;
  if (inLastRow === 0 || index !== firstOfLastRow) return 'span 2';
  return `${columns - inLastRow + 1} / span 2`;
}

export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  onItemMouseEnter,
  onItemMouseLeave,
  onItemContextMenu,
  iconOnly = false,
  variant = 'bar',
  className,
  onReorder,
  canReorder,
}: SegmentedControlProps<T>) {
  const gaugeContainerRef = useAnimationVisibilityRef<HTMLDivElement>();
  // Gauge buttons never shrink below GAUGE_CELL_MIN_PX. When they don't all fit on one line
  // the dock becomes a balanced grid (7 harnesses: 4 + 3, never 6 + 1).
  const [gaugeColumns, setGaugeColumns] = React.useState(items.length);
  const gaugeColumnsRef = React.useRef(gaugeColumns);
  gaugeColumnsRef.current = gaugeColumns;
  React.useLayoutEffect(() => {
    if (variant !== 'gauge') return;
    const el = gaugeContainerRef.current;
    if (!el) return;
    const update = () => {
      const cs = getComputedStyle(el);
      // The grid is one gap wider than the padded box (its negative margins), and each cell is a
      // button plus its two half-gap margins, with no gap between cells.
      const inner = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) + GAUGE_GAP_PX;
      setGaugeColumns(balancedGaugeColumns(items.length, inner, GAUGE_CELL_MIN_PX + GAUGE_GAP_PX, 0));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant, items.length]);
  const hasAnyProgress = items.some((i) => i.progress !== undefined);
  const [dragId, setDragId] = React.useState<T | null>(null);
  const [overId, setOverId] = React.useState<T | null>(null);
  const dragIdRef = React.useRef<T | null>(null);
  const overIdRef = React.useRef<T | null>(null);
  const pendingDragRef = React.useRef<{ id: T; startX: number; startY: number; pointerId: number } | null>(null);
  const suppressClickRef = React.useRef(false);
  const onReorderRef = React.useRef(onReorder);
  const canReorderRef = React.useRef(canReorder);
  const onItemMouseLeaveRef = React.useRef(onItemMouseLeave);
  onReorderRef.current = onReorder;
  canReorderRef.current = canReorder;
  onItemMouseLeaveRef.current = onItemMouseLeave;

  const reorderable = (id: T) => Boolean(onReorder) && (canReorder ? canReorder(id) : true);

  // Pointer-event drag-to-reorder (never HTML5 draggable, which deadlocks Electron on Wayland)
  React.useEffect(() => {
    if (variant !== 'gauge') return;
    const isReorderableId = (id: T) =>
      Boolean(onReorderRef.current) && (canReorderRef.current ? canReorderRef.current(id) : true);

    const findTargetAtPoint = (x: number, y: number): T | null => {
      const container = gaugeContainerRef.current;
      if (!container) return null;
      const buttons = container.querySelectorAll<HTMLElement>('[data-gauge-id]');
      for (const btn of buttons) {
        const rect = btn.getBoundingClientRect();
        // Above/below slack helps on a single row; between stacked rows it would be ambiguous.
        const slack = gaugeColumnsRef.current < buttons.length ? 2 : 12;
        if (x >= rect.left && x <= rect.right && y >= rect.top - slack && y <= rect.bottom + slack) {
          const id = btn.dataset.gaugeId as T | undefined;
          if (id && isReorderableId(id)) return id;
        }
      }
      return null;
    };

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending || e.pointerId !== pending.pointerId) return;
      if (!dragIdRef.current) {
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist < 5) return;
        dragIdRef.current = pending.id;
        setDragId(pending.id);
        onItemMouseLeaveRef.current?.(pending.id);
      }
      const target = findTargetAtPoint(e.clientX, e.clientY);
      if (target !== overIdRef.current) {
        overIdRef.current = target;
        setOverId(target);
      }
    };

    const finishDrag = (commit: boolean) => {
      const dragged = dragIdRef.current;
      const target = overIdRef.current;
      pendingDragRef.current = null;
      if (dragged) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
        if (commit && target && target !== dragged && isReorderableId(target)) {
          onReorderRef.current?.(dragged, target);
        }
      }
      dragIdRef.current = null;
      overIdRef.current = null;
      setDragId(null);
      setOverId(null);
    };

    const onPointerUp = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending || e.pointerId !== pending.pointerId) return;
      finishDrag(true);
    };

    const onPointerCancel = () => {
      if (!pendingDragRef.current && !dragIdRef.current) return;
      finishDrag(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onPointerCancel);
    };
  }, [variant, gaugeContainerRef]);

  if (variant === 'gauge') {
    return (
      <div
        ref={gaugeContainerRef}
        role="tablist"
        className={cn(
          'p-1.5 rounded-2xl bg-surface-subtle shadow-[0_2px_8px_-3px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.04)]',
          className
        )}
      >
        {/* Two tracks per column with no gap between tracks (a gap per track would double the
            spacing): buttons are spaced by side margins of half the gap, and this grid's
            negative side margins absorb the outer halves so the dock's own padding is unchanged. */}
        <div
          className="grid"
          style={{
            gridTemplateColumns: `repeat(${gaugeColumns * 2}, minmax(${(GAUGE_CELL_MIN_PX + GAUGE_GAP_PX) / 2}px, 1fr))`,
            rowGap: GAUGE_GAP_PX,
            marginInline: -GAUGE_GAP_PX / 2,
          }}
        >
        {items.map((item, index) => {
          const active = item.id === value;
          return (
            <button
              key={item.id}
              data-gauge-id={item.id}
              style={{
                gridColumn: centredGaugePlacement(items.length, gaugeColumns, index),
                marginInline: GAUGE_GAP_PX / 2,
              }}
              role="tab"
              aria-selected={active}
              aria-label={item.notice ? `${item.label}, ${item.notice}` : item.label}
              title={!onItemMouseEnter ? item.label : undefined}
              type="button"
              onClick={() => {
                if (suppressClickRef.current) return;
                onChange(item.id);
              }}
              onMouseEnter={(e) => {
                if (dragIdRef.current) return;
                onItemMouseEnter?.(item.id, e.currentTarget);
              }}
              onMouseLeave={() => onItemMouseLeave?.(item.id)}
              onContextMenu={(e) => onItemContextMenu?.(item.id, e)}
              onPointerDown={(e) => {
                if (e.button !== 0 || !reorderable(item.id)) return;
                pendingDragRef.current = {
                  id: item.id,
                  startX: e.clientX,
                  startY: e.clientY,
                  pointerId: e.pointerId,
                };
              }}
              className={cn(
                'relative h-11 rounded-xl flex items-center justify-center transition-colors cursor-pointer select-none focus:outline-none focus-visible:shadow-none',
                dragId === item.id && 'opacity-40',
                overId === item.id && dragId !== item.id && 'ring-1 ring-white/25',
                active
                  ? 'bg-white/[0.11] text-ink-primary shadow-[0_2px_6px_-2px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.07)]'
                  : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.05]'
              )}
            >
              <IconGauge
                icon={item.icon}
                label={item.label}
                active={active}
                working={item.working}
                notice={item.notice}
                progress={item.progress}
              />
            </button>
          );
        })}
        </div>
      </div>
    );
  }

  return (
    <div
      role="tablist"
      style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
      className={cn(
        'grid gap-1 p-1 rounded-xl bg-surface-subtle border border-line-hairline',
        className
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        const logoOnly = iconOnly && Boolean(item.icon);
        return (
          <button
            key={item.id}
            role="tab"
            aria-selected={active}
            aria-label={logoOnly ? item.label : undefined}
            title={logoOnly && !onItemMouseEnter ? item.label : undefined}
            type="button"
            onClick={() => onChange(item.id)}
            onMouseEnter={(e) => onItemMouseEnter?.(item.id, e.currentTarget)}
            onMouseLeave={() => onItemMouseLeave?.(item.id)}
            onContextMenu={(e) => onItemContextMenu?.(item.id, e)}
            className={cn(
              'relative flex flex-col items-center justify-center gap-1 rounded-lg text-caption font-medium transition-colors cursor-pointer select-none',
              logoOnly ? 'px-1' : 'px-1.5',
              hasAnyProgress ? 'pt-1.5 pb-1' : 'py-1.5',
              active
                ? 'bg-white/[0.12] text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.05]'
            )}
          >
            <div
              className={cn(
                'flex items-center justify-center w-full min-w-0',
                iconOnly ? 'h-[18px]' : 'gap-1'
              )}
            >
              {item.icon && (
                <span className="shrink-0 inline-flex items-center justify-center">
                  {item.icon}
                </span>
              )}
              {!logoOnly && <span className="truncate">{item.label}</span>}
              {!logoOnly && item.working && (
                <WorkingOrb tone="master" size="sm" className="shrink-0" />
              )}
            </div>
            {logoOnly && item.working && (
              <WorkingOrb tone="master" size="sm" className="absolute top-0.5 right-0.5 pointer-events-none scale-75" />
            )}
            {hasAnyProgress && (
              <ProgressBar
                size="xs"
                value={item.progress?.value ?? null}
                tone={item.progress?.tone ?? 'neutral'}
                estimated={item.progress?.estimated}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

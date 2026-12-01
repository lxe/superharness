import React from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { cn } from './cn';
import { useAnimationVisibilityRef } from './animationVisibility';
import type { HarnessGroup } from '../../shared/types';
import type { WorkingOrbTone } from './WorkingOrb';

export type SectionHeaderAccent = HarnessGroup;

export interface SectionHeaderProps {
  level?: 1 | 2;
  /** 'separator' renders a full-bleed collapsible divider band (used between harnesses in All view). */
  variant?: 'tree' | 'separator';
  /** Optional subtle harness brand tint for separator headers. */
  accent?: SectionHeaderAccent;
  collapsed?: boolean;
  onToggle: () => void;
  /** Optional quick-add action button rendered on the right (used on harness separators to start a new chat). */
  onAdd?: () => void;
  addLabel?: string;
  icon?: React.ReactNode;
  label: string;
  count?: number;
  working?: boolean;
  sticky?: boolean;
  dropTarget?: boolean;
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
  onPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
  reorderSectionId?: string;
  className?: string;
}

/**
 * Pure predicate for whether a `sticky top-0` section header is actively covering
 * scrolled rows beneath it. Always false at `scrollTop === 0` (including for the very
 * first header sitting at `y = 0`), and flips true only once content beneath the header
 * has actually scrolled past its bottom edge.
 */
export function isStickyHeaderOverlapping(
  scrollTop: number,
  headerRect: { top: number; bottom: number },
  rootRect: { top: number },
  nextSiblingRect: { top: number; height: number } | null
): boolean {
  if (scrollTop <= 0.5) return false;
  if (!nextSiblingRect || nextSiblingRect.height <= 0) return false;
  // Header must be pinned at the top of the scroll box (and still visible, not pushed off).
  if (headerRect.top > rootRect.top + 1 || headerRect.bottom <= rootRect.top) return false;
  // Content below the header must actually be tucked under the header's bottom edge.
  return nextSiblingRect.top < headerRect.bottom - 0.5;
}

/**
 * A sticky section header that, while stuck over scrolled rows, casts a short fade onto them.
 * Off at the top of the list (`scrollTop === 0`) and whenever no rows have scrolled beneath it.
 */
const StuckHeader: React.FC<{ className: string; children: React.ReactNode }> = ({ className, children }) => {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const [stuck, setStuck] = React.useState(false);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // The header sticks to its scroll box, not the window, so track against that box.
    let root: HTMLElement | null = el.parentElement;
    while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
    if (!root) return;

    const update = () => {
      const nextEl = el.nextElementSibling as HTMLElement | null;
      const next = isStickyHeaderOverlapping(
        root.scrollTop,
        el.getBoundingClientRect(),
        root.getBoundingClientRect(),
        nextEl ? nextEl.getBoundingClientRect() : null
      );
      setStuck((prev) => (prev === next ? prev : next));
    };

    update();
    root.addEventListener('scroll', update, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(root);
      ro.observe(el);
    }
    return () => {
      root.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, []);
  return (
    <div ref={ref} className={className}>
      {children}
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-x-0 top-full h-4 bg-gradient-to-b from-surface-rail to-transparent transition-opacity duration-150',
          stuck ? 'opacity-100' : 'opacity-0'
        )}
      />
    </div>
  );
};

export const SectionHeader: React.FC<SectionHeaderProps> = ({
  level = 1,
  variant = 'tree',
  accent,
  collapsed = false,
  onToggle,
  onAdd,
  addLabel,
  icon,
  label,
  count,
  working = false,
  sticky = true,
  dropTarget = false,
  onContextMenu,
  onPointerDown,
  reorderSectionId,
  className,
}) => {
  const isTopLevel = variant === 'separator';
  const headerVisRef = useAnimationVisibilityRef<HTMLDivElement>(working);

  const pillContent = (
    <div
      ref={headerVisRef}
      data-harness-separator={variant === 'separator' ? 'true' : undefined}
      data-reorder-section-id={reorderSectionId}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      className={cn(
        'group w-full flex items-center gap-1 transition-colors select-none',
        isTopLevel
          ? cn(
              'h-[34px] pl-4 pr-[5px] rounded-none bg-surface-canvas hover:bg-surface-subtle shadow-[inset_0_1px_0_rgba(255,255,255,0.025),0_1px_2px_rgba(0,0,0,0.20)] text-[14px] font-normal tracking-[-0.005em] text-ink-primary',
              !sticky && '-mx-2.5 w-[calc(100%+1.25rem)]'
            )
          : 'h-7 pl-2.5 pr-1 rounded-lg bg-surface-rail hover:bg-surface-subtle text-[12.5px] font-medium tracking-[0.01em] text-ink-faint hover:text-ink-secondary',
        !isTopLevel && sticky && level === 2 && 'sticky top-[34px] z-10',
        dropTarget && 'bg-indigo-500/20 text-ink-primary ring-1 ring-inset ring-indigo-400/50',
        className
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className={cn(
          'flex-1 min-w-0 h-full flex items-center cursor-pointer focus:outline-none focus-visible:shadow-none',
          isTopLevel ? 'gap-2' : 'gap-1.5'
        )}
      >
        {icon && <span className="shrink-0 inline-flex items-center justify-center">{icon}</span>}
        <span
          className={cn(
            'leading-none truncate',
            isTopLevel && 'translate-y-[0.5px]',
            working && 'sh-nav-title-shimmer'
          )}
        >
          {label}
        </span>
        {collapsed ? (
          <ChevronRight className="w-3.5 h-3.5 text-ink-faint group-hover:text-ink-muted shrink-0 transition-colors" />
        ) : (
          <ChevronDown className="w-3.5 h-3.5 text-ink-faint group-hover:text-ink-muted shrink-0 transition-colors" />
        )}
        {count !== undefined && (
          <span className="ml-auto flex items-center gap-1.5 text-[11px] leading-none tabular-nums font-normal text-ink-faint shrink-0">
            <span>{count}</span>
          </span>
        )}
      </button>
      {onAdd && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onAdd();
          }}
          title={addLabel || `New conversation in ${label}`}
          aria-label={addLabel || `New conversation in ${label}`}
          className={cn(
            'rounded-md flex items-center justify-center text-ink-faint hover:text-ink-primary hover:bg-white/[0.08] opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto transition-opacity shrink-0 cursor-pointer focus:outline-none focus-visible:shadow-none',
            isTopLevel ? 'w-6 h-6' : 'w-5 h-5'
          )}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );

  if (isTopLevel && sticky) {
    return (
      <StuckHeader className="sticky top-0 z-20 -mx-2.5 bg-surface-rail">{pillContent}</StuckHeader>
    );
  }

  if (!isTopLevel && sticky && level === 1) {
    return <StuckHeader className="sticky top-0 z-10 pt-2 bg-surface-rail">{pillContent}</StuckHeader>;
  }

  return pillContent;
};

export interface NavRowProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  /** Yellow notification dot rendered at the bottom-right of the leading icon (or left of title when iconless). */
  unread?: boolean;
  title: string;
  /** Optional hover tooltip text (e.g. one-line thread summary). */
  tooltip?: string;
  /** Optional compact badge rendered inline right next to the title text. */
  titleBadge?: React.ReactNode;
  /** Optional interactive badge rendered after the title text (stays visible on hover). */
  trailingBadge?: React.ReactNode;
  /** Subtle age-based opacity for inactive rows (restored to 1.0 on active/selected/hover). */
  titleOpacity?: number;
  /** Slightly more compact typography for nested child thread rows. */
  compact?: boolean;
  meta?: React.ReactNode;
  /** Optional second line under the title (one line, truncated); the row grows to fit it. */
  subtitle?: React.ReactNode;
  hoverActions?: React.ReactNode;
  active?: boolean;
  secondaryActive?: boolean;
  selected?: boolean;
  working?: boolean;
  workingTone?: WorkingOrbTone;
}

export const NavRow: React.FC<NavRowProps> = ({
  icon,
  unread = false,
  title,
  tooltip,
  titleBadge,
  trailingBadge,
  titleOpacity,
  compact = false,
  meta,
  subtitle,
  hoverActions,
  active = false,
  secondaryActive = false,
  selected = false,
  working = false,
  workingTone: _workingTone = 'master',
  className,
  ...rest
}) => {
  const rowVisRef = useAnimationVisibilityRef<HTMLDivElement>(unread || working);
  const effectiveOpacity =
    active || secondaryActive || selected || working || titleOpacity === undefined
      ? undefined
      : titleOpacity;

  const iconEl = icon && (
    <span className="relative shrink-0 inline-flex items-center">
      {icon}
      {unread && (
        <span
          aria-label="Unread"
          title="New activity since you last opened this thread"
          className="sh-unread-throb absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-400 ring-[1.5px] ring-surface-rail shadow-[0_0_7px_rgba(251,191,36,0.85)]"
        />
      )}
    </span>
  );
  const titleEl = (
    <span
      className={cn(
        'min-w-0 flex-1 inline-flex items-center gap-1.5',
        Boolean(hoverActions) && !meta && 'group-hover:pr-7',
        Boolean(hoverActions) && Boolean(meta) && 'group-hover:pr-1'
      )}
    >
      {!icon && unread && (
        <span
          aria-label="Unread"
          title="New activity since you last opened this thread"
          className="sh-unread-throb w-1.5 h-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.85)] shrink-0"
        />
      )}
      {titleBadge && <span className="shrink-0 inline-flex items-center">{titleBadge}</span>}
      <span
        style={effectiveOpacity !== undefined ? { opacity: effectiveOpacity } : undefined}
        className={cn(
          compact
            ? 'text-[13px] leading-[1.3] tracking-[-0.005em] truncate transition-opacity group-hover:!opacity-100'
            : 'text-[14px] leading-[1.35] tracking-[-0.008em] truncate transition-opacity group-hover:!opacity-100',
          working && 'sh-nav-title-shimmer font-medium'
        )}
      >
        {title}
      </span>
      {trailingBadge && <span className="shrink-0 inline-flex items-center">{trailingBadge}</span>}
    </span>
  );
  const metaEl = meta && (
    <span className="shrink-0 inline-flex items-center justify-end gap-1.5 group-hover:opacity-0 transition-opacity">
      {meta}
    </span>
  );
  const hoverEl = hoverActions && (
    <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 absolute right-0 top-1/2 -translate-y-1/2 transition-opacity">
      {hoverActions}
    </div>
  );

  return (
    <div
      ref={rowVisRef}
      title={tooltip ?? title}
      className={cn(
        'group relative px-2.5 rounded-lg cursor-pointer transition-colors select-none',
        subtitle
          ? compact
            ? 'flex flex-col gap-0.5 py-[5px]'
            : 'flex flex-col gap-0.5 py-[6px]'
          : compact
            ? 'flex gap-1.5 h-[30px] items-center'
            : 'flex gap-2 h-[34px] items-center',
        selected
          ? 'bg-indigo-500/20 text-ink-primary ring-1 ring-inset ring-indigo-400/40'
          : active
            ? 'bg-surface-raised text-ink-primary'
            : secondaryActive
              ? 'bg-surface-subtle text-ink-primary'
              : 'text-ink-secondary hover:text-ink-primary hover:bg-surface-subtle',
        className
      )}
      {...rest}
    >
      {subtitle ? (
        <>
          {/* Like the iPhone list: the icon, time and hover actions belong to the title line,
              and the summary runs the full width of the row underneath. */}
          <div className="relative flex items-center gap-2 min-w-0">
            {iconEl}
            {titleEl}
            {metaEl}
            {hoverEl}
          </div>
          <span className="text-[12.5px] leading-[1.35] text-ink-faint truncate">{subtitle}</span>
        </>
      ) : (
        <>
          {iconEl}
          {titleEl}
          {metaEl}
          {hoverActions && (
            <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 absolute right-2 top-1/2 -translate-y-1/2 transition-opacity">
              {hoverActions}
            </div>
          )}
        </>
      )}
    </div>
  );
};

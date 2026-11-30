import React from 'react';
import { cn } from './cn';

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  rounded?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full';
}

const ROUNDED_CLASS: Record<NonNullable<SkeletonProps['rounded']>, string> = {
  sm: 'rounded-sm',
  md: 'rounded-md',
  lg: 'rounded-lg',
  xl: 'rounded-xl',
  '2xl': 'rounded-2xl',
  full: 'rounded-full',
};

/** Calm obsidian shimmer placeholder matching Superharness surface tokens. */
export const Skeleton: React.FC<SkeletonProps> = ({
  rounded = 'md',
  className,
  ...rest
}) => (
  <div
    aria-hidden="true"
    className={cn('sh-skeleton shrink-0', ROUNDED_CLASS[rounded], className)}
    {...rest}
  />
);

const SIDEBAR_GROUPS: Array<{ labelWidth: string; rows: string[] }> = [
  { labelWidth: 'w-20', rows: ['w-[74%]', 'w-[58%]', 'w-[82%]', 'w-[64%]'] },
  { labelWidth: 'w-24', rows: ['w-[68%]', 'w-[52%]', 'w-[76%]'] },
];

/** Sidebar conversation list skeleton shown only while initial discovery has no cached rows. */
export const SidebarSkeleton: React.FC<{ className?: string }> = ({ className }) => (
  <div
    role="status"
    aria-label="Loading conversations"
    data-testid="sidebar-skeleton"
    className={cn('py-1 space-y-2 select-none', className)}
  >
    {SIDEBAR_GROUPS.map((group, gIdx) => (
      <div key={gIdx} className={gIdx > 0 ? 'pt-1' : undefined}>
        <div className="-mx-2.5 h-[34px] px-4 flex items-center gap-2 bg-surface-canvas/70 border-y border-line-hairline">
          <Skeleton rounded="full" className="w-3.5 h-3.5" />
          <Skeleton rounded="sm" className={cn('h-3', group.labelWidth)} />
        </div>
        <div className="pt-1.5 space-y-0.5">
          {group.rows.map((widthClass, rIdx) => (
            <div
              key={rIdx}
              className="h-[34px] px-2.5 flex items-center justify-between gap-2.5 rounded-lg"
            >
              <div className="flex-1 min-w-0 flex items-center gap-2">
                <Skeleton rounded="full" className="w-3.5 h-3.5" />
                <Skeleton rounded="sm" className={cn('h-3', widthClass)} />
              </div>
              <Skeleton rounded="sm" className="w-7 h-2.5 opacity-70" />
            </div>
          ))}
        </div>
      </div>
    ))}
  </div>
);

/** Conversation transcript skeleton shown inside the main scroll canvas while messages load. */
export const TranscriptSkeleton: React.FC<{ className?: string }> = ({ className }) => (
  <div
    role="status"
    aria-label="Loading conversation"
    data-testid="transcript-skeleton"
    className={cn('space-y-7 py-4 select-none', className)}
  >
    {/* User bubble placeholder (right-aligned) */}
    <div className="flex justify-end">
      <div className="w-[62%] max-w-[440px] rounded-2xl bg-surface-bubble/50 border border-line-hairline px-4 py-3 space-y-2">
        <Skeleton rounded="sm" className="h-3.5 w-[88%]" />
        <Skeleton rounded="sm" className="h-3.5 w-[54%]" />
      </div>
    </div>

    {/* Assistant response placeholder */}
    <div className="space-y-3">
      <div className="space-y-2">
        <Skeleton rounded="sm" className="h-3.5 w-[92%]" />
        <Skeleton rounded="sm" className="h-3.5 w-[84%]" />
        <Skeleton rounded="sm" className="h-3.5 w-[61%]" />
      </div>
      {/* Collapsible tool card placeholder */}
      <div className="rounded-xl border border-line-hairline bg-surface-subtle/45 px-3.5 py-2.5 flex items-center gap-2.5">
        <Skeleton rounded="full" className="w-3.5 h-3.5" />
        <Skeleton rounded="sm" className="h-3 w-40" />
        <Skeleton rounded="sm" className="h-3 w-16 ml-auto opacity-70" />
      </div>
      <div className="space-y-2 pt-0.5">
        <Skeleton rounded="sm" className="h-3.5 w-[78%]" />
        <Skeleton rounded="sm" className="h-3.5 w-[46%]" />
      </div>
    </div>

    {/* Second user turn placeholder */}
    <div className="flex justify-end">
      <div className="w-[46%] max-w-[320px] rounded-2xl bg-surface-bubble/50 border border-line-hairline px-4 py-3">
        <Skeleton rounded="sm" className="h-3.5 w-[76%]" />
      </div>
    </div>

    {/* Second assistant response placeholder */}
    <div className="space-y-2">
      <Skeleton rounded="sm" className="h-3.5 w-[86%]" />
      <Skeleton rounded="sm" className="h-3.5 w-[72%]" />
      <Skeleton rounded="sm" className="h-3.5 w-[38%]" />
    </div>
  </div>
);

/** Full main-pane skeleton (header + transcript + composer) shown during cold bootstrap. */
export const SessionPaneSkeleton: React.FC<{ isSplitPane?: boolean; className?: string }> = ({
  isSplitPane = false,
  className,
}) => (
  <section
    role="status"
    aria-label="Loading workspace"
    data-testid="session-pane-skeleton"
    className={cn(
      'flex-1 min-w-0 h-full flex flex-col bg-surface-canvas select-none',
      isSplitPane && 'border-l border-line-hairline',
      className
    )}
  >
    {/* Header skeleton */}
    <div className="h-12 px-5 border-b border-line-hairline flex items-center justify-between gap-4 shrink-0">
      <div className="flex items-center gap-2.5 min-w-0">
        <Skeleton rounded="full" className="w-4 h-4" />
        <Skeleton rounded="sm" className="h-3.5 w-48" />
        <Skeleton rounded="sm" className="h-3 w-20 opacity-70" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton rounded="lg" className="w-7 h-7" />
        <Skeleton rounded="lg" className="w-7 h-7" />
        <Skeleton rounded="lg" className="w-7 h-7" />
      </div>
    </div>

    {/* Scroll canvas skeleton */}
    <div className="flex-1 overflow-hidden px-6 py-6">
      <div className="max-w-[740px] mx-auto">
        <TranscriptSkeleton />
      </div>
    </div>

    {/* Composer skeleton */}
    <div className="px-6 pb-5 pt-2 shrink-0">
      <div className="max-w-[740px] mx-auto rounded-2xl border border-line-hairline bg-surface-subtle/50 px-4 py-3.5 space-y-3">
        <Skeleton rounded="sm" className="h-3.5 w-44 opacity-70" />
        <div className="flex items-center justify-between pt-1">
          <div className="flex items-center gap-2">
            <Skeleton rounded="lg" className="h-6 w-20" />
            <Skeleton rounded="lg" className="h-6 w-16" />
          </div>
          <Skeleton rounded="full" className="h-7 w-7" />
        </div>
      </div>
    </div>
  </section>
);

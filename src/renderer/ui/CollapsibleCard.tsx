import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from './cn';

export interface CollapsibleCardProps {
  icon?: React.ReactNode;
  title: React.ReactNode;
  preview?: React.ReactNode;
  meta?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  variant?: 'default' | 'recessed' | 'subtle' | 'plain';
  bodyClassName?: string;
  className?: string;
  children: React.ReactNode;
}

const VARIANT_CLASSES = {
  default:
    'rounded-2xl bg-surface-subtle shadow-[0_1px_2px_rgba(0,0,0,0.22),0_2px_5px_rgba(0,0,0,0.14),inset_0_1px_0_rgba(255,255,255,0.04)]',
  recessed: 'rounded-xl bg-surface-code shadow-[inset_0_1px_2px_rgba(0,0,0,0.26)]',
  subtle:
    'rounded-xl bg-surface-subtle shadow-[0_1px_2px_rgba(0,0,0,0.18),inset_0_1px_0_rgba(255,255,255,0.035)]',
  plain: 'rounded-lg bg-transparent',
};

export const CollapsibleCard: React.FC<CollapsibleCardProps> = ({
  icon,
  title,
  preview,
  meta,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  variant = 'default',
  bodyClassName,
  className,
  children,
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const toggle = () => {
    const next = !isOpen;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div className={cn('overflow-hidden', VARIANT_CLASSES[variant], className)}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={isOpen}
        className={cn(
          'w-full flex items-center gap-2 text-left transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none',
          variant === 'plain'
            ? 'px-1.5 py-1 rounded-md hover:bg-white/[0.04]'
            : 'px-3 py-2 hover:bg-white/[0.03] focus-visible:bg-white/[0.05]'
        )}
      >
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-ink-faint shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-ink-faint shrink-0" />
        )}
        {icon && <span className="shrink-0 inline-flex">{icon}</span>}
        <span
          className={cn(
            'text-caption font-medium text-ink-secondary min-w-0 truncate',
            !isOpen && preview ? 'shrink-0 max-w-[45%]' : 'flex-1'
          )}
        >
          {title}
        </span>
        {!isOpen && preview && (
          <span className="text-caption text-ink-faint truncate flex-1 min-w-0">{preview}</span>
        )}
        {meta && (
          <span className="ml-auto text-micro text-ink-muted font-mono shrink-0">{meta}</span>
        )}
      </button>
      {isOpen && (
        <div
          className={cn(
            // Flat, like the iPhone app: the opened content (a shell box, a diff) lines up
            // with the row's own highlight instead of nesting under its chevron.
            variant === 'plain'
              ? 'pt-1 pb-1.5'
              : 'border-t border-white/[0.04] px-3.5 py-2.5',
            bodyClassName
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
};

export interface DisclosureRowProps {
  label: React.ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}

export const DisclosureRow: React.FC<DisclosureRowProps> = ({
  label,
  defaultOpen = false,
  className,
  children,
}) => {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className={cn('my-1.5', className)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        // One line: the label grows as steps stream in ("Ran 3 commands · 2 files changed"),
        // and a wrap would shift everything below it.
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap text-caption text-ink-muted hover:text-ink-primary transition-colors py-0.5 px-1 -ml-1 rounded cursor-pointer focus:outline-none focus-visible:shadow-none"
      >
        <span className="min-w-0 truncate">{label}</span>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-ink-faint" />
        )}
      </button>
      {open && (
        <div className="mt-1.5 space-y-0.5">{children}</div>
      )}
    </div>
  );
};

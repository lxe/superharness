import React, { useRef, useState } from 'react';
import { Moon, Smartphone } from 'lucide-react';
import { IconButton, PopoverSurface, Switch } from '../ui';

export interface PhoneAlertsButtonProps {
  /** The setting: hold phone alerts while this computer is in use. */
  holdWhileActive: boolean;
  /** Right now this computer counts as in use, so alerts are being held. */
  holding: boolean;
  /** Paired phones' names, for the status line. */
  phoneNames: string[];
  onChangeHoldWhileActive: (next: boolean) => void;
  /** Story/test helper: open the popover on mount. */
  defaultOpen?: boolean;
}

/**
 * The phone button in the sidebar's top bar. Its popover holds one switch: keep the phone
 * quiet while you are at this computer. The glyph shows a small moon while alerts are held.
 */
export const PhoneAlertsButton: React.FC<PhoneAlertsButtonProps> = ({
  holdWhileActive,
  holding,
  phoneNames,
  onChangeHoldWhileActive,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const held = holdWhileActive && holding;
  const phones = phoneNames.length === 0 ? 'your phone' : phoneNames.length === 1 ? phoneNames[0] : `${phoneNames.length} phones`;
  const status = !holdWhileActive
    ? `Alerts go to ${phones}.`
    : held
      ? 'Holding alerts: you’re active here.'
      : `Alerts go to ${phones} while you’re away.`;

  return (
    <span ref={triggerRef} className="flex items-center">
      <IconButton
        label={held ? 'Phone alerts held while you’re here' : 'Phone alerts'}
        active={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="relative inline-flex">
          <Smartphone className="w-4 h-4" strokeWidth={1.75} />
          {held && (
            <span className="absolute -right-[3px] -bottom-[2px] inline-flex rounded-full bg-surface-rail p-[1px]">
              <Moon className="w-[8px] h-[8px] fill-current text-ink-secondary" strokeWidth={2} />
            </span>
          )}
        </span>
      </IconButton>

      {open && (
        <PopoverSurface
          width="auto"
          onClose={() => setOpen(false)}
          ignoreRef={triggerRef}
          // Anchored to the right edge of the top bar's button group, like the filter menu.
          className="sh-no-drag absolute right-0 top-9 z-40 w-[272px] p-3"
        >
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-label font-medium text-ink-primary">Quiet phone while I’m here</div>
              <div className="mt-0.5 text-caption text-ink-muted leading-snug">
                Pushes wait while you use this computer and resume after 2 minutes away.
              </div>
            </div>
            <Switch checked={holdWhileActive} onChange={onChangeHoldWhileActive} label="Quiet phone while I’m here" />
          </div>
          <div className="mt-3 pt-2.5 border-t border-line-hairline flex items-center gap-2 text-caption text-ink-muted">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${held ? 'bg-ink-faint' : 'bg-emerald-400/80'}`}
              aria-hidden="true"
            />
            <span className="truncate">{status}</span>
          </div>
        </PopoverSurface>
      )}
    </span>
  );
};

import React, { useId } from 'react';
import { IconButton } from '../ui';

export interface PhoneAlertsToggleProps {
  /** Mute phone alerts while someone is using this computer (settings.quietPhoneWhileActive). */
  muted: boolean;
  onChange: (next: boolean) => void;
}

/** Lucide's smartphone, with a slash (and a gap cut around it) when muted. */
const PhoneGlyph: React.FC<{ muted: boolean }> = ({ muted }) => {
  const maskId = `sh-phone-mute-${useId().replace(/:/g, '')}`;
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {muted && (
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
            <rect width="24" height="24" fill="#fff" />
            <path d="M3 3 21 21" stroke="#000" strokeWidth={5} />
          </mask>
        </defs>
      )}
      <g mask={muted ? `url(#${maskId})` : undefined}>
        <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
        <path d="M12 18h.01" />
      </g>
      {muted && <path d="M3 3 21 21" />}
    </svg>
  );
};

/**
 * One phone button in the sidebar's top bar: click to mute phone alerts while you're at this
 * computer, click again to unmute. The icon shows the state; the tooltip says what a click does.
 */
export const PhoneAlertsToggle: React.FC<PhoneAlertsToggleProps> = ({ muted, onChange }) => (
  <IconButton
    label={muted ? 'Phone alerts muted while you’re here. Click to unmute.' : 'Phone alerts on. Click to mute while you’re here.'}
    aria-pressed={muted}
    onClick={() => onChange(!muted)}
  >
    <PhoneGlyph muted={muted} />
  </IconButton>
);

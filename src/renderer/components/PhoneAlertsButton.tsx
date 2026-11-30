import React from 'react';
import { Smartphone } from 'lucide-react';
import { Switch } from '../ui';

export interface PhoneAlertsToggleProps {
  /** Mute phone alerts while someone is using this computer (settings.quietPhoneWhileActive). */
  muted: boolean;
  onChange: (next: boolean) => void;
}

/** A phone and a small switch in the sidebar's top bar: mute phone alerts while you're here. */
export const PhoneAlertsToggle: React.FC<PhoneAlertsToggleProps> = ({ muted, onChange }) => (
  <label
    title="Mute phone alerts"
    className="sh-no-drag inline-flex items-center gap-1.5 h-8 px-1.5 rounded-lg cursor-pointer text-ink-muted hover:text-ink-primary hover:bg-white/[0.05] transition-colors"
  >
    <Smartphone className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
    <Switch size="sm" checked={muted} onChange={onChange} label="Mute phone alerts" />
  </label>
);

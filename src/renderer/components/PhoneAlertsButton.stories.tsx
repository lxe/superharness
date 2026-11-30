import type { Meta, StoryObj } from '@storybook/react';
import React, { useState } from 'react';
import { ListFilter, Search, SquarePen } from 'lucide-react';
import { Badge, Button, IconButton, SettingsGroup, SettingsRow, Switch } from '../ui';
import { HarnessLogo } from './HarnessLogo';
import { PhoneAlertsButton } from './PhoneAlertsButton';
import { SuperHarnessMark } from './SuperHarnessMark';

const meta: Meta = { title: 'Components/Phone alerts' };
export default meta;

/** The sidebar's real top bar, with the phone button added before the Master button. */
const TopBar: React.FC<{ hold: boolean; holding: boolean; open?: boolean }> = ({ hold, holding, open }) => {
  const [value, setValue] = useState(hold);
  return (
    <div className="w-[320px] h-[260px] bg-surface-rail border-r border-line-hairline">
      <div className="h-12 px-3 flex items-center justify-between">
        <IconButton label="Settings">
          <SuperHarnessMark size={18} className="text-ink-primary" />
        </IconButton>
        <div className="flex items-center gap-0.5 relative">
          <PhoneAlertsButton
            holdWhileActive={value}
            holding={holding}
            phoneNames={['iPhone']}
            onChangeHoldWhileActive={setValue}
            defaultOpen={open}
          />
          <IconButton label="Master Orchestrator">
            <HarnessLogo harness="master" size={16} />
          </IconButton>
          <IconButton label="Search">
            <Search className="w-4 h-4" strokeWidth={1.75} />
          </IconButton>
          <IconButton label="Group & Filter">
            <ListFilter className="w-4 h-4" strokeWidth={1.75} />
          </IconButton>
          <IconButton label="New Conversation">
            <SquarePen className="w-4 h-4" strokeWidth={1.75} />
          </IconButton>
        </div>
      </div>
    </div>
  );
};

export const BarOff: StoryObj = { render: () => <TopBar hold={false} holding={false} /> };
export const BarHolding: StoryObj = { render: () => <TopBar hold holding /> };
export const PopoverHolding: StoryObj = { render: () => <TopBar hold holding open /> };
export const PopoverAway: StoryObj = { render: () => <TopBar hold holding={false} open /> };
export const PopoverOff: StoryObj = { render: () => <TopBar hold={false} holding={false} open /> };

/** Settings → Mobile, with the same switch as its own group above Paired devices. */
export const SettingsMobile: StoryObj = {
  render: () => {
    const [value, setValue] = useState(true);
    return (
      <div className="w-[640px] p-6 bg-surface-canvas space-y-6">
        <SettingsGroup title="Phone alerts">
          <SettingsRow
            label="Quiet phone while I’m here"
            description="Pushes wait while you use this computer and resume after 2 minutes away. Holding now: you’re active here."
            control={<Switch checked={value} onChange={setValue} label="Quiet phone while I’m here" />}
          />
        </SettingsGroup>
        <SettingsGroup title="Paired devices">
          <SettingsRow
            label={
              <span className="inline-flex items-center gap-2">
                <span>iPhone</span>
                <Badge tone="accent" size="xs">
                  Tailscale
                </Badge>
              </span>
            }
            description="Paired Nov 30, 2026 · last seen just now"
            control={
              <Button size="xs" variant="danger">
                Revoke
              </Button>
            }
          />
        </SettingsGroup>
      </div>
    );
  },
};

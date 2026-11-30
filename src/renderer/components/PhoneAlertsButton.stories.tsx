import type { Meta, StoryObj } from '@storybook/react';
import React, { useState } from 'react';
import { ListFilter, Search, SquarePen } from 'lucide-react';
import { IconButton } from '../ui';
import { HarnessLogo } from './HarnessLogo';
import { PhoneAlertsToggle } from './PhoneAlertsButton';
import { SuperHarnessMark } from './SuperHarnessMark';

const meta: Meta = { title: 'Components/Phone alerts' };
export default meta;

/** The sidebar's top bar with the phone alerts switch before the Master button. */
const TopBar: React.FC<{ muted: boolean }> = ({ muted }) => {
  const [value, setValue] = useState(muted);
  return (
    <div className="w-[320px] bg-surface-rail border-r border-line-hairline">
      <div className="h-12 px-3 flex items-center justify-between">
        <IconButton label="Settings">
          <SuperHarnessMark size={18} className="text-ink-primary" />
        </IconButton>
        <div className="flex items-center gap-0.5">
          <PhoneAlertsToggle muted={value} onChange={setValue} />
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

export const Off: StoryObj = { render: () => <TopBar muted={false} /> };
export const Muted: StoryObj = { render: () => <TopBar muted /> };

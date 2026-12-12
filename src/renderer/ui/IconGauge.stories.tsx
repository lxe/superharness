import type { Meta, StoryObj } from '@storybook/react';
import React from 'react';
import { HarnessLogo } from '../components/HarnessLogo';
import { IconGauge } from './IconGauge';

export default { title: 'Primitives/IconGauge', component: IconGauge } satisfies Meta<typeof IconGauge>;

/** The sidebar and session title share a 32px ring and a centered 16px logo. */
export const Readings: StoryObj = {
  render: () => (
    <div className="flex gap-4 p-4 bg-surface-canvas">
      {([null, 0.28, 42, 80, 96, 100] as const).map((value) => (
        <IconGauge
          key={String(value)}
          label="Pi"
          icon={<HarnessLogo harness="pi" size={16} />}
          progress={{ tone: 'pi', value }}
        />
      ))}
    </div>
  ),
};

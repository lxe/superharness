import type { Meta, StoryObj } from '@storybook/react';
import { SessionPaneSkeleton, SidebarSkeleton, Skeleton, TranscriptSkeleton } from './Skeleton';

const meta: Meta<typeof Skeleton> = {
  title: 'Primitives/Skeleton',
  component: Skeleton,
  parameters: { layout: 'fullscreen' },
};
export default meta;
type Story = StoryObj<typeof Skeleton>;

export const WorkspaceLoading: Story = {
  render: () => (
    <div className="h-[640px] w-full flex bg-surface-canvas">
      <div className="w-[312px] h-full border-r border-line-hairline bg-surface-rail px-2.5 py-3">
        <SidebarSkeleton />
      </div>
      <SessionPaneSkeleton />
    </div>
  ),
};

export const TranscriptLoading: Story = {
  render: () => (
    <div className="p-6 max-w-[740px] mx-auto bg-surface-canvas">
      <TranscriptSkeleton />
    </div>
  ),
};

import type { Meta, StoryObj } from '@storybook/react';
import React, { useState } from 'react';
import { HarnessLogo } from '../components/HarnessLogo';
import { SegmentedControl } from './SegmentedControl';

const meta: Meta = {
  title: 'Primitives/SegmentedControl',
};
export default meta;

export const HarnessSwitcher: StoryObj = {
  render: () => {
    const [val, setVal] = useState<'all' | 'antigravity' | 'codex' | 'claude'>('all');
    return (
      <div className="w-[300px] p-3 bg-surface-rail rounded-2xl border border-line-hairline">
        <SegmentedControl
          value={val}
          onChange={setVal}
          items={[
            { id: 'all', label: 'All', progress: { value: 35, tone: 'neutral', estimated: true } },
            {
              id: 'antigravity',
              label: 'AGY',
              icon: <HarnessLogo harness="antigravity" size={13} />,
              working: true,
              progress: { value: 70, tone: 'antigravity', estimated: true },
            },
            {
              id: 'codex',
              label: 'Codex',
              icon: <HarnessLogo harness="codex" size={13} />,
              progress: { value: 35, tone: 'codex' },
            },
            {
              id: 'claude',
              label: 'Claude',
              icon: <HarnessLogo harness="claude" size={13} />,
              working: true,
              progress: { value: 82, tone: 'claude' },
            },
          ]}
        />
      </div>
    );
  },
};

/** The sidebar's harness strip: Muse and Pi without a quota reading show an empty track. */
export const HarnessGaugeStrip: StoryObj = {
  render: () => {
    const [val, setVal] = useState<'all' | 'antigravity' | 'codex' | 'claude' | 'muse' | 'pi' | 'opencode' | 'grok'>('all');
    return (
      <div className="w-[340px] p-2.5 bg-[#181a20]">
        <SegmentedControl
          variant="gauge"
          className="bg-transparent shadow-none rounded-none !p-0"
          value={val}
          onChange={setVal}
          items={[
            { id: 'all', label: 'All', progress: { value: 82, tone: 'neutral', estimated: true } },
            { id: 'antigravity', label: 'AGY', icon: <HarnessLogo harness="antigravity" size={14} />, progress: { value: 40, tone: 'antigravity' } },
            { id: 'codex', label: 'Codex', icon: <HarnessLogo harness="codex" size={14} />, progress: { value: 35, tone: 'codex' } },
            { id: 'claude', label: 'Claude', icon: <HarnessLogo harness="claude" size={14} />, working: true, progress: { value: 82, tone: 'claude' } },
            { id: 'muse', label: 'Muse', icon: <HarnessLogo harness="muse" size={16} />, progress: { value: null, tone: 'muse' } },
            { id: 'pi', label: 'Pi', icon: <HarnessLogo harness="pi" size={14} />, progress: { value: null, tone: 'pi' } },
            { id: 'opencode', label: 'OpenCode', icon: <HarnessLogo harness="opencode" size={14} />, progress: { value: null, tone: 'opencode' } },
            { id: 'grok', label: 'Grok', icon: <HarnessLogo harness="grok" size={14} />, progress: { value: null, tone: 'grok' } },
          ]}
        />
      </div>
    );
  },
};

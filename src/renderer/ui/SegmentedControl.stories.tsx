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

/** The harness dock at the narrowest, default and a wide sidebar: buttons keep their size and
 * wrap into balanced rows (7 harnesses: 4 + 3) when one row would squeeze them. */
export const HarnessGaugeDockWidths: StoryObj = {
  render: () => {
    const items = (['claude', 'codex', 'antigravity', 'muse', 'pi', 'opencode', 'grok'] as const).map((h) => ({
      id: h,
      label: h,
      icon: <HarnessLogo harness={h} size={h === 'muse' ? 16 : 14} />,
      progress: { value: h === 'antigravity' ? 60 : h === 'claude' ? 20 : null, tone: h },
    }));
    return (
      <div className="space-y-4 bg-[#121317] p-4">
        {[240, 312, 420].map((w) => (
          <div key={w} style={{ width: w }} className="px-2.5 pt-1.5 pb-2 bg-surface-subtle">
            <SegmentedControl
              variant="gauge"
              className="bg-transparent shadow-none rounded-none !p-0"
              value={'all' as never}
              onChange={() => {}}
              items={items as never}
            />
          </div>
        ))}
      </div>
    );
  },
};

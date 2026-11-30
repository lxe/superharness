import type { Meta, StoryObj } from '@storybook/react';
import React, { useState } from 'react';
import { Folder, Laptop, MoreHorizontal, Pin } from 'lucide-react';
import { HarnessLogo } from '../components/HarnessLogo';
import { IconButton } from './Button';
import { NavRow, SectionHeader } from './ListRow';

const meta: Meta = {
  title: 'Primitives/Sidebar Rows & Headers',
};
export default meta;

export const SidebarTree: StoryObj = {
  render: () => {
    const [closed, setClosed] = useState(false);
    const [active, setActive] = useState('s1');

    return (
      <div className="w-[300px] p-2.5 bg-surface-rail rounded-2xl border border-line-hairline space-y-2">
        <SectionHeader
          level={1}
          collapsed={closed}
          onToggle={() => setClosed((v) => !v)}
          icon={<Pin className="w-4 h-4 text-amber-400" />}
          label="Pinned"
          count={3}
          working
          sticky={false}
        />
        {!closed && (
          <div className="space-y-0.5 pl-1">
            <NavRow
              icon={<HarnessLogo harness="antigravity" size={15} />}
              title="Superharness MVP Development"
              active={active === 's1'}
              working
              onClick={() => setActive('s1')}
              hoverActions={
                <IconButton size="xs" label="Conversation actions">
                  <MoreHorizontal className="w-3.5 h-3.5" />
                </IconButton>
              }
            />
            <NavRow
              icon={<HarnessLogo harness="claude-tmux" size={15} />}
              title="API Gateway Refactor"
              active={active === 's2'}
              meta={
                <>
                  <Laptop className="w-3.5 h-3.5 text-ink-muted" />
                  <span className="text-caption text-ink-faint">3m</span>
                </>
              }
              onClick={() => setActive('s2')}
            />
            <NavRow
              icon={<HarnessLogo harness="codex" size={15} />}
              title="CLI Streaming Parser"
              selected
              meta={<span className="text-caption text-ink-faint">2h</span>}
              onClick={() => setActive('s3')}
            />
          </div>
        )}

        <div className="pl-2">
          <SectionHeader
            level={2}
            onToggle={() => {}}
            icon={<Folder className="w-3.5 h-3.5 text-ink-secondary" />}
            label="Backend"
            count={4}
            sticky={false}
          />
        </div>
      </div>
    );
  },
};

/** Rows with summaries on, as the iPhone list draws them: the summary runs the full row width. */
export const RowsWithSummaries: StoryObj = {
  render: () => (
    <div className="w-[300px] p-2.5 bg-surface-rail rounded-2xl border border-line-hairline space-y-0.5">
      <NavRow
        icon={<HarnessLogo harness="muse" size={15} />}
        title="What is this project and what does it do and what's the other one"
        subtitle={<>{'✓ '}Filed seven superharness issues hardening HTML rendering</>}
        meta={<span className="text-[11.5px] tabular-nums text-ink-faint">now</span>}
        hoverActions={
          <IconButton label="More" size="sm">
            <MoreHorizontal className="w-4 h-4" />
          </IconButton>
        }
      />
      <NavRow
        active
        icon={<HarnessLogo harness="claude" size={15} />}
        title="Orble supervisor agent coordination"
        subtitle="Watching dal4 for three hours after the jailer switch"
        meta={<span className="text-[11.5px] tabular-nums text-ink-faint">18m</span>}
      />
      <NavRow
        icon={<HarnessLogo harness="codex" size={15} />}
        title="Fix pairing QR on Windows"
        subtitle="make the QR bigger and show the code under it"
        meta={<span className="text-[11.5px] tabular-nums text-ink-faint">3d</span>}
      />
    </div>
  ),
};

/** Sticky section headers over a scrolled list: a short fade under a stuck header. */
export const StickyHeadersScrolled: StoryObj = {
  render: () => {
    const ref = React.useRef<HTMLDivElement | null>(null);
    React.useEffect(() => {
      setTimeout(() => ref.current?.scrollTo({ top: 168 }), 50);
    }, []);
    const rows = (n: number, harness: 'claude' | 'codex') =>
      Array.from({ length: n }, (_, i) => (
        <NavRow
          key={`${harness}${i}`}
          icon={<HarnessLogo harness={harness} size={15} />}
          title={`${harness === 'claude' ? 'Claude' : 'Codex'} thread ${i + 1}`}
          subtitle="A one-line summary of what happened"
          meta={<span className="text-[11.5px] tabular-nums text-ink-faint">{i + 2}h</span>}
        />
      ));
    return (
      <div className="w-[300px] bg-surface-rail rounded-2xl border border-line-hairline overflow-hidden">
        <div ref={ref} className="h-[260px] overflow-y-auto px-2.5 pb-4">
          <SectionHeader level={1} label="Super Harness" sticky onToggle={() => {}} />
          {rows(5, 'claude')}
          <SectionHeader level={1} label="Orble" sticky onToggle={() => {}} />
          {rows(5, 'codex')}
        </div>
      </div>
    );
  },
};

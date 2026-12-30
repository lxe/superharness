import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownUp,
  ArrowUpRight,
  ExternalLink,
  MessageSquare,
  Network,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import type { SwarmBoardData, SwarmMemberInfo, UnifiedSession } from '../../shared/types';
import { IconButton, WorkingOrb } from '../ui';
import { parseFileLinkHref, parseSessionLinkHref, renderMarkdownHtml } from '../utils/format';
import { useWindowCloseInset } from './WindowCloseButton';

interface Props {
  session: UnifiedSession;
  width?: number;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onOpenPath: (filePath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onOpenSessionLink: (href: string) => void;
  onOpenInAntigravity: (session: UnifiedSession) => void;
}

type DrawerTab = 'board' | 'roster';

function memberStatusKind(member: SwarmMemberInfo): 'working' | 'waiting' | 'killed' {
  if (member.killed || member.phase.toUpperCase() === 'KILLED') return 'killed';
  if (member.wakeMode.toLowerCase() === 'working') return 'working';
  return 'waiting';
}

function statusBadgeStyle(kind: 'working' | 'waiting' | 'killed'): {
  dot: string;
  pill: string;
  label: string;
} {
  if (kind === 'working') {
    return {
      dot: 'bg-emerald-400',
      pill: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-300',
      label: 'Working',
    };
  }
  if (kind === 'killed') {
    return {
      dot: 'bg-zinc-500',
      pill: 'border-white/10 bg-white/[0.04] text-ink-faint',
      label: 'Killed',
    };
  }
  return {
    dot: 'bg-amber-400/80',
    pill: 'border-amber-500/25 bg-amber-500/10 text-amber-200/90',
    label: 'Waiting',
  };
}

export const SwarmBoardDrawer: React.FC<Props> = ({
  session,
  width = 560,
  onClose,
  onSelectSession,
  onOpenPath,
  onOpenSessionLink,
  onOpenInAntigravity,
}) => {
  const windowCloseInset = useWindowCloseInset();
  const [data, setData] = useState<SwarmBoardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<DrawerTab>('board');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [newestFirst, setNewestFirst] = useState(true);
  const [limit, setLimit] = useState(150);

  const loadBoard = useCallback(
    async (opts?: { silent?: boolean; nextLimit?: number }) => {
      if (!opts?.silent) setRefreshing(true);
      try {
        const res = await window.superHarness.getSwarmBoard(session.id, {
          limit: opts?.nextLimit ?? limit,
        });
        setData(res);
      } catch {
        // preserve last loaded snapshot on transient error
      } finally {
        setLoading(false);
        if (!opts?.silent) setRefreshing(false);
      }
    },
    [session.id, limit]
  );

  useEffect(() => {
    setLoading(true);
    setAgentFilter('all');
    setSearchQuery('');
    void loadBoard();
  }, [session.id, loadBoard]);

  // Keep the swarm board live while open
  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadBoard({ silent: true });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [loadBoard]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const membersByName = useMemo(() => {
    const map = new Map<string, SwarmMemberInfo>();
    for (const m of data?.members ?? []) {
      map.set(m.name.toLowerCase(), m);
    }
    return map;
  }, [data?.members]);

  const workingCount = useMemo(
    () => (data?.members ?? []).filter((m) => memberStatusKind(m) === 'working').length,
    [data?.members]
  );
  const activeCount = useMemo(
    () => (data?.members ?? []).filter((m) => memberStatusKind(m) !== 'killed').length,
    [data?.members]
  );

  const filteredMessages = useMemo(() => {
    const raw = data?.messages ?? [];
    const q = searchQuery.trim().toLowerCase();
    const list = raw.filter((msg) => {
      if (agentFilter !== 'all') {
        const matchesSender = msg.agent.toLowerCase() === agentFilter;
        const matchesMention = msg.mentions.includes(agentFilter);
        if (!matchesSender && !matchesMention) return false;
      }
      if (q) {
        return (
          msg.text.toLowerCase().includes(q) ||
          msg.agent.toLowerCase().includes(q) ||
          String(msg.seq).includes(q)
        );
      }
      return true;
    });
    return newestFirst ? [...list].reverse() : list;
  }, [data?.messages, agentFilter, searchQuery, newestFirst]);

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (!href) return;
    e.preventDefault();
    e.stopPropagation();

    if (parseSessionLinkHref(href)) {
      onOpenSessionLink(href);
      return;
    }
    const parsedFile = parseFileLinkHref(href);
    if (parsedFile) {
      onOpenPath(parsedFile.filePath, {
        startLine: parsedFile.startLine,
        endLine: parsedFile.endLine,
      });
      return;
    }
    if (href.startsWith('http://') || href.startsWith('https://')) {
      void window.superHarness.openExternalUrl(href);
    }
  };

  const openMemberThread = (member: SwarmMemberInfo) => {
    if (!member.conversationId) return;
    onSelectSession(`antigravity:${member.conversationId}`);
  };

  return (
    <aside
      style={{ width }}
      className="sh-no-drag shrink-0 border-l border-line-hairline bg-surface-rail flex flex-col h-full min-h-0"
    >
      {/* Header */}
      <div
        className="h-12 px-3.5 border-b border-line-hairline flex items-center justify-between gap-2 shrink-0"
        style={windowCloseInset ? { paddingRight: windowCloseInset } : undefined}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Network className="w-4 h-4 text-indigo-400 shrink-0" />
          <div className="min-w-0">
            <div className="text-label font-semibold text-ink-primary truncate">
              {data?.title || 'Swarm Board'}
            </div>
            {data && (
              <div className="text-micro text-ink-faint flex items-center gap-2">
                <span>
                  {workingCount > 0 ? `${workingCount} working` : `${activeCount} active`} ·{' '}
                  {data.members.length} members
                </span>
                <span>·</span>
                <span className="tabular-nums">{data.totalMessages} posts</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <IconButton
            size="sm"
            label="Refresh Swarm Board"
            onClick={() => void loadBoard()}
            title="Refresh Swarm Board"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </IconButton>
          <IconButton
            size="sm"
            label="Open in Antigravity"
            onClick={() => onOpenInAntigravity(session)}
            title="Open in Antigravity"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </IconButton>
          <IconButton
            size="sm"
            label="Close Swarm Board"
            onClick={onClose}
            title="Close Swarm Board (Esc)"
          >
            <X className="w-4 h-4" />
          </IconButton>
        </div>
      </div>

      {/* Tabs */}
      <div className="px-3.5 py-2 border-b border-line-hairline flex items-center justify-between gap-2 shrink-0 bg-surface-canvas/50">
        <div className="inline-flex items-center rounded-lg bg-surface-subtle p-0.5 border border-line-hairline">
          <button
            type="button"
            onClick={() => setTab('board')}
            className={`px-2.5 py-1 rounded-md text-caption font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
              tab === 'board'
                ? 'bg-surface-raised text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-secondary'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Board</span>
            {data && (
              <span className="text-micro tabular-nums text-ink-faint">{data.totalMessages}</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('roster')}
            className={`px-2.5 py-1 rounded-md text-caption font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
              tab === 'roster'
                ? 'bg-surface-raised text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-secondary'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Roster &amp; Plan</span>
            {data && (
              <span className="text-micro tabular-nums text-ink-faint">{data.members.length}</span>
            )}
          </button>
        </div>

        {tab === 'board' && (
          <button
            type="button"
            onClick={() => setNewestFirst((v) => !v)}
            title={newestFirst ? 'Showing newest first' : 'Showing chronological order'}
            className="px-2 py-1 rounded-md text-micro text-ink-muted hover:text-ink-primary hover:bg-surface-subtle flex items-center gap-1 transition-colors cursor-pointer"
          >
            <ArrowDownUp className="w-3 h-3" />
            <span>{newestFirst ? 'Newest' : 'Oldest'}</span>
          </button>
        )}
      </div>

      {/* Body */}
      {loading && !data ? (
        <div className="flex-1 flex items-center justify-center gap-2.5 text-caption text-ink-muted">
          <WorkingOrb size="sm" />
          <span>Loading Swarm Board…</span>
        </div>
      ) : !data ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
          <Network className="w-8 h-8 text-ink-faint" />
          <div className="space-y-1">
            <div className="text-label font-medium text-ink-secondary">
              No local Swarm Board found
            </div>
            <div className="text-caption text-ink-faint max-w-xs">
              This conversation has no local swarm files on disk yet, or the swarm runs on another machine.
            </div>
          </div>
          <button
            type="button"
            onClick={() => onOpenInAntigravity(session)}
            className="mt-1 px-3 py-1.5 rounded-lg bg-surface-raised border border-line-subtle text-caption font-medium text-ink-primary hover:bg-surface-hover flex items-center gap-1.5 cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Open in Antigravity</span>
          </button>
        </div>
      ) : tab === 'roster' ? (
        <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
          {data.plan && (data.plan.goalTitle || data.plan.goalLine || data.plan.threads.length > 0) && (
            <div className="rounded-xl border border-line-hairline bg-surface-canvas p-3.5 space-y-2.5">
              <div className="text-micro uppercase tracking-wider font-semibold text-ink-faint">
                Swarm Goal
              </div>
              {data.plan.goalTitle && (
                <div className="text-label font-semibold text-ink-primary">
                  {data.plan.goalTitle}
                </div>
              )}
              {data.plan.goalLine && (
                <div className="text-caption text-ink-secondary leading-relaxed">
                  {data.plan.goalLine}
                </div>
              )}
              {data.plan.threads.length > 0 && (
                <div className="pt-2 border-t border-line-hairline space-y-2">
                  {data.plan.threads.map((t) => (
                    <div key={t.id} className="rounded-lg bg-surface-subtle/60 px-3 py-2 space-y-1">
                      <div className="text-caption font-medium text-ink-primary">{t.title}</div>
                      {t.goal && <div className="text-micro text-ink-muted">{t.goal}</div>}
                      {t.tasks.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {t.tasks.map((taskId) => (
                            <span
                              key={taskId}
                              title={data.plan?.tasks[taskId]}
                              className="px-1.5 py-0.5 rounded bg-surface-raised text-[11px] font-mono text-ink-secondary border border-line-hairline"
                            >
                              {taskId}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="space-y-2">
            <div className="text-micro uppercase tracking-wider font-semibold text-ink-faint px-0.5">
              Members ({data.members.length})
            </div>
            {data.members.map((member) => {
              const kind = memberStatusKind(member);
              const st = statusBadgeStyle(kind);
              const isCurrent =
                member.conversationId &&
                (session.nativeId === member.conversationId ||
                  session.id === `antigravity:${member.conversationId}`);
              return (
                <div
                  key={member.name}
                  className="rounded-xl border border-line-hairline bg-surface-canvas p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${st.dot}`} />
                      <span className="font-mono text-caption font-semibold text-ink-primary truncate">
                        @{member.name}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded-full border text-[10px] font-medium ${st.pill}`}
                      >
                        {st.label}
                      </span>
                      {member.role === 'coordinator' && (
                        <span className="px-1.5 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-[10px] font-medium text-indigo-300">
                          coordinator
                        </span>
                      )}
                    </div>
                    {member.conversationId && !isCurrent && (
                      <button
                        type="button"
                        onClick={() => openMemberThread(member)}
                        className="px-2 py-1 rounded-md bg-surface-subtle hover:bg-surface-raised border border-line-hairline text-micro text-ink-secondary hover:text-ink-primary flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                      >
                        <span>Open thread</span>
                        <ArrowUpRight className="w-3 h-3" />
                      </button>
                    )}
                    {isCurrent && (
                      <span className="text-[11px] text-ink-faint shrink-0">Current thread</span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-ink-muted">
                    {member.model && <span className="font-mono">{member.model}</span>}
                    {member.workspaceMode && <span>ws: {member.workspaceMode}</span>}
                    {typeof member.lastReadSeq === 'number' && (
                      <span className="tabular-nums">read #{member.lastReadSeq}</span>
                    )}
                  </div>
                  {data.plan?.tasks[member.name] && (
                    <div className="text-micro text-ink-secondary pt-1 border-t border-line-hairline/70">
                      {data.plan.tasks[member.name]}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <>
          {/* Filter bar */}
          <div className="px-3.5 py-2 border-b border-line-hairline space-y-2 shrink-0 bg-surface-canvas/30">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-ink-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter board posts…"
                className="w-full pl-8 pr-7 py-1.5 rounded-lg bg-surface-canvas border border-line-hairline text-caption text-ink-primary placeholder:text-ink-faint focus:outline-none focus:border-line-strong"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear filter"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink-primary cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {data.members.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                <button
                  type="button"
                  onClick={() => setAgentFilter('all')}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors shrink-0 cursor-pointer ${
                    agentFilter === 'all'
                      ? 'bg-surface-raised border-line-strong text-ink-primary'
                      : 'bg-transparent border-line-hairline text-ink-muted hover:text-ink-secondary'
                  }`}
                >
                  All
                </button>
                {data.members.map((m) => {
                  const key = m.name.toLowerCase();
                  const kind = memberStatusKind(m);
                  const st = statusBadgeStyle(kind);
                  return (
                    <button
                      key={m.name}
                      type="button"
                      onClick={() => setAgentFilter(agentFilter === key ? 'all' : key)}
                      className={`px-2 py-0.5 rounded-full text-[11px] font-mono border flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer ${
                        agentFilter === key
                          ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200'
                          : 'bg-transparent border-line-hairline text-ink-muted hover:text-ink-secondary'
                      }`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
                      <span>{m.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Board message list */}
          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {data.hasMore && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  onClick={() => {
                    const nextLimit = Math.min(500, limit + 150);
                    setLimit(nextLimit);
                    void loadBoard({ nextLimit });
                  }}
                  className="px-3 py-1 rounded-full bg-surface-subtle hover:bg-surface-raised border border-line-hairline text-micro text-ink-secondary cursor-pointer"
                >
                  Load earlier posts ({data.messages.length} / {data.totalMessages})
                </button>
              </div>
            )}

            {filteredMessages.length === 0 ? (
              <div className="py-12 text-center text-caption text-ink-faint">
                No matching board posts.
              </div>
            ) : (
              filteredMessages.map((msg) => {
                const senderMember = membersByName.get(msg.agent.toLowerCase());
                return (
                  <article
                    key={`${msg.seq}-${msg.agent}`}
                    className="rounded-xl border border-line-hairline bg-surface-canvas p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-micro">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span className="font-mono text-ink-faint tabular-nums">#{msg.seq}</span>
                        <button
                          type="button"
                          onClick={() =>
                            senderMember?.conversationId
                              ? openMemberThread(senderMember)
                              : setAgentFilter(msg.agent.toLowerCase())
                          }
                          title={
                            senderMember?.conversationId
                              ? `Open @${msg.agent} thread`
                              : `Filter by @${msg.agent}`
                          }
                          className="font-mono font-semibold text-indigo-300 hover:text-indigo-200 hover:underline cursor-pointer"
                        >
                          @{msg.agent}
                        </button>
                        {msg.kind && (
                          <span className="px-1.5 py-0.2 rounded bg-surface-subtle border border-line-hairline text-[10px] uppercase tracking-wide text-ink-muted">
                            {msg.kind}
                          </span>
                        )}
                        {msg.mentions.slice(0, 4).map((target) => (
                          <span
                            key={target}
                            className="px-1.5 py-0.2 rounded bg-white/[0.04] text-[10.5px] font-mono text-ink-muted"
                          >
                            → @{target}
                          </span>
                        ))}
                      </div>
                      {msg.time && (
                        <span className="text-ink-faint tabular-nums shrink-0">{msg.time}</span>
                      )}
                    </div>
                    <div
                      className="sh-markdown sh-markdown-compact text-[13px] leading-relaxed"
                      onClick={handleMarkdownClick}
                      dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(msg.text) }}
                    />
                  </article>
                );
              })
            )}
          </div>
        </>
      )}
    </aside>
  );
};

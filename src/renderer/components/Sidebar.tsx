import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  Columns2,
  CornerDownRight,
  FolderPlus,
  GitBranch,
  HelpCircle,
  Clock3,
  Laptop,
  Loader2,
  WifiOff,
  ListFilter,
  MoreHorizontal,
  Pin,
  Search,
  SquarePen,
  Terminal,
  X,
} from 'lucide-react';
import type {
  BuiltinHarnessGroup,
  HarnessDetection,
  HarnessGroup,
  OrganizeAction,
  SessionFolder,
  SessionSearchHit,
  SidebarGroupBy,
  UnifiedSession,
  UsageSnapshot,
} from '../../shared/types';
import {
  Badge,
  Button,
  IconButton,
  Input,
  MenuDivider,
  MenuHeader,
  MenuItem,
  MenuSectionLabel,
  NavRow,
  PopoverSurface,
  SectionHeader,
  SegmentedControl,
  SidebarSkeleton,
  resolveHarnessOrbTone,
} from '../ui';
import { formatRelativeTime } from '../utils/format';

function formatLastSeen(ts: number): string {
  const rel = formatRelativeTime(ts);
  return rel === 'now' ? 'just now' : `${rel} ago`;
}
import {
  ACTIVITY_WINDOW_STOPS,
  applyManualGroupOrder,
  buildChildSessionsMap,
  canDropSessionIntoSection,
  filterSidebarSessions,
  flattenVisibleSessions,
  getAvailableSectionsForHarness,
  getGlobalPinnedSessions,
  groupSessionsForSidebar,
  isSingleHarnessFilter,
  loadChildExpandedOverrides,
  parseActivityWindowDays,
  partitionGroupsByActivityWindow,
  rankSearchResults,
  saveChildExpandedOverrides,
  shouldExpandChildThreads,
  SIDEBAR_SORT_OPTIONS,
  sortSidebarGroups,
  moveHarness,
  normalizeHarnessOrder,
  type ActivityWindowDays,
  type SidebarSortBy,
  type DragSectionTarget,
  type SidebarFilterTab,
  type TopGroup,
} from '../utils/sidebarGrouping';
import { prefetchSessionTranscript } from '../utils/transcriptCache';
import { useComposerDraft } from '../utils/composerDraftStore';
import type { DraftConversation } from './DraftSessionPane';
import { formatRowAge, sessionRowSubtitle } from '../utils/sessionRowText';
import { HarnessLogo } from './HarnessLogo';
import { PhoneAlertsToggle } from './PhoneAlertsButton';
import { SuperHarnessMark } from './SuperHarnessMark';
import { harnessUpdateNotice } from '../utils/harnessUpdates';
import { HarnessUsageHoverCard } from './HarnessUsageHoverCard';
import { SidebarContextMenu } from './SidebarContextMenu';
import { useSystemTitleBar } from './WindowCloseButton';
import { isHarnessAvailableToStart, isHarnessNeedsLogin } from '../../shared/harnessAvailability';

/** On macOS the window's close, minimise and zoom buttons sit over the top-left corner. */
const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);
/** Left padding of the top bar on macOS, so the logo sits just to the right of those buttons. */
const MAC_WINDOW_BUTTONS_INSET = 78;

export type { SidebarFilterTab };
type FilterTab = SidebarFilterTab;

interface Props {
  width: number;
  harnesses: HarnessDetection[];
  enabledHarnesses?: Partial<Record<Exclude<HarnessGroup, 'master'>, boolean>>;
  sessions: UnifiedSession[];
  draftConversations: DraftConversation[];
  usage: UsageSnapshot | null;
  folders: SessionFolder[];
  groupBy: SidebarGroupBy;
  activeSessionId: string;
  splitSessionId: string | null;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  loading?: boolean;
  refreshing: boolean;
  onSelectSession: (id: string) => void;
  onOpenInSplit: (id: string) => void;
  onNewSession: (activeFilter: SidebarFilterTab, opts?: { cwd?: string }) => void;
  onDiscardDraft: (draftId: string) => void;
  onOpenSettings: () => void;
  onRefresh: () => void;
  onChangeGroupBy: (g: SidebarGroupBy) => void;
  /** Saved harness order (gauge strip and All-view sections); see settings.harnessOrder. */
  harnessOrder?: HarnessGroup[];
  onChangeHarnessOrder?: (order: HarnessGroup[]) => void;
  /** Shared order of pinned chats (settings.pinnedOrder, synced with the phone). */
  pinnedOrderSetting?: string[];
  onChangePinnedOrder?: (order: string[]) => void;
  onOrganize: (actions: OrganizeAction[]) => void;
  onArchiveSession: (session: UnifiedSession, killTmux?: boolean) => void;
  onArchiveMany: (sessions: UnifiedSession[], killTmux?: boolean) => void;
  onForkSession?: (session: UnifiedSession) => void;
  /** Show each thread's summary line under its title (Settings → Workspace). */
  showListSummaries?: boolean;
  /** Mute phone alerts while I'm here: the phone switch in the top bar (absent without a phone). */
  phoneAlerts?: {
    muted: boolean;
    onChange: (next: boolean) => void;
  };
}

interface ContextMenuState {
  x: number;
  y: number;
  sessions: UnifiedSession[];
  sectionLabel?: string;
}

type DockHarnessId = Exclude<HarnessGroup, 'master'>;

const DOCK_HARNESS_LABELS: Record<DockHarnessId, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  muse: 'Muse',
  pi: 'Pi',
  opencode: 'OpenCode',
  grok: 'Grok',
  acp: 'ACP agents',
};

function isDockHarnessId(id: FilterTab): id is DockHarnessId {
  return (
    id === 'antigravity' ||
    id === 'codex' ||
    id === 'claude' ||
    id === 'muse' ||
    id === 'pi' ||
    id === 'opencode' ||
    id === 'grok'
  );
}

/** Small upright pin marking a chat pinned inside its harness (same glyph as the "Pin" menu items). */
const HarnessPinIcon: React.FC<{ className?: string }> = ({ className = 'w-3 h-3' }) => (
  <Pin aria-hidden="true" strokeWidth={2.25} className={`shrink-0 ${className}`} />
);

type ReorderPlacement = 'before' | 'after';

interface ReorderDragState {
  draggedId: string;
  overId: string | null;
  placement: ReorderPlacement;
}

function moveIdToPlacement(
  ids: string[],
  draggedId: string,
  targetId: string,
  placement: ReorderPlacement
): string[] {
  if (draggedId === targetId) return ids;
  const fromIdx = ids.indexOf(draggedId);
  const toIdx = ids.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1) return ids;
  const next = ids.filter((id) => id !== draggedId);
  const targetIdx = next.indexOf(targetId);
  const insertAt = placement === 'before' ? targetIdx : targetIdx + 1;
  next.splice(insertAt, 0, draggedId);
  return next;
}

/** Crisp horizontal insertion bar rendered between sibling rows/sections while dragging to reorder. */
const DropInsertionLine: React.FC<{ placement: ReorderPlacement; className?: string }> = ({
  placement,
  className = '',
}) => (
  <div
    aria-hidden="true"
    className={`pointer-events-none absolute left-1.5 right-1.5 z-30 flex items-center ${
      placement === 'before' ? '-top-[3px]' : '-bottom-[3px]'
    } ${className}`}
  >
    <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 shrink-0 shadow-[0_0_6px_rgba(129,140,248,0.85)]" />
    <span className="h-[2px] flex-1 rounded-full bg-indigo-400 shadow-[0_0_6px_rgba(129,140,248,0.65)]" />
  </div>
);

interface SessionRowApi {
  openMenu: (s: UnifiedSession, x: number, y: number) => void;
  pointerDown: (s: UnifiedSession, e: React.PointerEvent) => void;
  click: (s: UnifiedSession, e: React.MouseEvent) => void;
  hoverStart: (s: UnifiedSession) => void;
  hoverEnd: () => void;
  toggleChildren: (parentId: string, currentlyExpanded: boolean) => void;
  archive: (s: UnifiedSession) => void;
}

interface SessionRowProps {
  session: UnifiedSession;
  showLogo: boolean;
  showPin: boolean;
  isChild?: boolean;
  childCount?: number;
  childrenExpanded?: boolean;
  hasRunningChild?: boolean;
  isPrimary: boolean;
  isSplit: boolean;
  isMultiSelected: boolean;
  isBeingDragged: boolean;
  workingTone: ReturnType<typeof resolveHarnessOrbTone>;
  apiRef: React.MutableRefObject<SessionRowApi>;
  /** Show the summary (or latest message) line under the title, as on iPhone. */
  showSummary?: boolean;
  /** Full-text search match details when the sidebar search box is active. */
  searchHit?: SessionSearchHit;
  /** Changes once a minute so the relative times ("5m ago") stay current. */
  minuteTick?: number;
}

/**
 * Renders a plain-text search snippet containing `\u0001` / `\u0002` highlight
 * markers into React nodes without touching `innerHTML`.
 */
function renderSearchSnippet(snippet: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor < snippet.length) {
    const start = snippet.indexOf('\u0001', cursor);
    if (start === -1) {
      parts.push(snippet.slice(cursor));
      break;
    }
    if (start > cursor) parts.push(snippet.slice(cursor, start));
    const end = snippet.indexOf('\u0002', start + 1);
    if (end === -1) {
      parts.push(snippet.slice(start + 1));
      break;
    }
    const term = snippet.slice(start + 1, end);
    parts.push(
      <span
        key={key++}
        className="text-ink-primary font-medium bg-indigo-500/20 rounded-[3px] px-0.5"
      >
        {term}
      </span>
    );
    cursor = end + 1;
  }
  return parts;
}

/** An unsent-draft row whose title follows the draft's text; typing re-renders only this row. */
function DraftNavRow({
  draftId,
  ...rest
}: { draftId: string } & Omit<React.ComponentProps<typeof NavRow>, 'title'>) {
  const text = useComposerDraft(draftId).text;
  return <NavRow {...rest} title={text.trim().slice(0, 60) || 'New Conversation'} />;
}

/**
 * One sidebar conversation row. Memoized on plain props (the session object
 * is kept identical across IPC updates when unchanged), so background
 * refreshes, hover cards and menus re-render only the rows that changed.
 */
const SessionRow = React.memo(function SessionRow({
  session: s,
  showLogo,
  showPin,
  isChild = false,
  childCount = 0,
  childrenExpanded = false,
  hasRunningChild = false,
  isPrimary,
  isSplit,
  isMultiSelected,
  isBeingDragged,
  workingTone,
  apiRef,
  showSummary = false,
  searchHit,
}: SessionRowProps) {
  const showInlinePin = !isChild && showPin && showLogo;
  const leadingIcon = isChild ? (
    <CornerDownRight className="w-3 h-3 text-ink-faint shrink-0" />
  ) : showLogo ? (
    <HarnessLogo harness={s.harness} size={15} />
  ) : showPin ? (
    <HarnessPinIcon className="w-3 h-3 text-ink-muted" />
  ) : undefined;
  const titleBadge = showInlinePin ? (
    <span title="Pinned in harness" className="text-ink-muted">
      <HarnessPinIcon className="w-3 h-3" />
    </span>
  ) : undefined;
  const childToggleBadge =
    !isChild && childCount > 0 ? (
      <button
        type="button"
        aria-label={
          childrenExpanded
            ? `Collapse ${childCount} child thread${childCount === 1 ? '' : 's'}`
            : `Expand ${childCount} child thread${childCount === 1 ? '' : 's'}`
        }
        aria-expanded={childrenExpanded}
        title={
          childrenExpanded
            ? `Hide ${childCount} child thread${childCount === 1 ? '' : 's'}`
            : `Show ${childCount} child thread${childCount === 1 ? '' : 's'}`
        }
        onClick={(e) => {
          e.stopPropagation();
          apiRef.current.toggleChildren(s.id, childrenExpanded);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        className="inline-flex cursor-pointer focus:outline-none focus-visible:shadow-none"
      >
        <Badge
          size="xs"
          mono
          icon={<GitBranch className="w-2.5 h-2.5 shrink-0" />}
          className={
            childrenExpanded
              ? 'bg-surface-hover text-ink-secondary hover:text-ink-primary transition-colors'
              : 'bg-surface-raised text-ink-muted hover:bg-surface-hover hover:text-ink-primary transition-colors'
          }
        >
          <span className={!childrenExpanded && hasRunningChild ? 'sh-nav-title-shimmer' : undefined}>
            {childCount}
          </span>
        </Badge>
      </button>
    ) : undefined;
  const isWorking = s.status === 'running';
  // The turn ended but a background command or agent still runs: a clock, not the shimmer.
  const backgroundOnly = !isWorking && (s.backgroundTasks ?? 0) > 0;
  const sub = !searchHit?.snippet && showSummary ? sessionRowSubtitle(s) : null;

  return (
    <NavRow
      data-session-id={s.id}
      data-child-session={isChild ? 'true' : undefined}
      aria-current={isPrimary ? 'page' : undefined}
      icon={leadingIcon}
      unread={Boolean(s.unread)}
      title={s.title}
      tooltip={
        searchHit?.snippet
          ? `${s.title}\n${searchHit.snippet.replace(/[\u0001\u0002]/g, '')}`
          : s.summary
            ? `${s.title}\n${s.summary.replace(/^Done:\s*/i, '✓ ')}`
            : s.lastUserText
              ? `${s.title}\n${s.lastUserText}`
              : s.title
      }
      titleBadge={titleBadge}
      trailingBadge={childToggleBadge}
      active={isPrimary}
      secondaryActive={isSplit}
      selected={isMultiSelected}
      working={isWorking}
      workingTone={workingTone}
      className={isBeingDragged ? 'opacity-45' : undefined}
      onPointerDown={(e) => apiRef.current.pointerDown(s, e)}
      subtitle={
        searchHit?.snippet ? (
          <>
            {searchHit.snippetRole === 'user' && (
              <span className="text-ink-muted mr-1">You:</span>
            )}
            {renderSearchSnippet(searchHit.snippet)}
          </>
        ) : sub ? (
          <>
            {sub.done && '✓ '}
            {sub.text}
          </>
        ) : undefined
      }
      meta={(() => {
        const waitingInput = s.status === 'waiting_input' && !isWorking;
        if (!waitingInput && !s.hostAddress && !backgroundOnly && !(s.updatedAt && !isWorking)) {
          return undefined;
        }
        return (
          <>
            {waitingInput ? (
              <span
                className="text-amber-400"
                title="Waiting for your input"
                data-waiting-input="true"
              >
                <HelpCircle className="w-3.5 h-3.5" />
              </span>
            ) : backgroundOnly ? (
              <span
                className="text-ink-muted"
                title={`${s.backgroundTasks} background task${s.backgroundTasks === 1 ? '' : 's'} running`}
              >
                <Clock3 className="w-3.5 h-3.5" />
              </span>
            ) : s.updatedAt && !isWorking ? (
              <span
                className="text-[11.5px] tabular-nums text-ink-faint"
                title={`Updated ${new Date(s.updatedAt).toLocaleString()}`}
              >
                {formatRowAge(s.updatedAt)}
              </span>
            ) : null}
            {s.hostAddress ? (
              s.hostOffline ? (
                <span
                  title={`${s.hostLabel || s.hostAddress} (${s.hostAddress}) is offline${
                    s.hostLastSeenAt ? `, last seen ${formatLastSeen(s.hostLastSeenAt)}` : ''
                  }`}
                  className="text-ink-faint"
                >
                  <WifiOff className="w-3.5 h-3.5" />
                </span>
              ) : (
                <span
                  title={`Running on ${s.hostLabel || s.hostAddress} (${s.hostAddress})`}
                  className="text-ink-muted"
                >
                  <Laptop className="w-3.5 h-3.5" />
                </span>
              )
            ) : null}
          </>
        );
      })()}
      hoverActions={
        <div className="inline-flex items-center gap-0.5">
          {isChild && (
            <IconButton
              size="xs"
              label={`Close ${s.title}`}
              title="Close sub-thread"
              onClick={(e) => {
                e.stopPropagation();
                apiRef.current.archive(s);
              }}
            >
              <X className="w-3.5 h-3.5" />
            </IconButton>
          )}
          <IconButton
            size="xs"
            label="Conversation actions"
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              apiRef.current.openMenu(s, rect.right - 220, rect.bottom + 4);
            }}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </IconButton>
        </div>
      }
      onClick={(e) => apiRef.current.click(s, e)}
      onMouseEnter={() => apiRef.current.hoverStart(s)}
      onMouseLeave={() => apiRef.current.hoverEnd()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        apiRef.current.openMenu(s, e.clientX, e.clientY);
      }}
    />
  );
});

const PINNED_ORDER_STORAGE_KEY = 'sh:pinnedOrder:v1';
/** Drop-target id of the pinned strip (any chat dropped there is pinned at the drop position). */
const PIN_DROP_ID = '__pinned__';
const SECTION_ORDER_STORAGE_KEY = 'sh:sectionOrder:v1';

function loadStringArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function loadSectionOrderMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(SECTION_ORDER_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function resolveGroupCwd(items: UnifiedSession[], isUngrouped = false): string | undefined {
  if (isUngrouped || items.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.cwd) counts.set(item.cwd, (counts.get(item.cwd) ?? 0) + 1);
  }
  let bestCwd: string | undefined;
  let bestCount = 0;
  for (const [cwd, count] of counts.entries()) {
    if (count > bestCount) {
      bestCwd = cwd;
      bestCount = count;
    }
  }
  return bestCwd;
}

/** Keeps "All" first and puts harness gauges in lxe's saved order. With `shown`, drops the rest. */
function orderGaugeItems<T extends { id: string }>(
  items: T[],
  order?: readonly string[] | null,
  shown?: ReadonlySet<string>
): T[] {
  const rank = new Map(normalizeHarnessOrder(order).map((h, i) => [h as string, i]));
  return items
    .filter((item) => !shown || shown.has(item.id))
    .sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
}

export const Sidebar: React.FC<Props> = React.memo(({
  width,
  harnesses,
  enabledHarnesses,
  sessions,
  draftConversations,
  usage,
  folders,
  groupBy,
  activeSessionId,
  splitSessionId,
  searchInputRef,
  loading = false,
  onSelectSession,
  onOpenInSplit,
  onNewSession,
  onDiscardDraft,
  onOpenSettings,
  onChangeGroupBy,
  harnessOrder,
  onChangeHarnessOrder,
  pinnedOrderSetting,
  onChangePinnedOrder,
  onOrganize,
  onArchiveSession,
  onArchiveMany,
  onForkSession,
  phoneAlerts,
  showListSummaries = false,
}) => {
  // Re-render rows once a minute so "5m ago" stays current.
  const [minuteTick, setMinuteTick] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const id = window.setInterval(() => setMinuteTick(Math.floor(Date.now() / 60_000)), 15_000);
    return () => window.clearInterval(id);
  }, []);
  const [query, setQuery] = useState('');
  const [searchHitsById, setSearchHitsById] = useState<Map<string, SessionSearchHit>>(
    () => new Map()
  );
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchIndexingProgress, setSearchIndexingProgress] = useState<{
    indexing: boolean;
    indexedCount: number;
    totalCount: number;
  } | null>(null);
  const searchSeqRef = useRef(0);

  const trimmedQuery = query.trim();

  // Fast full-text search backed by the main-process SQLite FTS5 index.
  // Metadata matches filter synchronously on every keystroke; full-text hits and
  // highlighted message snippets merge in within ~80ms (and auto-refresh if the
  // initial background index is still catching up).
  useEffect(() => {
    const reqId = ++searchSeqRef.current;
    if (!trimmedQuery) {
      setSearchHitsById((prev) => (prev.size === 0 ? prev : new Map()));
      setSearchBusy(false);
      setSearchIndexingProgress(null);
      return;
    }

    const searchFn = window.superHarness?.searchSessions;
    if (typeof searchFn !== 'function') return;

    let cancelled = false;
    let pollTimer: number | null = null;
    setSearchBusy(true);

    const runSearch = async () => {
      try {
        const res = await searchFn(trimmedQuery, { limit: 150 });
        if (cancelled || reqId !== searchSeqRef.current) return;
        const map = new Map<string, SessionSearchHit>();
        for (const hit of res.hits) {
          map.set(hit.sessionId, hit);
        }
        setSearchHitsById(map);
        setSearchBusy(false);
        setSearchIndexingProgress(
          res.indexing
            ? { indexing: true, indexedCount: res.indexedCount, totalCount: res.totalCount }
            : null
        );
        if (res.indexing) {
          pollTimer = window.setTimeout(() => {
            if (!cancelled && reqId === searchSeqRef.current) {
              void runSearch();
            }
          }, 800);
        }
      } catch {
        if (!cancelled && reqId === searchSeqRef.current) {
          setSearchBusy(false);
          setSearchIndexingProgress(null);
        }
      }
    };

    const debounceTimer = window.setTimeout(() => {
      void runSearch();
    }, 80);

    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [trimmedQuery]);

  const fullTextMatchIds = useMemo(
    () => (trimmedQuery && searchHitsById.size > 0 ? new Set(searchHitsById.keys()) : undefined),
    [trimmedQuery, searchHitsById]
  );
  const [filter, setFilter] = useState<FilterTab>(() => {
    try {
      const saved = localStorage.getItem('sh:sidebarFilter') as FilterTab | null;
      if (saved && ['all', 'live', 'codex', 'claude', 'tmux', 'antigravity', 'muse', 'pi', 'opencode', 'grok'].includes(saved)) {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'all';
  });
  const [maxInactiveDays, setMaxInactiveDays] = useState<ActivityWindowDays>(() => {
    try {
      return parseActivityWindowDays(localStorage.getItem('sh:sidebarMaxInactiveDays'));
    } catch {
      return null;
    }
  });

  // The gauge bar shows only harnesses that can be used here: installed on this machine and
  // enabled in Settings (a disabled harness is reported as not installed). A harness that is
  // not installed locally but still has sessions, such as remote ones, stays. Until the first
  // detection arrives, every harness shows, so the bar does not fill in piece by piece.
  const shownHarnesses = useMemo(() => {
    const all: HarnessGroup[] = ['antigravity', 'codex', 'claude', 'muse', 'pi', 'opencode', 'grok'];
    if (harnesses.length === 0) return new Set(all);
    const withSessions = new Set(sessions.map((session) => session.harnessGroup));
    return new Set(
      all.filter((id) => {
        const detection = harnesses.find((h) => h.id === id);
        return Boolean(detection?.installed) || withSessions.has(id);
      })
    );
  }, [harnesses, sessions]);

  // If the selected harness leaves the bar, show every harness again.
  useEffect(() => {
    if (filter !== 'all' && filter !== 'live' && filter !== 'tmux' && !shownHarnesses.has(filter as HarnessGroup)) {
      setFilter('all');
    }
  }, [filter, shownHarnesses]);
  const [sortBy, setSortBy] = useState<SidebarSortBy>(() => {
    try {
      const saved = localStorage.getItem('sh:sidebarSort') as SidebarSortBy | null;
      if (saved && SIDEBAR_SORT_OPTIONS.some(([v]) => v === saved)) return saved;
    } catch {
      // ignore
    }
    return 'native';
  });
  useEffect(() => {
    try {
      localStorage.setItem('sh:sidebarSort', sortBy);
    } catch {
      // ignore
    }
  }, [sortBy]);
  const [showFilterMenu, setShowFilterMenu] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem('sh:sidebarCollapsed');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, boolean>;
      }
    } catch {
      // ignore
    }
    return {};
  });
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [childExpandedOverrides, setChildExpandedOverrides] = useState<Record<string, boolean>>(() =>
    loadChildExpandedOverrides()
  );
  const [expandedOlderSections, setExpandedOlderSections] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedOlderSections({});
  }, [maxInactiveDays]);

  // Persist sidebar collapse state and active harness tab across restarts
  useEffect(() => {
    try {
      localStorage.setItem('sh:sidebarCollapsed', JSON.stringify(collapsed));
    } catch {
      // ignore
    }
  }, [collapsed]);

  useEffect(() => {
    saveChildExpandedOverrides(childExpandedOverrides);
  }, [childExpandedOverrides]);

  useEffect(() => {
    try {
      localStorage.setItem('sh:sidebarFilter', filter);
    } catch {
      // ignore
    }
  }, [filter]);

  useEffect(() => {
    try {
      if (maxInactiveDays === null) {
        localStorage.removeItem('sh:sidebarMaxInactiveDays');
      } else {
        localStorage.setItem('sh:sidebarMaxInactiveDays', String(maxInactiveDays));
      }
    } catch {
      // ignore
    }
  }, [maxInactiveDays]);
  const [newFolderName, setNewFolderName] = useState('');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [harnessCtxMenu, setHarnessCtxMenu] = useState<{
    harness: DockHarnessId;
    x: number;
    y: number;
  } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [activeDrag, setActiveDrag] = useState<{
    sessions: UnifiedSession[];
    harnessGroup: HarnessGroup;
    x: number;
    y: number;
    overTargetId: string | null;
    overValid: boolean;
    overLabel: string | null;
  } | null>(null);
  const activeDragRef = useRef<typeof activeDrag>(null);
  activeDragRef.current = activeDrag;
  const pendingDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    sessions: UnifiedSession[];
    harnessGroup: HarnessGroup;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const onOrganizeRef = useRef(onOrganize);
  onOrganizeRef.current = onOrganize;
  const [hoveredUsage, setHoveredUsage] = useState<{
    target: BuiltinHarnessGroup | 'all';
    rect: { left: number; top: number; bottom: number; width: number };
  } | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const prefetchTimerRef = useRef<number | null>(null);
  const filterTriggerRef = useRef<HTMLSpanElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const didRevealInitialRef = useRef(false);
  const overlayThumbRef = useRef<HTMLDivElement | null>(null);
  const overlayScrollTimerRef = useRef<number | null>(null);
  const [sidebarThumbDragging, setSidebarThumbDragging] = useState(false);

  // Manual ordering for global pinned chats (never auto-reordered on activity)
  const [pinnedOrder, setPinnedOrder] = useState<string[]>(() =>
    pinnedOrderSetting && pinnedOrderSetting.length > 0
      ? pinnedOrderSetting
      : loadStringArray(PINNED_ORDER_STORAGE_KEY)
  );
  const onChangePinnedOrderRef = useRef(onChangePinnedOrder);
  onChangePinnedOrderRef.current = onChangePinnedOrder;
  // The shared setting is the source of truth: follow it when the phone (or another window) changes it.
  const pinnedOrderSettingKey = (pinnedOrderSetting ?? []).join('\n');
  useEffect(() => {
    if (!pinnedOrderSetting || pinnedOrderSetting.length === 0) return;
    setPinnedOrder((prev) => (prev.join('\n') === pinnedOrderSettingKey ? prev : pinnedOrderSetting));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinnedOrderSettingKey]);
  // One-time migration: a desktop-only order saved before the setting existed is published once.
  useEffect(() => {
    if ((!pinnedOrderSetting || pinnedOrderSetting.length === 0) && pinnedOrder.length > 0) {
      onChangePinnedOrderRef.current?.(pinnedOrder);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const commitPinnedOrder = (next: string[]) => {
    setPinnedOrder(next);
    onChangePinnedOrderRef.current?.(next);
  };
  // Where a chat dragged from the list would land among the pinned chats.
  const [pinDropSlot, setPinDropSlot] = useState<{ overId: string; placement: ReorderPlacement } | null>(
    null
  );
  const pinSlotAtRef = useRef<(y: number) => { overId: string; placement: ReorderPlacement } | null>(
    () => null
  );
  const pinDropCommitRef = useRef<
    (ids: string[], slot: { overId: string; placement: ReorderPlacement } | null) => void
  >(() => {});
  const [pinDrag, setPinDrag] = useState<ReorderDragState | null>(null);
  const suppressPinClickRef = useRef(false);

  // Manual ordering for draggable sidebar sections/folders
  const [sectionOrderMap, setSectionOrderMap] = useState<Record<string, string[]>>(() =>
    loadSectionOrderMap()
  );
  const [sectionDrag, setSectionDrag] = useState<ReorderDragState | null>(null);
  const suppressSectionToggleRef = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem(PINNED_ORDER_STORAGE_KEY, JSON.stringify(pinnedOrder));
    } catch {
      // ignore
    }
  }, [pinnedOrder]);

  useEffect(() => {
    try {
      localStorage.setItem(SECTION_ORDER_STORAGE_KEY, JSON.stringify(sectionOrderMap));
    } catch {
      // ignore
    }
  }, [sectionOrderMap]);

  const handleOverlayThumbPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (!el || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startScrollTop = el.scrollTop;
    const { scrollHeight, clientHeight } = el;
    const overflow = scrollHeight - clientHeight;
    if (overflow <= 0) return;
    const trackPad = 4;
    const trackH = Math.max(1, clientHeight - trackPad * 2);
    const thumbH = Math.max(28, (clientHeight / scrollHeight) * trackH);
    const maxTop = Math.max(1, trackH - thumbH);

    setSidebarThumbDragging(true);
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const deltaY = ev.clientY - startY;
      el.scrollTop = Math.max(0, Math.min(overflow, startScrollTop + (deltaY / maxTop) * overflow));
    };
    const onUp = () => {
      setSidebarThumbDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const rowApiRef = useRef<SessionRowApi>(null as unknown as SessionRowApi);

  const scheduleHoverPrefetch = (sessionId: string) => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
    }
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null;
      prefetchSessionTranscript(sessionId);
    }, 75);
  };

  const cancelHoverPrefetch = () => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (prefetchTimerRef.current !== null) {
        window.clearTimeout(prefetchTimerRef.current);
      }
      if (overlayScrollTimerRef.current !== null) {
        window.clearTimeout(overlayScrollTimerRef.current);
      }
    };
  }, []);

  // Sync floating overlay scrollbar thumb directly via DOM (zero re-renders on scroll)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const syncThumb = () => {
      const thumb = overlayThumbRef.current;
      if (!thumb) return;
      const { scrollTop, scrollHeight, clientHeight } = el;
      const overflow = scrollHeight - clientHeight;
      if (overflow <= 2) {
        thumb.style.display = 'none';
        return;
      }
      thumb.style.display = 'flex';
      const trackPad = 4;
      const trackH = Math.max(0, clientHeight - trackPad * 2);
      const thumbH = Math.max(28, (clientHeight / scrollHeight) * trackH);
      const maxTop = Math.max(0, trackH - thumbH);
      const thumbTop = trackPad + (scrollTop / overflow) * maxTop;
      thumb.style.height = `${thumbH}px`;
      thumb.style.transform = `translateY(${thumbTop}px)`;
    };
    // Shows the thumb while scrolling via a data attribute, so scrolling never re-renders the sidebar.
    const onScroll = () => {
      syncThumb();
      const thumb = overlayThumbRef.current;
      if (thumb && thumb.dataset.scrolling !== 'true') thumb.dataset.scrolling = 'true';
      if (overlayScrollTimerRef.current !== null) {
        window.clearTimeout(overlayScrollTimerRef.current);
      }
      overlayScrollTimerRef.current = window.setTimeout(() => {
        overlayScrollTimerRef.current = null;
        if (overlayThumbRef.current) delete overlayThumbRef.current.dataset.scrolling;
      }, 700);
    };
    syncThumb();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(syncThumb);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, [sessions.length, collapsed, filter, groupBy, query]);

  const openUsageHover = (
    target: HarnessGroup | 'all',
    el: HTMLElement
  ) => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    // ACP agents have no usage gauge.
    if (target === 'acp') return;
    const r = el.getBoundingClientRect();
    setHoveredUsage({
      target,
      rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width },
    });
  };

  const scheduleCloseUsageHover = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredUsage(null);
      hoverCloseTimerRef.current = null;
    }, 150);
  };

  const cancelCloseUsageHover = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const dismissUsageHover = () => {
    cancelCloseUsageHover();
    setHoveredUsage(null);
  };

  // Close context menu on outside click; Escape clears menu or multi-selection
  useEffect(() => {
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (ctxMenu) setCtxMenu(null);
        else if (selectedIds.size > 0) setSelectedIds(new Set());
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu, selectedIds.size]);

  const masterSession = useMemo(
    () => sessions.find((s) => s.harness === 'master'),
    [sessions]
  );

  // Track which harnesses currently have at least one running thread (including subagents)
  const workingByHarness = useMemo(() => {
    const map: Record<HarnessGroup, boolean> = {
      antigravity: false,
      codex: false,
      claude: false,
      muse: false,
      pi: false,
      opencode: false,
      grok: false,
      acp: false,
    };
    for (const s of sessions) {
      if (s.harnessGroup !== 'master' && s.status === 'running') {
        map[s.harnessGroup] = true;
      }
    }
    return map;
  }, [sessions]);

  // Exclude nested subagents from top-level sidebar rows, and map them beneath their parent thread
  const workerSessions = useMemo(
    () => sessions.filter((s) => s.harness !== 'master' && !s.isSubagent),
    [sessions]
  );
  const childrenByParentId = useMemo(
    () => buildChildSessionsMap(sessions),
    [sessions]
  );

  // Debounce recency-driven order changes (2.5s settle, 5s maxWait) so active sessions
  // don't ping-pong back and forth on every poll while still reflecting live status/unread instantly.
  const committedUpdatedAtRef = useRef<Map<string, number>>(new Map());
  const reorderDebounceTimerRef = useRef<number | null>(null);
  const reorderMaxWaitTimerRef = useRef<number | null>(null);
  const [orderTick, setOrderTick] = useState(0);

  useEffect(() => {
    const committed = committedUpdatedAtRef.current;
    let hasTimestampDrift = false;
    const activeIds = new Set<string>();

    for (const s of workerSessions) {
      activeIds.add(s.id);
      const prev = committed.get(s.id);
      if (prev === undefined) {
        // Brand-new session: position immediately
        committed.set(s.id, s.updatedAt);
      } else if (prev !== s.updatedAt) {
        hasTimestampDrift = true;
      }
    }
    for (const id of committed.keys()) {
      if (!activeIds.has(id)) committed.delete(id);
    }

    if (!hasTimestampDrift) return;

    const flushOrder = () => {
      if (reorderDebounceTimerRef.current !== null) {
        window.clearTimeout(reorderDebounceTimerRef.current);
        reorderDebounceTimerRef.current = null;
      }
      if (reorderMaxWaitTimerRef.current !== null) {
        window.clearTimeout(reorderMaxWaitTimerRef.current);
        reorderMaxWaitTimerRef.current = null;
      }
      for (const s of workerSessions) {
        committed.set(s.id, s.updatedAt);
      }
      setOrderTick((t) => t + 1);
    };

    if (reorderDebounceTimerRef.current !== null) {
      window.clearTimeout(reorderDebounceTimerRef.current);
    }
    reorderDebounceTimerRef.current = window.setTimeout(flushOrder, 2500);
    if (reorderMaxWaitTimerRef.current === null) {
      reorderMaxWaitTimerRef.current = window.setTimeout(flushOrder, 5000);
    }
  }, [workerSessions]);

  useEffect(() => {
    return () => {
      if (reorderDebounceTimerRef.current !== null) {
        window.clearTimeout(reorderDebounceTimerRef.current);
      }
      if (reorderMaxWaitTimerRef.current !== null) {
        window.clearTimeout(reorderMaxWaitTimerRef.current);
      }
    };
  }, []);

  const stabilizedWorkerSessions = useMemo(() => {
    const committed = committedUpdatedAtRef.current;
    return workerSessions.map((s) => {
      const stableUpdatedAt = committed.get(s.id);
      if (stableUpdatedAt === undefined || stableUpdatedAt === s.updatedAt) return s;
      return { ...s, updatedAt: stableUpdatedAt };
    });
  }, [workerSessions, orderTick]);

  // Global Superharness top-pinned chats across ALL harnesses (strict manual order; filtered by search query)
  const allGlobalPinned = useMemo(
    () => getGlobalPinnedSessions(stabilizedWorkerSessions, pinnedOrder),
    [stabilizedWorkerSessions, pinnedOrder]
  );

  // Seed pinnedOrder lazily whenever newly pinned chats appear so order stays frozen
  useEffect(() => {
    if (allGlobalPinned.length === 0) return;
    const currentIds = allGlobalPinned.map((s) => s.id);
    setPinnedOrder((prev) => {
      const prevSet = new Set(prev);
      const missing = currentIds.filter((id) => !prevSet.has(id));
      if (missing.length === 0) return prev;
      return [...prev, ...missing];
    });
  }, [allGlobalPinned]);

  // While searching, pinned chats rank in the results list with everything else.
  const globalPinnedSessions = useMemo(
    () => (trimmedQuery ? [] : allGlobalPinned),
    [allGlobalPinned, trimmedQuery]
  );

  const filtered = useMemo(
    () =>
      filterSidebarSessions(
        stabilizedWorkerSessions,
        filter,
        query,
        childrenByParentId,
        null,
        Date.now(),
        fullTextMatchIds
      ),
    [stabilizedWorkerSessions, filter, query, childrenByParentId, fullTextMatchIds]
  );

  const sectionOrderContextKey = `${groupBy}|${filter}`;
  const topGroups = useMemo((): TopGroup[] => {
    if (trimmedQuery) {
      // Search results are one flat list in relevance order, not the usual sections.
      const ranked = rankSearchResults(filtered, searchHitsById, childrenByParentId);
      return ranked.length > 0
        ? [{ id: 'search-results', label: 'Results', headless: true, items: ranked }]
        : [];
    }
    const sorted = sortSidebarGroups(
      groupSessionsForSidebar(filtered, groupBy, folders, filter, harnessOrder),
      sortBy
    );
    // Custom folders use `folders` array order (persisted via reorder_folders); harness separators use harnessOrder
    const isHarnessView = sorted.some((g) => Boolean(g.harnessLogo));
    const ordered =
      groupBy === 'folders' || isHarnessView
        ? sorted
        : applyManualGroupOrder(sorted, sectionOrderMap[sectionOrderContextKey]);
    return partitionGroupsByActivityWindow(
      ordered,
      trimmedQuery ? null : maxInactiveDays,
      childrenByParentId,
      expandedOlderSections
    );
  }, [
    filtered,
    groupBy,
    folders,
    filter,
    harnessOrder,
    sortBy,
    sectionOrderMap,
    sectionOrderContextKey,
    trimmedQuery,
    searchHitsById,
    maxInactiveDays,
    childrenByParentId,
    expandedOlderSections,
    minuteTick,
  ]);

  const findInsertionSlot = (
    selector: string,
    attr: string,
    y: number,
    orderedIds: string[],
    draggedId: string
  ): { overId: string | null; placement: ReorderPlacement } => {
    const nodes = asideRef.current?.querySelectorAll<HTMLElement>(selector);
    if (!nodes || nodes.length === 0) return { overId: null, placement: 'before' };
    const items: Array<{ id: string; rect: DOMRect }> = [];
    for (const el of nodes) {
      const id = el.getAttribute(attr);
      if (id) items.push({ id, rect: el.getBoundingClientRect() });
    }
    if (items.length === 0) return { overId: null, placement: 'before' };

    let targetId = items[items.length - 1].id;
    let placement: ReorderPlacement = 'after';
    for (const item of items) {
      const mid = (item.rect.top + item.rect.bottom) / 2;
      if (y < mid) {
        targetId = item.id;
        placement = 'before';
        break;
      }
    }

    // Suppress the bar if dropping here wouldn't change the item's position
    const nextOrder = moveIdToPlacement(orderedIds, draggedId, targetId, placement);
    if (nextOrder.join(',') === orderedIds.join(',')) {
      return { overId: null, placement };
    }
    return { overId: targetId, placement };
  };

  pinSlotAtRef.current = (y: number) => {
    const nodes = asideRef.current?.querySelectorAll<HTMLElement>('[data-global-pin-id]');
    if (!nodes || nodes.length === 0) return null;
    let last: { overId: string; placement: ReorderPlacement } | null = null;
    for (const el of nodes) {
      const id = el.getAttribute('data-global-pin-id');
      if (!id) continue;
      const r = el.getBoundingClientRect();
      if (y < (r.top + r.bottom) / 2) return { overId: id, placement: 'before' };
      last = { overId: id, placement: 'after' };
    }
    return last;
  };
  pinDropCommitRef.current = (ids, slot) => {
    if (ids.length === 0) return;
    let order = allGlobalPinned.map((s) => s.id).filter((id) => !ids.includes(id));
    let at = order.length;
    if (slot) {
      const idx = order.indexOf(slot.overId);
      if (idx >= 0) at = slot.placement === 'before' ? idx : idx + 1;
    }
    order = [...order.slice(0, at), ...ids, ...order.slice(at)];
    commitPinnedOrder(order);
  };

  const startPinnedRowDrag = (e: React.PointerEvent<HTMLElement>, sessionId: string) => {
    if (e.button !== 0 || query.trim()) return;
    if ((e.target as HTMLElement | null)?.closest('button, input, textarea')) return;
    const startY = e.clientY;
    const startX = e.clientX;
    const baseOrder = allGlobalPinned.map((s) => s.id);
    let active = false;
    let currentOver: string | null = null;
    let currentPlacement: ReorderPlacement = 'before';

    const onMove = (ev: PointerEvent) => {
      if (ev.buttons === 0) {
        finish(false);
        return;
      }
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        active = true;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'grabbing';
        setPinDrag({ draggedId: sessionId, overId: null, placement: 'before' });
      }
      const slot = findInsertionSlot('[data-global-pin-id]', 'data-global-pin-id', ev.clientY, baseOrder, sessionId);
      if (slot.overId !== currentOver || slot.placement !== currentPlacement) {
        currentOver = slot.overId;
        currentPlacement = slot.placement;
        setPinDrag({ draggedId: sessionId, overId: slot.overId, placement: slot.placement });
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('keydown', onKeyDown);
      if (active) {
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        suppressPinClickRef.current = true;
        window.setTimeout(() => {
          suppressPinClickRef.current = false;
        }, 0);
        if (commit && currentOver) {
          commitPinnedOrder(moveIdToPlacement(baseOrder, sessionId, currentOver, currentPlacement));
        }
      }
      setPinDrag(null);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') finish(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    window.addEventListener('keydown', onKeyDown);
  };

  const startSectionHeaderDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    sectionId: string,
    isCustomFolder: boolean
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('button[aria-label^="New "]')) return;
    const startY = e.clientY;
    const startX = e.clientX;
    const baseOrder = isCustomFolder
      ? folders.map((f) => f.id)
      : topGroups.filter((g) => !g.headless).map((g) => g.id);
    let active = false;
    let currentOver: string | null = null;
    let currentPlacement: ReorderPlacement = 'before';

    const onMove = (ev: PointerEvent) => {
      if (ev.buttons === 0) {
        finish(false);
        return;
      }
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        active = true;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'grabbing';
        setSectionDrag({ draggedId: sectionId, overId: null, placement: 'before' });
      }
      const slot = findInsertionSlot(
        '[data-reorder-group-id]',
        'data-reorder-group-id',
        ev.clientY,
        baseOrder,
        sectionId
      );
      if (slot.overId !== currentOver || slot.placement !== currentPlacement) {
        currentOver = slot.overId;
        currentPlacement = slot.placement;
        setSectionDrag({ draggedId: sectionId, overId: slot.overId, placement: slot.placement });
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('keydown', onKeyDown);
      if (active) {
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        suppressSectionToggleRef.current = true;
        window.setTimeout(() => {
          suppressSectionToggleRef.current = false;
        }, 0);
        if (commit && currentOver) {
          const nextIds = moveIdToPlacement(baseOrder, sectionId, currentOver, currentPlacement);
          if (nextIds.join(',') !== baseOrder.join(',')) {
            if (isCustomFolder) {
              onOrganizeRef.current([{ type: 'reorder_folders', folderIds: nextIds }]);
            } else {
              setSectionOrderMap((prev) => ({ ...prev, [sectionOrderContextKey]: nextIds }));
            }
          }
        }
      }
      setSectionDrag(null);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') finish(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    window.addEventListener('keydown', onKeyDown);
  };

  // Smooth FLIP animation whenever sessions legitimately swap positions in the sidebar
  const prevRowTopsRef = useRef<Map<string, number>>(new Map());
  const prevLayoutContextRef = useRef<string>('');
  const prevOrderSigRef = useRef<string>('');

  const orderSignature = useMemo(() => {
    const ids: string[] = [];
    for (const s of globalPinnedSessions) ids.push(s.id);
    for (const grp of topGroups) {
      for (const s of grp.pinnedItems ?? []) ids.push(s.id);
      if (grp.sections) {
        for (const sec of grp.sections) {
          for (const s of sec.items) ids.push(s.id);
        }
      } else {
        for (const s of grp.items ?? []) ids.push(s.id);
      }
    }
    return ids.join(',');
  }, [globalPinnedSessions, topGroups]);

  useLayoutEffect(() => {
    const root = asideRef.current;
    if (!root) return;
    const contextKey = `${filter}|${groupBy}|${sortBy}|${query}`;
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-session-id]'));
    const nextTops = new Map<string, number>();
    for (const el of rows) {
      const id = el.dataset.sessionId;
      if (id) nextTops.set(id, el.getBoundingClientRect().top);
    }

    // Only FLIP-animate pure reorders of the exact same visible row set (never on archive/add/remove)
    const prevTops = prevRowTopsRef.current;
    const sameRowSet =
      prevTops.size === nextTops.size &&
      Array.from(nextTops.keys()).every((id) => prevTops.has(id));

    const shouldAnimate =
      !activeDrag &&
      sameRowSet &&
      prevLayoutContextRef.current === contextKey &&
      prevOrderSigRef.current !== '' &&
      prevOrderSigRef.current !== orderSignature;

    if (shouldAnimate) {
      const moved: Array<{ el: HTMLElement; dy: number }> = [];
      for (const el of rows) {
        const id = el.dataset.sessionId;
        if (!id) continue;
        const prevTop = prevTops.get(id);
        const nextTop = nextTops.get(id);
        if (prevTop === undefined || nextTop === undefined) continue;
        const dy = prevTop - nextTop;
        if (Math.abs(dy) >= 2 && Math.abs(dy) < 420) {
          moved.push({ el, dy });
        }
      }
      // Skip FLIP if too many rows shifted at once (e.g. pin/unpin or section height change)
      if (moved.length > 0 && moved.length <= 6) {
        for (const { el, dy } of moved) {
          el.style.transition = 'none';
          el.style.transform = `translateY(${dy}px)`;
        }
        // Force single reflow before animating back to natural position
        void root.offsetHeight;
        for (const { el } of moved) {
          el.style.transition = 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)';
          el.style.transform = '';
        }
        const cleanupTimer = window.setTimeout(() => {
          for (const { el } of moved) {
            el.style.transition = '';
          }
        }, 310);
        prevRowTopsRef.current = nextTops;
        prevLayoutContextRef.current = contextKey;
        prevOrderSigRef.current = orderSignature;
        return () => window.clearTimeout(cleanupTimer);
      }
    }

    prevRowTopsRef.current = nextTops;
    prevLayoutContextRef.current = contextKey;
    prevOrderSigRef.current = orderSignature;
    return undefined;
  }, [orderSignature, filter, groupBy, sortBy, query, activeDrag]);

  // Map every droppable section container ID to its DragSectionTarget metadata
  const dropTargetMap = useMemo(() => {
    const map = new Map<string, DragSectionTarget>();
    for (const grp of topGroups) {
      if (grp.headless) continue;
      if (grp.sections) {
        for (const sec of grp.sections) {
          map.set(sec.id, {
            kind: 'native-section',
            sectionLabel: sec.label,
            harnessGroup: sec.harnessGroup,
            sectionOrder: sec.order,
          });
        }
      } else if (grp.harnessGroup) {
        map.set(grp.id, {
          kind: 'native-section',
          sectionLabel: grp.label,
          harnessGroup: grp.harnessGroup,
          sectionOrder: grp.sectionOrder,
        });
      } else if (grp.folderId !== undefined) {
        map.set(grp.id, {
          kind: 'folder',
          sectionLabel: grp.label,
          folderId: grp.folderId,
        });
      }
    }
    return map;
  }, [topGroups]);
  const dropTargetMapRef = useRef(dropTargetMap);
  dropTargetMapRef.current = dropTargetMap;

  // Pointer-event drag-and-drop (avoids Chromium/Electron Wayland Ozone HTML5 DnD hangs)
  useEffect(() => {
    const clearDragVisuals = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    const resolveHitTarget = (
      clientX: number,
      clientY: number,
      draggedSessions: UnifiedSession[]
    ): { id: string | null; valid: boolean; label: string | null } => {
      if (typeof document.elementsFromPoint !== 'function') {
        return { id: null, valid: false, label: null };
      }
      const els = document.elementsFromPoint(clientX, clientY);
      for (const el of els) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.closest?.('[data-drop-pinned="true"]')) {
          const pinnable = draggedSessions.some((s) => s.harnessGroup !== 'master' && !s.pinnedToTop);
          return { id: PIN_DROP_ID, valid: pinnable, label: 'Pinned' };
        }
        if (htmlEl.closest?.('[data-harness-separator="true"]')) {
          return { id: null, valid: false, label: null };
        }
        const dropEl = htmlEl.closest?.('[data-drop-section-id]') as HTMLElement | null;
        if (!dropEl) continue;
        const id = dropEl.getAttribute('data-drop-section-id');
        if (!id) continue;
        const target = dropTargetMapRef.current.get(id);
        if (!target) continue;
        const valid = draggedSessions.some((s) => canDropSessionIntoSection(s, target));
        return { id, valid, label: target.sectionLabel };
      }
      return { id: null, valid: false, label: null };
    };

    const cancelDrag = () => {
      pendingDragRef.current = null;
      if (activeDragRef.current) {
        activeDragRef.current = null;
        setActiveDrag(null);
      }
      clearDragVisuals();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.buttons === 0) {
        cancelDrag();
        return;
      }
      const pending = pendingDragRef.current;
      let current = activeDragRef.current;

      if (!current) {
        if (!pending || e.pointerId !== pending.pointerId) return;
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist < 6) return;
        document.body.style.userSelect = 'none';
        current = {
          sessions: pending.sessions,
          harnessGroup: pending.harnessGroup,
          x: e.clientX,
          y: e.clientY,
          overTargetId: null,
          overValid: false,
          overLabel: null,
        };
      }

      // Gentle edge auto-scroll inside the sidebar list while dragging
      const scroller = scrollContainerRef.current;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (e.clientY < rect.top + 36 && e.clientY >= rect.top - 20) {
          scroller.scrollTop -= 10;
        } else if (e.clientY > rect.bottom - 36 && e.clientY <= rect.bottom + 20) {
          scroller.scrollTop += 10;
        }
      }

      const hit = resolveHitTarget(e.clientX, e.clientY, current.sessions);
      document.body.style.cursor = hit.id ? (hit.valid ? 'grabbing' : 'not-allowed') : 'grabbing';
      const pinSlot = hit.id === PIN_DROP_ID && hit.valid ? pinSlotAtRef.current(e.clientY) : null;
      setPinDropSlot((prev) =>
        prev?.overId === pinSlot?.overId && prev?.placement === pinSlot?.placement ? prev : pinSlot
      );

      const next = {
        ...current,
        x: e.clientX,
        y: e.clientY,
        overTargetId: hit.id,
        overValid: hit.valid,
        overLabel: hit.label,
      };
      activeDragRef.current = next;
      setActiveDrag(next);
    };

    const onPointerUp = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      const current = activeDragRef.current;
      if (pending && e.pointerId !== pending.pointerId && !current) return;

      pendingDragRef.current = null;
      clearDragVisuals();

      if (!current) return;

      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 120);

      const hit = resolveHitTarget(e.clientX, e.clientY, current.sessions);
      setPinDropSlot(null);
      if (hit.id === PIN_DROP_ID && hit.valid) {
        const toPin = current.sessions.filter((d) => d.harnessGroup !== 'master' && !d.pinnedToTop);
        const slot = pinSlotAtRef.current(e.clientY);
        onOrganizeRef.current(toPin.map((d) => ({ type: 'pin_top', sessionId: d.id })));
        pinDropCommitRef.current(
          toPin.map((d) => d.id),
          slot
        );
        activeDragRef.current = null;
        setActiveDrag(null);
        return;
      }
      const target = hit.id ? dropTargetMapRef.current.get(hit.id) : undefined;
      if (hit.id && hit.valid && target) {
        const movable = current.sessions.filter((d) => canDropSessionIntoSection(d, target));
        if (movable.length > 0) {
          if (target.kind === 'native-section') {
            onOrganizeRef.current(
              movable.map((d) => ({
                type: 'move_section',
                sessionId: d.id,
                sectionName: target.sectionLabel,
                sectionOrder: target.sectionOrder,
              }))
            );
          } else {
            onOrganizeRef.current(
              movable.map((d) => ({
                type: 'assign_folder',
                sessionId: d.id,
                folderId: target.folderId ?? null,
              }))
            );
          }
          const targetId = hit.id;
          setCollapsed((prev) => (prev[targetId] ? { ...prev, [targetId]: false } : prev));
        }
      }

      activeDragRef.current = null;
      setActiveDrag(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (pendingDragRef.current || activeDragRef.current)) {
        setPinDropSlot(null);
        cancelDrag();
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', cancelDrag);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', onKeyDown);
      clearDragVisuals();
    };
  }, []);

  // Flat list of currently visible session IDs in exact rendered top-to-bottom order (for Shift+Click range select)
  const visibleOrderedSessions = useMemo(() => {
    const parents = flattenVisibleSessions(
      topGroups,
      collapsed,
      globalPinnedSessions,
      expandedOlderSections
    );
    const out: UnifiedSession[] = [];
    for (const p of parents) {
      out.push(p);
      const kids = childrenByParentId.get(p.id);
      if (
        kids &&
        kids.length > 0 &&
        shouldExpandChildThreads(p.id, kids, childExpandedOverrides, activeSessionId, splitSessionId, query)
      ) {
        out.push(...kids);
      }
    }
    return out;
  }, [
    topGroups,
    collapsed,
    globalPinnedSessions,
    expandedOlderSections,
    childrenByParentId,
    childExpandedOverrides,
    activeSessionId,
    splitSessionId,
    query,
  ]);

  // On initial startup restore, ensure the preserved active chat is visible (not hidden by a mismatched
  // harness filter or collapsed section) and scrolled cleanly into view in the sidebar.
  useEffect(() => {
    if (didRevealInitialRef.current) return;
    if (!activeSessionId || activeSessionId === 'master:root' || activeSessionId.startsWith('draft:')) {
      if (sessions.length > 0) didRevealInitialRef.current = true;
      return;
    }
    const activeRaw = sessions.find((s) => s.id === activeSessionId);
    const targetId = activeRaw?.isSubagent && activeRaw.parentSessionId ? activeRaw.parentSessionId : activeSessionId;
    const target = workerSessions.find((s) => s.id === targetId);
    if (!target) return;

    const inGlobalPins = globalPinnedSessions.some((s) => s.id === target.id);
    if (!inGlobalPins) {
      const matchesFilter =
        filter === 'all' ||
        (filter === 'antigravity' && target.harnessGroup === 'antigravity') ||
        (filter === 'codex' && target.harnessGroup === 'codex') ||
        (filter === 'claude' && target.harnessGroup === 'claude') ||
        (filter === 'muse' && target.harnessGroup === 'muse') ||
        (filter === 'pi' && target.harnessGroup === 'pi') ||
        (filter === 'opencode' && target.harnessGroup === 'opencode') ||
        (filter === 'grok' && target.harnessGroup === 'grok') ||
        (filter === 'live' && target.isLive) ||
        (filter === 'tmux' && target.harness === 'claude-tmux');

      if (!matchesFilter) {
        setFilter('all');
        return; // Next effect pass will expand & scroll once topGroups updates
      }

      // Auto-expand the containing group / subsection if it was collapsed
      const keysToExpand: string[] = [];
      for (const grp of topGroups) {
        if (grp.pinnedItems?.some((s) => s.id === target.id)) {
          if (collapsed[grp.id]) keysToExpand.push(grp.id);
          break;
        }
        if (grp.sections) {
          const sec = grp.sections.find((s) => s.items.some((it) => it.id === target.id));
          if (sec) {
            if (collapsed[grp.id]) keysToExpand.push(grp.id);
            if (collapsed[sec.id]) keysToExpand.push(sec.id);
            break;
          }
        } else if (grp.items?.some((s) => s.id === target.id)) {
          if (collapsed[grp.id]) keysToExpand.push(grp.id);
          break;
        }
      }
      if (keysToExpand.length > 0) {
        setCollapsed((prev) => {
          const next = { ...prev };
          for (const k of keysToExpand) next[k] = false;
          return next;
        });
        return;
      }
    }

    didRevealInitialRef.current = true;
    requestAnimationFrame(() => {
      const root = asideRef.current;
      if (!root) return;
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(activeSessionId) : activeSessionId;
      const row = root.querySelector<HTMLElement>(`[data-session-id="${escaped}"]`);
      row?.scrollIntoView({ block: 'nearest' });
    });
  }, [activeSessionId, sessions.length, workerSessions, globalPinnedSessions, filter, topGroups, collapsed]);

  const handleRowClick = (e: React.MouseEvent, s: UnifiedSession) => {
    if (suppressNextClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      const ids = visibleOrderedSessions.map((x) => x.id);
      const startAnchor = anchorId || activeSessionId;
      const a = ids.indexOf(startAnchor);
      const b = ids.indexOf(s.id);
      if (a !== -1 && b !== -1) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const next = new Set(e.ctrlKey || e.metaKey ? selectedIds : []);
        for (let i = lo; i <= hi; i++) next.add(ids[i]);
        setSelectedIds(next);
      } else {
        setSelectedIds(new Set([s.id]));
        setAnchorId(s.id);
      }
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const next = new Set(selectedIds);
      if (next.size === 0 && activeSessionId && activeSessionId !== 'master:root') {
        next.add(activeSessionId);
      }
      if (next.has(s.id)) next.delete(s.id);
      else next.add(s.id);
      setSelectedIds(next);
      setAnchorId(s.id);
      return;
    }

    // Normal click clears multi-select and opens the conversation.
    // If clicking a visible child thread whose parent has no explicit override yet, lock the
    // parent expanded so clearing `unread` or navigating away does not collapse it unexpectedly.
    if (s.isSubagent && s.parentSessionId && !(s.parentSessionId in childExpandedOverrides)) {
      const parentId = s.parentSessionId;
      setChildExpandedOverrides((prev) => (parentId in prev ? prev : { ...prev, [parentId]: true }));
    }
    if (selectedIds.size > 0) setSelectedIds(new Set());
    setAnchorId(s.id);
    onSelectSession(s.id);
  };

  const handleCreateFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    onOrganize([{ type: 'create_folder', folderName: name }]);
    setNewFolderName('');
    setCreatingFolder(false);
  };

  const commitRename = (sessionId: string) => {
    onOrganize([{ type: 'rename_session', sessionId, title: renameDraft }]);
    setRenamingId(null);
  };

  const openSectionMenu = (
    sectionLabel: string,
    sectionSessions: UnifiedSession[],
    x: number,
    y: number
  ) => {
    const seen = new Set<string>();
    const unique: UnifiedSession[] = [];
    for (const item of sectionSessions) {
      if (item.harness === 'master' || seen.has(item.id)) continue;
      seen.add(item.id);
      unique.push(item);
    }
    if (unique.length === 0) return;
    setCtxMenu({
      x,
      y,
      sessions: unique,
      sectionLabel,
    });
  };

  // Row handlers read the latest sidebar state through this ref, so memoized rows never hold stale closures.
  rowApiRef.current = {
    openMenu: (s, x, y) => {
      let targets: UnifiedSession[];
      if (selectedIds.size > 1 && selectedIds.has(s.id)) {
        targets = visibleOrderedSessions.filter((xItem) => selectedIds.has(xItem.id));
      } else {
        if (selectedIds.size > 0) setSelectedIds(new Set());
        targets = [s];
      }
      setCtxMenu({
        x,
        y,
        sessions: targets,
      });
    },
    pointerDown: (s, e) => {
      if (e.button !== 0 || s.harnessGroup === 'master' || s.pinnedToTop || s.isSubagent) return;
      if ((e.target as HTMLElement | null)?.closest('button, input, textarea')) return;
      const draggedSessions =
        selectedIds.size > 1 && selectedIds.has(s.id)
          ? visibleOrderedSessions.filter(
              (x) => selectedIds.has(x.id) && x.harnessGroup === s.harnessGroup
            )
          : [s];
      pendingDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        sessions: draggedSessions.length > 0 ? draggedSessions : [s],
        harnessGroup: s.harnessGroup,
      };
    },
    click: (s, e) => handleRowClick(e, s),
    hoverStart: (s) => {
      if (s.id !== activeSessionId) scheduleHoverPrefetch(s.id);
    },
    hoverEnd: cancelHoverPrefetch,
    toggleChildren: (parentId, currentlyExpanded) => {
      setChildExpandedOverrides((prev) => ({ ...prev, [parentId]: !currentlyExpanded }));
    },
    archive: (s) => {
      onArchiveSession(s, false);
    },
  };

  const isSessionOrChildWorking = (s: UnifiedSession): boolean => {
    if (s.status === 'running') return true;
    const kids = childrenByParentId.get(s.id);
    return Boolean(kids && kids.some((c) => c.status === 'running'));
  };

  const renderSessionRow = (
    s: UnifiedSession,
    opts: { showLogo?: boolean; showPin?: boolean } = {}
  ) => {
    const { showLogo = true, showPin = false } = opts;
    const isPrimary = activeSessionId === s.id;
    const isSplit = splitSessionId === s.id;
    const isMultiSelected = selectedIds.has(s.id);
    const children = childrenByParentId.get(s.id) ?? [];
    const hasRunningChild = children.some((c) => c.status === 'running');
    const childrenExpanded = shouldExpandChildThreads(
      s.id,
      children,
      childExpandedOverrides,
      activeSessionId,
      splitSessionId,
      query
    );

    if (renamingId === s.id) {
      return (
        <div key={s.id} className="px-2 py-1">
          <Input
            autoFocus
            inputSize="sm"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={() => commitRename(s.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename(s.id);
              if (e.key === 'Escape') setRenamingId(null);
            }}
          />
        </div>
      );
    }

    const parentRow = (
      <SessionRow
        key={s.id}
        session={s}
        showLogo={showLogo}
        showPin={showPin}
        childCount={children.length}
        childrenExpanded={childrenExpanded}
        hasRunningChild={hasRunningChild}
        isPrimary={isPrimary}
        isSplit={isSplit}
        isMultiSelected={isMultiSelected}
        isBeingDragged={Boolean(activeDrag?.sessions.some((d) => d.id === s.id))}
        workingTone={resolveHarnessOrbTone(s.harnessGroup, usage)}
        apiRef={rowApiRef}
        showSummary={showListSummaries}
        searchHit={trimmedQuery ? searchHitsById.get(s.id) : undefined}
        minuteTick={minuteTick}
      />
    );

    if (children.length === 0 || !childrenExpanded) {
      return parentRow;
    }

    return (
      <div key={s.id} className="space-y-0.5">
        {parentRow}
        <div
          data-child-threads-for={s.id}
          className="pb-0.5 space-y-0.5"
        >
          {children.map((child) =>
            renamingId === child.id ? (
              <div key={child.id} className="px-2 py-1">
                <Input
                  autoFocus
                  inputSize="sm"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => commitRename(child.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRename(child.id);
                    if (e.key === 'Escape') setRenamingId(null);
                  }}
                />
              </div>
            ) : (
              <SessionRow
                key={child.id}
                session={child}
                showLogo={false}
                showPin={false}
                isChild
                isPrimary={activeSessionId === child.id}
                isSplit={splitSessionId === child.id}
                isMultiSelected={selectedIds.has(child.id)}
                isBeingDragged={Boolean(
                  activeDrag?.sessions.some((d) => d.id === s.id || d.id === child.id)
                )}
                workingTone={resolveHarnessOrbTone(child.harnessGroup, usage)}
                apiRef={rowApiRef}
                showSummary={showListSummaries}
                searchHit={trimmedQuery ? searchHitsById.get(child.id) : undefined}
                minuteTick={minuteTick}
              />
            )
          )}
        </div>
      </div>
    );
  };

  const systemTitleBar = useSystemTitleBar();

  return (
    <aside
      ref={asideRef}
      style={{ width }}
      className="relative shrink-0 h-full flex flex-col border-r border-line-hairline bg-surface-rail select-none"
    >
      {/* Top Bar (draggable window region): Logo (Settings), Master | Phone, Search, Filter, New */}
      <div
        className="sh-drag-region h-12 px-3 flex items-center justify-between"
        style={IS_MAC && !systemTitleBar ? { paddingLeft: MAC_WINDOW_BUTTONS_INSET } : undefined}
      >
        <div className="flex items-center gap-0.5">
          <IconButton label="Settings" onClick={onOpenSettings}>
            <SuperHarnessMark size={18} className="text-ink-primary" />
          </IconButton>
          {masterSession && (
            <IconButton
              label="Master Orchestrator"
              active={activeSessionId === masterSession.id}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey) {
                  onOpenInSplit(masterSession.id);
                } else {
                  onSelectSession(masterSession.id);
                }
              }}
            >
              <HarnessLogo harness="master" size={16} className="text-ink-primary" />
            </IconButton>
          )}
        </div>
        <div className="flex items-center gap-0.5 relative">
          {phoneAlerts && (
            <PhoneAlertsToggle muted={phoneAlerts.muted} onChange={phoneAlerts.onChange} />
          )}
          <IconButton
            label="Search (Ctrl+K)"
            active={showSearch || Boolean(query)}
            onClick={() => {
              setShowSearch((v) => !v);
              setTimeout(() => searchInputRef.current?.focus(), 30);
            }}
          >
            <Search className="w-4 h-4" strokeWidth={1.75} />
          </IconButton>
          <span ref={filterTriggerRef} className="flex items-center">
            <IconButton
              label="Group & Filter"
              active={showFilterMenu || filter !== 'all' || maxInactiveDays !== null}
              onClick={() => setShowFilterMenu((v) => !v)}
            >
              <ListFilter className="w-4 h-4" strokeWidth={1.75} />
            </IconButton>
          </span>
          <IconButton
            label="New Conversation"
            onClick={() => onNewSession(filter)}
          >
            <SquarePen className="w-4 h-4" strokeWidth={1.75} />
          </IconButton>

          {showFilterMenu && (
            <PopoverSurface
              width="sm"
              onClose={() => setShowFilterMenu(false)}
              ignoreRef={filterTriggerRef}
              className="sh-no-drag absolute right-0 top-9 z-40 w-52"
            >
              <MenuSectionLabel>Group by</MenuSectionLabel>
              {(
                [
                  ['native', 'Harness & Native Sections'],
                  ['harness', 'Harness (Flat)'],
                  ['project', 'Unified Projects'],
                  ['folders', 'Custom Folders'],
                  ['recent', 'Recent'],
                ] as Array<[SidebarGroupBy, string]>
              ).map(([m, lbl]) => (
                <MenuItem
                  key={m}
                  active={groupBy === m}
                  onClick={() => {
                    onChangeGroupBy(m);
                    setShowFilterMenu(false);
                  }}
                >
                  {lbl}
                </MenuItem>
              ))}

              <MenuDivider />
              <MenuSectionLabel>Sort by</MenuSectionLabel>
              {SIDEBAR_SORT_OPTIONS.map(([m, lbl]) => (
                <MenuItem
                  key={m}
                  active={sortBy === m}
                  onClick={() => {
                    setSortBy(m);
                    setShowFilterMenu(false);
                  }}
                >
                  {lbl}
                </MenuItem>
              ))}

              <MenuDivider />
              {(() => {
                const activeStopIdx = Math.max(
                  0,
                  ACTIVITY_WINDOW_STOPS.findIndex((s) => s.days === maxInactiveDays)
                );
                const activeStop =
                  ACTIVITY_WINDOW_STOPS[activeStopIdx] ??
                  ACTIVITY_WINDOW_STOPS[ACTIVITY_WINDOW_STOPS.length - 1];
                const pct = (activeStopIdx / (ACTIVITY_WINDOW_STOPS.length - 1)) * 100;
                return (
                  <div className="px-2.5 pt-1 pb-2">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="text-[11px] font-medium uppercase tracking-wider text-ink-faint">
                        Active within
                      </span>
                      <span
                        className={`text-micro font-medium tabular-nums ${
                          maxInactiveDays !== null ? 'text-ink-primary' : 'text-ink-muted'
                        }`}
                      >
                        {activeStop.label}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={ACTIVITY_WINDOW_STOPS.length - 1}
                      step={1}
                      value={activeStopIdx}
                      aria-label="Hide conversations inactive longer than"
                      aria-valuetext={activeStop.label}
                      onChange={(e) => {
                        const idx = Number(e.target.value);
                        const stop = ACTIVITY_WINDOW_STOPS[idx];
                        if (stop) setMaxInactiveDays(stop.days);
                      }}
                      style={{ ['--sh-slider-pct' as string]: `${pct}%` }}
                      className="sh-filter-slider w-full"
                    />
                    <div className="mt-1.5 flex items-center justify-between gap-0.5">
                      {ACTIVITY_WINDOW_STOPS.map((stop, idx) => {
                        const selected = idx === activeStopIdx;
                        return (
                          <button
                            key={stop.shortLabel}
                            type="button"
                            onClick={() => setMaxInactiveDays(stop.days)}
                            className={`px-1 py-0.5 rounded text-[10.5px] tabular-nums transition-colors cursor-pointer ${
                              selected
                                ? 'text-ink-primary font-semibold bg-white/[0.08]'
                                : 'text-ink-faint hover:text-ink-secondary'
                            }`}
                          >
                            {stop.shortLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              <MenuDivider />
              <MenuSectionLabel>Filter</MenuSectionLabel>
              {(
                [
                  ['all', 'All harnesses'],
                  ['live', 'Live / active'],
                  ['antigravity', 'Antigravity'],
                  ['codex', 'Codex'],
                  ['tmux', 'Claude · tmux'],
                  ['claude', 'All Claude'],
                  ['muse', 'Muse'],
                  ['pi', 'Pi'],
                  ['opencode', 'OpenCode'],
                  ['grok', 'Grok'],
                ] as Array<[FilterTab, string]>
              ).map(([k, lbl]) => (
                <MenuItem
                  key={k}
                  active={filter === k}
                  onClick={() => {
                    setFilter(k);
                    setShowFilterMenu(false);
                  }}
                >
                  {lbl}
                </MenuItem>
              ))}

              <MenuDivider />
              <MenuItem
                icon={<FolderPlus className="w-3.5 h-3.5" />}
                onClick={() => {
                  setCreatingFolder(true);
                  setShowFilterMenu(false);
                }}
              >
                New custom folder
              </MenuItem>
            </PopoverSurface>
          )}
        </div>
      </div>

      {/* Inline Search — right below the top bar, raised composer-like squircle surface with smooth pop-in/out */}
      {(() => {
        const isSearchOpen = showSearch || Boolean(query);
        return (
          <div
            aria-hidden={!isSearchOpen}
            className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              isSearchOpen
                ? 'grid-rows-[1fr] opacity-100'
                : 'grid-rows-[0fr] opacity-0 pointer-events-none'
            }`}
          >
            <div className="overflow-hidden">
              <div
                className={`px-2.5 pb-2 pt-0.5 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  isSearchOpen ? 'translate-y-0 scale-100' : '-translate-y-1.5 scale-[0.98]'
                }`}
              >
                <div className="h-9 flex items-center gap-2 px-3 rounded-xl bg-surface-popover sh-shadow-card focus-within:bg-surface-raised/85 focus-within:sh-shadow-card-focus transition-all">
                  {searchBusy || searchIndexingProgress?.indexing ? (
                    <span
                      title={
                        searchIndexingProgress?.indexing
                          ? `Indexing transcripts (${searchIndexingProgress.indexedCount}/${searchIndexingProgress.totalCount})…`
                          : 'Searching…'
                      }
                      className="inline-flex shrink-0"
                    >
                      <Loader2 className="w-3.5 h-3.5 text-ink-muted animate-spin" strokeWidth={1.75} />
                    </span>
                  ) : (
                    <Search className="w-3.5 h-3.5 text-ink-faint shrink-0" strokeWidth={1.75} />
                  )}
                  <input
                    ref={searchInputRef}
                    type="text"
                    tabIndex={isSearchOpen ? 0 : -1}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        if (query) {
                          setQuery('');
                        } else {
                          setShowSearch(false);
                        }
                      }
                    }}
                    placeholder="Search conversations & messages…"
                    className="flex-1 min-w-0 bg-transparent p-0 text-[13.5px] leading-normal text-ink-primary placeholder:text-ink-faint focus:outline-none focus-visible:shadow-none"
                  />
                  <IconButton
                    size="xs"
                    tabIndex={isSearchOpen ? 0 : -1}
                    label={query ? 'Clear filter' : 'Close filter'}
                    onClick={() => {
                      if (query) {
                        setQuery('');
                        searchInputRef.current?.focus();
                      } else {
                        setShowSearch(false);
                      }
                    }}
                    className="!w-5 !h-5"
                  >
                    <X className="w-3.5 h-3.5" />
                  </IconButton>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Global Top-Pinned Chats (manual order — drag up/down to reorder; drop any chat here to pin it) */}
      {globalPinnedSessions.length === 0 && activeDrag && !query.trim() && (
        <div data-drop-pinned="true" className="px-2.5 py-2 border-b border-line-hairline">
          <div
            className={`h-9 rounded-lg border border-dashed flex items-center justify-center gap-1.5 text-caption transition-colors ${
              activeDrag.overTargetId === PIN_DROP_ID
                ? 'border-line-strong bg-white/[0.06] text-ink-primary'
                : 'border-line-subtle text-ink-muted'
            }`}
          >
            <Pin aria-hidden="true" strokeWidth={2.25} className="w-3 h-3" />
            Drop to pin
          </div>
        </div>
      )}
      {globalPinnedSessions.length > 0 && (
        <div
          data-drop-pinned="true"
          // Pinned chats don't scroll on their own: the list below scrolls instead. Only when
          // they would take more than half the sidebar do they get their own scroll, so the
          // list below can never be pushed out of view.
          className={`shrink-0 max-h-[50%] overflow-y-auto px-2.5 py-2 space-y-0.5 border-b border-line-hairline ${
            pinDrag || activeDrag ? '[&_*]:pointer-events-none' : ''
          }`}
        >
          {globalPinnedSessions.map((s) => {
            const isDraggingThis = pinDrag?.draggedId === s.id;
            const dropPlacement =
              pinDrag && pinDrag.overId === s.id && pinDrag.draggedId !== s.id
                ? pinDrag.placement
                : pinDropSlot && pinDropSlot.overId === s.id
                  ? pinDropSlot.placement
                  : null;
            return (
              <div
                key={s.id}
                data-global-pin-id={s.id}
                onPointerDownCapture={(e) => startPinnedRowDrag(e, s.id)}
                onClickCapture={(e) => {
                  if (suppressPinClickRef.current) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                className={`relative rounded-lg transition-opacity ${isDraggingThis ? 'opacity-40' : ''}`}
              >
                {dropPlacement && <DropInsertionLine placement={dropPlacement} />}
                {renderSessionRow(s, { showLogo: true, showPin: false })}
              </div>
            );
          })}
        </div>
      )}

      {/* New Folder Input */}
      {creatingFolder && (
        <form onSubmit={handleCreateFolder} className="px-2.5 pb-2 flex gap-1.5">
          <Input
            autoFocus
            inputSize="sm"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setCreatingFolder(false);
            }}
            placeholder="Folder name…"
          />
          <Button type="submit" size="sm" variant="primary">
            Add
          </Button>
        </form>
      )}

      {(filter === 'live' || filter === 'tmux') && (
        <div className="px-3 pb-1.5 flex items-center justify-between text-micro text-ink-muted">
          <span>Filter: {filter}</span>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className="text-ink-faint hover:text-ink-primary cursor-pointer"
          >
            Clear
          </button>
        </div>
      )}

      {/* Multi-selection action strip */}
      {selectedIds.size > 1 && (
        <div className="mx-2.5 mb-2 px-2.5 py-1.5 rounded-lg bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-between gap-2 text-caption">
          <span className="text-indigo-100 font-medium">{selectedIds.size} selected</span>
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="secondary"
              iconLeft={<Archive className="w-3 h-3" />}
              onClick={() => {
                const targets = visibleOrderedSessions.filter((x) => selectedIds.has(x.id));
                setSelectedIds(new Set());
                onArchiveMany(targets, false);
              }}
            >
              Archive
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setSelectedIds(new Set())}>
              Clear
            </Button>
          </div>
        </div>
      )}

      {/* Structured Conversation Tree with Sticky Two-Tier Headers + Floating Overlay Scrollbar */}
      <div className="group/sb relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          className="flex-1 overflow-y-auto sh-scroll-hidden px-2.5 pb-4"
        >
        {/* Inline unsent draft conversations (? when harness undecided, or harness logo when chosen) */}
        {draftConversations.length > 0 && (
          <div className="-mx-2.5 px-2.5 py-2 space-y-0.5 border-b border-line-hairline">
            {draftConversations.map((d) => {
              return (
                <DraftNavRow
                  key={d.id}
                  draftId={d.id}
                  icon={
                    d.harness ? (
                      <HarnessLogo harness={d.harness} size={15} />
                    ) : (
                      <HelpCircle className="w-4 h-4 text-ink-muted" />
                    )
                  }
                  active={activeSessionId === d.id}
                  meta={<span className="text-micro text-ink-faint">draft</span>}
                  hoverActions={
                    <IconButton
                      size="xs"
                      label="Discard draft"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDiscardDraft(d.id);
                      }}
                    >
                      <X className="w-3 h-3" />
                    </IconButton>
                  }
                  onClick={() => onSelectSession(d.id)}
                />
              );
            })}
          </div>
        )}

        {topGroups.length === 0 ? (
          loading ? (
            <SidebarSkeleton />
          ) : (
            <div className="px-3 py-10 text-center text-body text-ink-muted">
              No conversations found
            </div>
          )
        ) : (
          <div className={sectionDrag ? '[&_*]:pointer-events-none' : undefined}>
            {topGroups.map((grp, grpIdx) => {
              // Headless flat pinned strip (e.g. individual harness pins in single-harness or folder view)
              if (grp.headless) {
                const showRowLogos = !isSingleHarnessFilter(filter);
                const nextGrp = grpIdx < topGroups.length - 1 ? topGroups[grpIdx + 1] : null;
                // Only skip the bottom divider if the next group starts with a full-bleed harness separator
                const nextHasFullBleedSeparator = Boolean(
                  nextGrp && Boolean(nextGrp.harnessLogo) && !isSingleHarnessFilter(filter)
                );
                // A regular (non-harness, non-headless) section header brings its own 8px top
                // padding (SectionHeader level 1), so the strip's own bottom margin would double it.
                const nextHeaderHasTopSpace = Boolean(
                  nextGrp && !nextGrp.headless && !nextGrp.harnessLogo
                );
                return (
                  <div
                    key={grp.id}
                    className={`space-y-0.5 ${
                      nextGrp
                        ? nextHasFullBleedSeparator
                          ? 'py-2'
                          : `-mx-2.5 px-2.5 py-2 ${nextHeaderHasTopSpace ? '' : 'mb-2 '}border-b border-line-hairline`
                        : 'py-2'
                    }`}
                  >
                    {(grp.items ?? []).map((s) =>
                      renderSessionRow(s, { showLogo: showRowLogos, showPin: true })
                    )}
                  </div>
                );
              }

              const isFilteredHarnessGroup = isSingleHarnessFilter(filter) && Boolean(grp.harnessLogo);
              const isTopClosed = isFilteredHarnessGroup ? false : Boolean(collapsed[grp.id]);
              const groupHasWorking =
                (grp.pinnedItems ?? []).some(isSessionOrChildWorking) ||
                (grp.sections
                  ? grp.sections.some((sec) => sec.items.some(isSessionOrChildWorking))
                  : (grp.items ?? []).some(isSessionOrChildWorking)) ||
                (grp.harnessLogo ? workingByHarness[grp.harnessLogo] : false);

              const isHarnessDivider = Boolean(grp.harnessLogo);
              const topIcon = grp.harnessLogo ? (
                <HarnessLogo harness={grp.harnessLogo} size={14} />
              ) : undefined;

              const allGroupSessions: UnifiedSession[] = [
                ...(grp.pinnedItems ?? []),
                ...(grp.sections ? grp.sections.flatMap((sec) => sec.items) : grp.items ?? []),
              ];

              const isTopDroppable = !grp.sections && (Boolean(grp.harnessGroup) || grp.folderId !== undefined);
              const isTopDragOver = Boolean(
                isTopDroppable &&
                  activeDrag?.overValid &&
                  activeDrag.overTargetId === grp.id
              );
              const isOtherHarnessWhileDragging = Boolean(
                activeDrag &&
                  ((grp.harnessLogo && grp.harnessLogo !== activeDrag.harnessGroup) ||
                    (grp.harnessGroup && grp.harnessGroup !== activeDrag.harnessGroup))
              );

              const isSectionReorderable =
                !isHarnessDivider &&
                !isFilteredHarnessGroup &&
                (groupBy !== 'folders' || (grp.folderId !== undefined && grp.folderId !== null));
              const isDraggingSection = sectionDrag?.draggedId === grp.id;
              const sectionDropPlacement =
                sectionDrag && sectionDrag.overId === grp.id && sectionDrag.draggedId !== grp.id
                  ? sectionDrag.placement
                  : null;

              return (
                <div
                  key={grp.id}
                  data-drop-section-id={isTopDroppable ? grp.id : undefined}
                  data-reorder-group-id={isSectionReorderable ? grp.id : undefined}
                  className={`relative transition-opacity ${
                    isOtherHarnessWhileDragging || isDraggingSection ? 'opacity-40' : ''
                  } ${
                    isTopDragOver
                      ? 'bg-indigo-500/10 ring-1 ring-inset ring-indigo-400/45 rounded-lg'
                      : ''
                  }`}
                >
                  {sectionDropPlacement && <DropInsertionLine placement={sectionDropPlacement} />}
                  {!isFilteredHarnessGroup && (
                    <SectionHeader
                      level={1}
                      variant={isHarnessDivider ? 'separator' : 'tree'}
                      accent={grp.harnessLogo || grp.harnessGroup}
                      collapsed={isTopClosed}
                      dropTarget={isTopDragOver}
                      reorderSectionId={isSectionReorderable ? grp.id : undefined}
                      onPointerDown={
                        isSectionReorderable
                          ? (e) =>
                              startSectionHeaderDrag(
                                e,
                                grp.id,
                                groupBy === 'folders' && Boolean(grp.folderId)
                              )
                          : undefined
                      }
                      onToggle={() => {
                        if (suppressSectionToggleRef.current) return;
                        setCollapsed((p) => ({ ...p, [grp.id]: !p[grp.id] }));
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openSectionMenu(grp.label, allGroupSessions, e.clientX, e.clientY);
                      }}
                      onAdd={
                        grp.harnessLogo
                          ? harnesses.length === 0 ||
                            isHarnessAvailableToStart(
                              harnesses.find((h) => h.id === grp.harnessLogo),
                              enabledHarnesses
                            )
                            ? () => onNewSession(grp.harnessLogo!)
                            : undefined
                          : () =>
                              onNewSession(filter, {
                                cwd: resolveGroupCwd(grp.items ?? [], Boolean(grp.isUngrouped)),
                              })
                      }
                      addLabel={
                        grp.harnessLogo
                          ? `New ${grp.label} conversation`
                          : `New conversation in ${grp.label}`
                      }
                      icon={topIcon}
                      label={grp.label}
                      working={groupHasWorking}
                    />
                  )}

                  {!isTopClosed && (
                    <div className={isHarnessDivider ? 'py-1.5 space-y-1.5' : 'mt-0.5 pb-3 space-y-0.5'}>
                      {/* Individual harness pins right below the harness separator (no extra Pinned section) */}
                      {grp.pinnedItems && grp.pinnedItems.length > 0 && (
                        <div className="space-y-0.5">
                          {grp.pinnedItems.map((s) =>
                            renderSessionRow(s, { showLogo: false, showPin: true })
                          )}
                        </div>
                      )}

                      {grp.sections ? (
                        grp.sections.map((sec) => {
                          const isSecClosed = Boolean(collapsed[sec.id]);
                          const secHasWorking = sec.items.some(isSessionOrChildWorking);
                          const isSecUngrouped = sec.label === 'Ungrouped';
                          const isSecDragOver = Boolean(
                            activeDrag?.overValid && activeDrag.overTargetId === sec.id
                          );

                          return (
                            <div
                              key={sec.id}
                              data-drop-section-id={sec.id}
                              className={`relative rounded-lg transition-colors ${
                                isSecDragOver
                                  ? 'bg-indigo-500/10 ring-1 ring-inset ring-indigo-400/45'
                                  : ''
                              }`}
                            >
                              <SectionHeader
                                level={2}
                                accent={grp.harnessLogo || grp.harnessGroup}
                                collapsed={isSecClosed}
                                dropTarget={isSecDragOver}
                                onToggle={() =>
                                  setCollapsed((p) => ({ ...p, [sec.id]: !p[sec.id] }))
                                }
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  openSectionMenu(sec.label, sec.items, e.clientX, e.clientY);
                                }}
                                onAdd={
                                  grp.harnessLogo &&
                                  harnesses.length > 0 &&
                                  !isHarnessAvailableToStart(
                                    harnesses.find((h) => h.id === grp.harnessLogo),
                                    enabledHarnesses
                                  )
                                    ? undefined
                                    : () =>
                                        onNewSession(grp.harnessLogo || filter, {
                                          cwd: resolveGroupCwd(sec.items, isSecUngrouped),
                                        })
                                }
                                addLabel={`New ${grp.label} conversation in ${sec.label}`}
                                label={sec.label}
                                working={secHasWorking}
                              />
                              {!isSecClosed && (
                                <div className="mt-0.5 pb-3 space-y-0.5">
                                  {sec.items.map((s) =>
                                    renderSessionRow(s, { showLogo: false, showPin: Boolean(s.pinned) })
                                  )}
                                  {sec.olderItems && sec.olderItems.length > 0 && (() => {
                                    const isOlderExpanded = Boolean(expandedOlderSections[sec.id]);
                                    return (
                                      <>
                                        {isOlderExpanded && (
                                          <div className="space-y-0.5 opacity-80 hover:opacity-100 transition-opacity">
                                            {sec.olderItems.map((s) =>
                                              renderSessionRow(s, { showLogo: false, showPin: Boolean(s.pinned) })
                                            )}
                                          </div>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setExpandedOlderSections((prev) => ({
                                              ...prev,
                                              [sec.id]: !prev[sec.id],
                                            }))
                                          }
                                          aria-expanded={isOlderExpanded}
                                          className="group/older w-full h-7 px-2.5 mt-0.5 rounded-lg flex items-center gap-1.5 text-[11.5px] font-medium text-ink-faint hover:text-ink-secondary hover:bg-white/[0.03] transition-colors cursor-pointer select-none focus:outline-none focus-visible:shadow-none"
                                        >
                                          <ChevronDown
                                            className={`w-3 h-3 shrink-0 opacity-75 group-hover/older:opacity-100 transition-transform duration-150 ${
                                              isOlderExpanded ? 'rotate-180' : ''
                                            }`}
                                            strokeWidth={2}
                                          />
                                          <span className="tabular-nums shrink-0">
                                            {isOlderExpanded
                                              ? 'Hide older'
                                              : `Show ${sec.olderItems.length} older`}
                                          </span>
                                        </button>
                                      </>
                                    );
                                  })()}
                                </div>
                              )}
                            </div>
                          );
                        })
                      ) : (
                        <div className="space-y-0.5">
                          {(grp.items ?? []).map((s) =>
                            renderSessionRow(s, {
                              showLogo: !grp.harnessLogo && !isSingleHarnessFilter(filter),
                              showPin: Boolean(s.pinned),
                            })
                          )}
                          {grp.olderItems && grp.olderItems.length > 0 && (() => {
                            const isOlderExpanded = Boolean(expandedOlderSections[grp.id]);
                            return (
                              <>
                                {isOlderExpanded && (
                                  <div className="space-y-0.5 opacity-80 hover:opacity-100 transition-opacity">
                                    {grp.olderItems.map((s) =>
                                      renderSessionRow(s, {
                                        showLogo: !grp.harnessLogo && !isSingleHarnessFilter(filter),
                                        showPin: Boolean(s.pinned),
                                      })
                                    )}
                                  </div>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedOlderSections((prev) => ({
                                      ...prev,
                                      [grp.id]: !prev[grp.id],
                                    }))
                                  }
                                  aria-expanded={isOlderExpanded}
                                  className="group/older w-full h-7 px-2.5 mt-0.5 rounded-lg flex items-center gap-1.5 text-[11.5px] font-medium text-ink-faint hover:text-ink-secondary hover:bg-white/[0.03] transition-colors cursor-pointer select-none focus:outline-none focus-visible:shadow-none"
                                >
                                  <ChevronDown
                                    className={`w-3 h-3 shrink-0 opacity-75 group-hover/older:opacity-100 transition-transform duration-150 ${
                                      isOlderExpanded ? 'rotate-180' : ''
                                    }`}
                                    strokeWidth={2}
                                  />
                                  <span className="tabular-nums shrink-0">
                                    {isOlderExpanded
                                      ? 'Hide older'
                                      : `Show ${grp.olderItems.length} older`}
                                  </span>
                                </button>
                              </>
                            );
                          })()}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </div>
        {/* Draggable floating overlay scrollbar thumb (12px hit target, floats above full-bleed headers) */}
        <div
          ref={overlayThumbRef}
          onPointerDown={handleOverlayThumbPointerDown}
          style={{ display: 'none' }}
          className={`group/thumb absolute right-0 top-0 z-30 w-3 flex justify-end pr-[2px] cursor-grab active:cursor-grabbing select-none transition-opacity duration-200 ${
            sidebarThumbDragging
              ? 'opacity-100'
              : 'opacity-0 group-hover/sb:opacity-100 data-[scrolling=true]:opacity-100'
          }`}
        >
          <div
            className={`h-full rounded-full transition-[width,background-color] duration-150 ${
              sidebarThumbDragging
                ? 'w-[6px] bg-white/[0.34]'
                : 'w-[4px] bg-white/[0.18] group-hover/thumb:w-[6px] group-hover/thumb:bg-white/[0.30]'
            }`}
          />
        </div>
      </div>

      {/* Bottom Harness Switcher Bar (Antigravity | Codex | Claude | Muse | Pi) with toggle-to-deselect */}
      {(() => {
        const tabLogoSize = 14;
        return (
          <div className="relative z-10 bg-surface-subtle px-2.5 pt-1.5 pb-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] before:pointer-events-none before:content-[''] before:absolute before:inset-x-0 before:-top-1.5 before:h-1.5 before:bg-gradient-to-t before:from-black/16 before:to-transparent">
            <SegmentedControl<FilterTab>
              variant="gauge"
              className="bg-transparent shadow-none rounded-none !p-0"
              value={filter === 'live' || filter === 'tmux' ? 'all' : filter}
              onChange={(tab) => {
                setFilter((prev) => (prev === tab ? 'all' : tab));
                setHarnessCtxMenu(null);
                dismissUsageHover();
              }}
              onItemMouseEnter={(id, el) => {
                if (!usage || harnessCtxMenu) return;
                const target: HarnessGroup | 'all' = isDockHarnessId(id) ? id : 'all';
                openUsageHover(target, el);
              }}
              onItemMouseLeave={scheduleCloseUsageHover}
              onItemContextMenu={(id, e) => {
                if (!isDockHarnessId(id)) return;
                e.preventDefault();
                e.stopPropagation();
                dismissUsageHover();
                setCtxMenu(null);
                setHarnessCtxMenu({ harness: id, x: e.clientX, y: e.clientY });
              }}
              items={orderGaugeItems([
                {
                  id: 'antigravity',
                  label: 'AGY',
                  icon: <HarnessLogo harness="antigravity" size={tabLogoSize} />,
                  working: workingByHarness.antigravity,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'antigravity')),
                  progress: {
                    value: usage?.antigravity?.barPercent ?? null,
                    tone: 'antigravity',
                    estimated: usage?.antigravity?.barIsEstimated,
                  },
                },
                {
                  id: 'codex',
                  label: 'Codex',
                  icon: <HarnessLogo harness="codex" size={tabLogoSize} />,
                  working: workingByHarness.codex,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'codex')),
                  progress: {
                    value: usage?.codex?.barPercent ?? null,
                    tone: 'codex',
                    estimated: usage?.codex?.barIsEstimated,
                  },
                },
                {
                  id: 'claude',
                  label: 'Claude',
                  icon: <HarnessLogo harness="claude" size={tabLogoSize} />,
                  working: workingByHarness.claude,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'claude')),
                  progress: {
                    value: usage?.claude?.barPercent ?? null,
                    tone: 'claude',
                    estimated: usage?.claude?.barIsEstimated,
                  },
                },
                {
                  id: 'muse',
                  label: 'Muse',
                  // The Muse mark is drawn centered on its 24x24 box and the 16px icon sits
                  // at an integer offset in the 32px gauge, so it needs no pixel nudge.
                  icon: <HarnessLogo harness="muse" size={16} />,
                  working: workingByHarness.muse,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'muse')),
                  progress: {
                    value: usage?.muse?.barPercent ?? null,
                    tone: 'muse',
                    estimated: usage?.muse?.barIsEstimated,
                  },
                },
                {
                  id: 'pi',
                  label: 'Pi',
                  icon: <HarnessLogo harness="pi" size={tabLogoSize} />,
                  working: workingByHarness.pi,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'pi')),
                  progress: {
                    value: usage?.pi?.barPercent ?? null,
                    tone: 'pi',
                    estimated: usage?.pi?.barIsEstimated,
                  },
                },
                {
                  id: 'opencode',
                  label: 'OpenCode',
                  icon: <HarnessLogo harness="opencode" size={tabLogoSize} />,
                  working: workingByHarness.opencode,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'opencode')),
                  progress: {
                    value: usage?.opencode?.barPercent ?? null,
                    tone: 'opencode',
                    estimated: usage?.opencode?.barIsEstimated,
                  },
                },
                {
                  id: 'grok',
                  label: 'Grok',
                  icon: <HarnessLogo harness="grok" size={tabLogoSize} />,
                  working: workingByHarness.grok,
                  notice: harnessUpdateNotice(harnesses.find((h) => h.id === 'grok')),
                  progress: {
                    value: usage?.grok?.barPercent ?? null,
                    tone: 'grok',
                    estimated: usage?.grok?.barIsEstimated,
                  },
                },
              ], harnessOrder, shownHarnesses)}
              canReorder={(id) => id !== 'all'}
              onReorder={(dragged, target) => {
                if (dragged === 'all' || target === 'all') return;
                onChangeHarnessOrder?.(moveHarness(harnessOrder ?? [], dragged as HarnessGroup, target as HarnessGroup));
              }}
            />
          </div>
        );
      })()}

      {hoveredUsage && usage && (
        <HarnessUsageHoverCard
          target={hoveredUsage.target}
          usage={usage}
          detection={
            hoveredUsage.target === 'all' ? undefined : harnesses.find((h) => h.id === hoveredUsage.target)
          }
          anchorRect={hoveredUsage.rect}
          onMouseEnter={cancelCloseUsageHover}
          onMouseLeave={scheduleCloseUsageHover}
        />
      )}

      {/* Floating Pointer-Drag Preview Pill */}
      {activeDrag && (
        <div
          style={{
            left: Math.min(activeDrag.x + 14, window.innerWidth - 240),
            top: Math.min(activeDrag.y + 12, window.innerHeight - 48),
          }}
          className="fixed z-[9999] pointer-events-none max-w-[230px] flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-surface-raised/95 border border-line-strong shadow-xl backdrop-blur-md text-caption text-ink-primary"
        >
          <HarnessLogo harness={activeDrag.harnessGroup} size={13} />
          <span className="truncate font-medium">
            {activeDrag.sessions.length > 1
              ? `${activeDrag.sessions.length} conversations`
              : activeDrag.sessions[0]?.title}
          </span>
          {activeDrag.overTargetId && activeDrag.overValid && activeDrag.overLabel && (
            <Badge tone="accent" size="xs" className="shrink-0">
              → {activeDrag.overLabel}
            </Badge>
          )}
        </div>
      )}

      {/* Harness Dock Right-Click Menu */}
      {harnessCtxMenu && (
        <PopoverSurface
          width="sm"
          onClose={() => setHarnessCtxMenu(null)}
          style={{
            left: Math.min(Math.max(8, harnessCtxMenu.x), Math.max(8, window.innerWidth - 204)),
            bottom: Math.max(8, window.innerHeight - harnessCtxMenu.y),
          }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 space-y-0.5"
        >
          <MenuHeader icon={<HarnessLogo harness={harnessCtxMenu.harness} size={13} />}>
            {DOCK_HARNESS_LABELS[harnessCtxMenu.harness]}
          </MenuHeader>
          {harnesses.length === 0 ||
          isHarnessAvailableToStart(
            harnesses.find((h) => h.id === harnessCtxMenu.harness),
            enabledHarnesses
          ) ? (
            <MenuItem
              icon={<SquarePen className="w-3.5 h-3.5" />}
              onClick={() => {
                const targetHarness = harnessCtxMenu.harness;
                setHarnessCtxMenu(null);
                onNewSession(targetHarness);
              }}
            >
              New session
            </MenuItem>
          ) : isHarnessNeedsLogin(
              harnesses.find((h) => h.id === harnessCtxMenu.harness),
              enabledHarnesses
            ) ? (
            <MenuItem
              icon={<Terminal className="w-3.5 h-3.5" />}
              onClick={() => {
                const targetHarness = harnessCtxMenu.harness;
                setHarnessCtxMenu(null);
                void window.superHarness.controlHarness(targetHarness, 'open_login_terminal');
              }}
            >
              Open terminal to sign in
            </MenuItem>
          ) : null}
        </PopoverSurface>
      )}

      {/* Right-Click / Triple-Dot Context Menu */}
      {ctxMenu && (
        <SidebarContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          targets={ctxMenu.sessions}
          sectionLabel={ctxMenu.sectionLabel}
          availableSections={(() => {
            const group = ctxMenu.sessions[0]?.harnessGroup;
            if (!group || group === 'master') return undefined;
            if (!ctxMenu.sessions.every((t) => t.harnessGroup === group)) return undefined;
            return getAvailableSectionsForHarness(sessions, group);
          })()}
          folders={folders}
          onClose={() => setCtxMenu(null)}
          onClearSelection={() => setSelectedIds(new Set())}
          onOpenInSplit={onOpenInSplit}
          onStartRename={(s) => {
            setRenameDraft(s.title);
            setRenamingId(s.id);
          }}
          onOrganize={onOrganize}
          onArchiveMany={onArchiveMany}
          onFork={onForkSession}
        />
      )}
    </aside>
  );
});

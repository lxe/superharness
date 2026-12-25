import type {
  HarnessGroup,
  SessionFolder,
  SidebarGroupBy,
  UnifiedSession,
} from '../../shared/types';

export type SidebarFilterTab =
  | 'all'
  | 'live'
  | 'codex'
  | 'claude'
  | 'tmux'
  | 'antigravity'
  | 'muse'
  | 'pi'
  | 'opencode'
  | 'grok'
  | 'acp';

export interface SubSection {
  id: string;
  label: string;
  order: number;
  harnessGroup: HarnessGroup;
  items: UnifiedSession[];
  /** Conversations in this section hidden by the active recency filter (expandable inline). */
  olderItems?: UnifiedSession[];
}

export interface TopGroup {
  id: string;
  label: string;
  harnessLogo?: HarnessGroup;
  /** Owning editor/harness when this top-level group is a native harness section (single-harness view). */
  harnessGroup?: HarnessGroup;
  /** Section sort order (used when moving chats into a single-harness native section). */
  sectionOrder?: number;
  /** Custom folder ID when groupBy === 'folders' (`null` for Unfiled). */
  folderId?: string | null;
  /** True when items should render flat at the top with no collapsible header (e.g., native harness pins in single-harness view). */
  headless?: boolean;
  isUngrouped?: boolean;
  /** Natively pinned chats rendered flat directly below a harness separator (no extra Pinned section). */
  pinnedItems?: UnifiedSession[];
  sections?: SubSection[];
  items?: UnifiedSession[];
  /** Conversations in this group hidden by the active recency filter (expandable inline). */
  olderItems?: UnifiedSession[];
}

export interface DragSectionTarget {
  kind: 'native-section' | 'folder';
  sectionLabel: string;
  harnessGroup?: HarnessGroup;
  sectionOrder?: number;
  folderId?: string | null;
}

export function canDropSessionIntoSection(
  dragged: {
    harnessGroup: UnifiedSession['harnessGroup'];
    nativeSection?: string;
    pinned?: boolean;
    folderId?: string | null;
  },
  target: DragSectionTarget
): boolean {
  if (dragged.harnessGroup === 'master') return false;
  if (target.kind === 'native-section') {
    if (!target.harnessGroup || target.harnessGroup !== dragged.harnessGroup) {
      return false;
    }
    const currentSection =
      !dragged.nativeSection || dragged.nativeSection === 'Ungrouped'
        ? 'Ungrouped'
        : dragged.nativeSection;
    if (!dragged.pinned && currentSection === target.sectionLabel) {
      return false;
    }
    return true;
  }
  const currentFolder = dragged.folderId ?? null;
  const targetFolder = target.folderId ?? null;
  return currentFolder !== targetFolder;
}

export interface HarnessSectionOption {
  label: string;
  order: number;
  isUngrouped: boolean;
}

/**
 * Returns all distinct native sections available for a specific harness group,
 * ordered by section order, with `Ungrouped` always available at the end.
 */
export function getAvailableSectionsForHarness(
  sessions: UnifiedSession[],
  harnessGroup: HarnessGroup
): HarnessSectionOption[] {
  const secMap = new Map<string, { order: number; latestUpdatedAt: number }>();

  for (const s of sessions) {
    if (s.harnessGroup !== harnessGroup) continue;
    if (!s.nativeSection || s.nativeSection === 'Ungrouped') continue;
    const order = s.nativeSectionOrder ?? 500;
    const prev = secMap.get(s.nativeSection);
    if (!prev) {
      secMap.set(s.nativeSection, { order, latestUpdatedAt: s.updatedAt });
    } else {
      prev.order = Math.min(prev.order, order);
      prev.latestUpdatedAt = Math.max(prev.latestUpdatedAt, s.updatedAt);
    }
  }

  const named: HarnessSectionOption[] = Array.from(secMap.entries())
    .sort((a, b) => {
      if (a[1].order !== b[1].order) return a[1].order - b[1].order;
      return b[1].latestUpdatedAt - a[1].latestUpdatedAt;
    })
    .map(([label, info]) => ({
      label,
      order: info.order,
      isUngrouped: false,
    }));

  named.push({ label: 'Ungrouped', order: 9999, isUngrouped: true });
  return named;
}

export function isSingleHarnessFilter(filter: SidebarFilterTab): filter is HarnessGroup {
  return (
    filter === 'antigravity' ||
    filter === 'codex' ||
    filter === 'claude' ||
    filter === 'muse' ||
    filter === 'pi' ||
    filter === 'opencode' ||
    filter === 'grok' ||
    filter === 'acp'
  );
}

const HARNESS_DEFS: Array<{ id: HarnessGroup; label: string }> = [
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
  { id: 'muse', label: 'Muse' },
  { id: 'pi', label: 'Pi' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'grok', label: 'Grok' },
  { id: 'acp', label: 'ACP agents' },
];

/** Default harness order; lxe can rearrange it (settings.harnessOrder). */
export const DEFAULT_HARNESS_ORDER: HarnessGroup[] = HARNESS_DEFS.map((d) => d.id);

/** A saved order made complete: known harnesses once each, missing ones appended in default order. */
export function normalizeHarnessOrder(order?: readonly string[] | null): HarnessGroup[] {
  const known = new Set<string>(DEFAULT_HARNESS_ORDER);
  const seen = new Set<string>();
  const out: HarnessGroup[] = [];
  for (const h of order ?? []) {
    if (known.has(h) && !seen.has(h)) {
      seen.add(h);
      out.push(h as HarnessGroup);
    }
  }
  for (const h of DEFAULT_HARNESS_ORDER) if (!seen.has(h)) out.push(h);
  return out;
}

/** Order after dragging `dragged` onto `target`'s position. */
export function moveHarness(order: readonly HarnessGroup[], dragged: HarnessGroup, target: HarnessGroup): HarnessGroup[] {
  const full = normalizeHarnessOrder(order);
  const from = full.indexOf(dragged);
  const to = full.indexOf(target);
  if (from < 0 || to < 0 || from === to) return full;
  const next = full.filter((h) => h !== dragged);
  next.splice(to, 0, dragged);
  return next;
}

function orderedHarnessDefs(order?: readonly string[] | null): Array<{ id: HarnessGroup; label: string }> {
  const byId = new Map(HARNESS_DEFS.map((d) => [d.id, d]));
  return normalizeHarnessOrder(order).map((id) => byId.get(id)!);
}

/**
 * Computes a gentle logarithmic opacity fade for sidebar conversation rows
 * based on how long ago they were active (1.0 for fresh chats, flooring at
 * 0.58 for week+ old threads so they stay cleanly legible).
 */
export function computeThreadRecencyOpacity(updatedAt: number, now = Date.now()): number {
  const ageMin = Math.max(0, (now - updatedAt) / 60_000);
  if (ageMin <= 15) return 1;
  // Smooth log curve from 15m -> 14d (20,160m), mapping [0..1] to [1.0..0.58]
  const minLog = Math.log10(15);
  const maxLog = Math.log10(14 * 24 * 60);
  const t = Math.min(1, Math.max(0, (Math.log10(ageMin) - minLog) / (maxLog - minLog)));
  return Number((1 - t * 0.42).toFixed(3));
}

/**
 * Returns all Superharness top-pinned chats across every harness in strict
 * manual order (never auto-reordering on message activity). Any newly pinned
 * chat not yet in `pinnedOrder` appends stably by creation time / ID.
 */
export function getGlobalPinnedSessions(
  workerSessions: UnifiedSession[],
  pinnedOrder?: readonly string[] | null
): UnifiedSession[] {
  const pinned = workerSessions.filter((s) => s.pinnedToTop);
  const rank = new Map((pinnedOrder ?? []).map((id, i) => [id, i]));
  return [...pinned].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    const ca = a.createdAt || 0;
    const cb = b.createdAt || 0;
    if (ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
}

/** Moves `draggedId` to the position of `targetId` within `ids`. */
export function reorderIds(
  ids: readonly string[],
  draggedId: string,
  targetId: string
): string[] {
  if (draggedId === targetId) return [...ids];
  const list = [...ids];
  const from = list.indexOf(draggedId);
  const to = list.indexOf(targetId);
  if (from === -1 || to === -1) return list;
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  return list;
}

/** Applies a manual group/section order (leaving headless strips on top and unseen groups in relative order). */
export function applyManualGroupOrder(
  groups: TopGroup[],
  manualOrder?: readonly string[] | null
): TopGroup[] {
  if (!manualOrder || manualOrder.length === 0) return groups;
  const rank = new Map(manualOrder.map((id, i) => [id, i]));
  const headless = groups.filter((g) => g.headless);
  const rest = groups.filter((g) => !g.headless);
  const ordered = [...rest].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
  return [...headless, ...ordered];
}

export function buildChildSessionsMap(
  sessions: UnifiedSession[]
): Map<string, UnifiedSession[]> {
  const map = new Map<string, UnifiedSession[]>();
  for (const s of sessions) {
    if (!s.isSubagent || !s.parentSessionId || s.hidden || s.status === 'archived') continue;
    const list = map.get(s.parentSessionId);
    if (list) list.push(s);
    else map.set(s.parentSessionId, [s]);
  }
  for (const list of map.values()) {
    list.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
  }
  return map;
}

export const CHILD_EXPANDED_STORAGE_KEY = 'sh:sidebarChildExpanded';

export function loadChildExpandedOverrides(
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined
): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CHILD_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveChildExpandedOverrides(
  overrides: Record<string, boolean>,
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined
): void {
  if (!storage) return;
  try {
    storage.setItem(CHILD_EXPANDED_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // ignore storage errors
  }
}

export function shouldExpandChildThreads(
  parentId: string,
  children: UnifiedSession[],
  overrides: Record<string, boolean>,
  activeSessionId: string | null,
  splitSessionId?: string | null,
  query?: string
): boolean {
  if (children.length === 0) return false;
  if (query && query.trim()) return true;
  if (parentId in overrides) return Boolean(overrides[parentId]);
  if (activeSessionId && children.some((c) => c.id === activeSessionId)) return true;
  if (splitSessionId && children.some((c) => c.id === splitSessionId)) return true;
  if (children.some((c) => c.status === 'running' || Boolean(c.unread))) return true;
  return children.length <= 3;
}

function sessionMatchesSearchQuery(
  s: UnifiedSession,
  q: string,
  fullTextMatchIds?: ReadonlySet<string>
): boolean {
  if (fullTextMatchIds?.has(s.id)) return true;
  const hay =
    `${s.customTitle || ''} ${s.title} ${s.preview || ''} ${s.summary || ''} ${s.lastUserText || ''} ${s.projectName} ${s.nativeSection || ''} ${s.cwd} ${s.harness} ${s.tmuxSessionName || ''}`.toLowerCase();
  if (hay.includes(q)) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  return terms.length > 1 && terms.every((t) => hay.includes(t));
}

export type ActivityWindowDays = 1 | 7 | 14 | 30 | null;

export const ACTIVITY_WINDOW_STOPS: ReadonlyArray<{
  days: ActivityWindowDays;
  label: string;
  shortLabel: string;
}> = [
  { days: 1, label: '1 day', shortLabel: '1d' },
  { days: 7, label: '1 week', shortLabel: '1w' },
  { days: 14, label: '2 weeks', shortLabel: '2w' },
  { days: 30, label: '1 month', shortLabel: '1m' },
  { days: null, label: 'Any time', shortLabel: 'All' },
];

export function parseActivityWindowDays(raw: string | null | undefined): ActivityWindowDays {
  if (raw === '1') return 1;
  if (raw === '7') return 7;
  if (raw === '14') return 14;
  if (raw === '30') return 30;
  return null;
}

const MS_PER_DAY = 86_400_000;

export function matchesActivityWindow(
  s: UnifiedSession,
  maxInactiveDays: ActivityWindowDays,
  children: readonly UnifiedSession[] = [],
  nowMs: number = Date.now()
): boolean {
  if (maxInactiveDays === null) return true;
  if (s.pinnedToTop || s.pinned) return true;
  if (s.status === 'running' || s.status === 'waiting_input') return true;
  const cutoff = nowMs - maxInactiveDays * MS_PER_DAY;
  if ((s.updatedAt || 0) >= cutoff) return true;
  return children.some(
    (c) => c.status === 'running' || c.status === 'waiting_input' || (c.updatedAt || 0) >= cutoff
  );
}

export function filterSidebarSessions(
  workerSessions: UnifiedSession[],
  filter: SidebarFilterTab,
  query: string,
  childrenByParentId?: Map<string, UnifiedSession[]>,
  maxInactiveDays: ActivityWindowDays = null,
  nowMs: number = Date.now(),
  fullTextMatchIds?: ReadonlySet<string>
): UnifiedSession[] {
  const q = query.trim().toLowerCase();
  return workerSessions.filter((s) => {
    const children = childrenByParentId?.get(s.id) ?? [];
    if (filter === 'live' && !s.isLive && !children.some((c) => c.isLive || c.status === 'running')) return false;
    if (filter === 'codex' && s.harness !== 'codex') return false;
    if (filter === 'claude' && s.harnessGroup !== 'claude') return false;
    if (filter === 'tmux' && s.harness !== 'claude-tmux') return false;
    if (filter === 'antigravity' && s.harness !== 'antigravity') return false;
    if (filter === 'muse' && s.harness !== 'muse') return false;
    if (filter === 'pi' && s.harnessGroup !== 'pi') return false;
    if (filter === 'opencode' && s.harnessGroup !== 'opencode') return false;
    if (filter === 'grok' && s.harnessGroup !== 'grok') return false;
    if (!q && !matchesActivityWindow(s, maxInactiveDays, children, nowMs)) return false;
    if (q) {
      if (
        !sessionMatchesSearchQuery(s, q, fullTextMatchIds) &&
        !children.some((c) => sessionMatchesSearchQuery(c, q, fullTextMatchIds))
      ) {
        return false;
      }
    }
    return true;
  });
}

function splitNativePinnedAndSections(
  hId: HarnessGroup,
  hItems: UnifiedSession[]
): { pinnedItems: UnifiedSession[]; sections: SubSection[] } {
  const pinnedItems: UnifiedSession[] = [];
  const secMap = new Map<string, { order: number; items: UnifiedSession[] }>();

  for (const s of hItems) {
    if (s.pinned) {
      pinnedItems.push(s);
      continue;
    }
    const isUnfiled = !s.nativeSection || s.nativeSection === 'Ungrouped';
    const sec = isUnfiled ? 'Ungrouped' : s.nativeSection!;
    const order = isUnfiled ? 9999 : (s.nativeSectionOrder ?? 500);
    if (!secMap.has(sec)) secMap.set(sec, { order, items: [] });
    const entry = secMap.get(sec)!;
    entry.order = Math.min(entry.order, order);
    entry.items.push(s);
  }

  pinnedItems.sort((a, b) => b.updatedAt - a.updatedAt);

  const sections: SubSection[] = Array.from(secMap.entries())
    .map(([label, info]) => ({
      id: `${hId}:${label}`,
      label,
      order: info.order,
      harnessGroup: hId,
      items: info.items,
    }))
    .sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return (b.items[0]?.updatedAt ?? 0) - (a.items[0]?.updatedAt ?? 0);
    });

  return { pinnedItems, sections };
}

/**
 * Pure grouping & ordering logic for the scrollable conversation list below
 * the harness switcher across all 5 view modes (`native`, `harness`, `project`,
 * `folders`, `recent`).
 *
 * - Global Superharness top-pinned chats (`pinnedToTop`) are excluded here
 *   because they live permanently above the harness switcher across all tabs.
 * - Individual harness pins (`pinned`) float directly below their harness
 *   header (or at the top of a single-harness tab) with no extra "Pinned" section.
 */
export function groupSessionsForSidebar(
  filtered: UnifiedSession[],
  groupBy: SidebarGroupBy,
  folders: SessionFolder[],
  filter: SidebarFilterTab,
  harnessOrder?: readonly string[] | null
): TopGroup[] {
  const harnessDefs = orderedHarnessDefs(harnessOrder);
  const rest = filtered.filter((s) => !s.pinnedToTop);

  if (groupBy === 'recent') {
    return rest.length > 0 ? [{ id: 'recent', label: 'Conversations', items: rest }] : [];
  }

  if (groupBy === 'native') {
    // Single-harness tab: native harness pins sit flat at the top (no Pinned header),
    // followed directly by the harness's project / native sections.
    if (
      filter === 'antigravity' ||
      filter === 'codex' ||
      filter === 'claude' ||
      filter === 'muse' ||
      filter === 'pi' ||
      filter === 'opencode' ||
      filter === 'grok'
    ) {
      const { pinnedItems, sections } = splitNativePinnedAndSections(filter, rest);
      const out: TopGroup[] = [];
      if (pinnedItems.length > 0) {
        out.push({
          id: `${filter}:native-pinned`,
          label: 'Pinned',
          headless: true,
          items: pinnedItems,
        });
      }
      for (const sec of sections) {
        out.push({
          id: sec.id,
          label: sec.label,
          harnessGroup: filter,
          sectionOrder: sec.order,
          isUngrouped: sec.label === 'Ungrouped',
          items: sec.items,
        });
      }
      return out;
    }

    const out: TopGroup[] = [];
    for (const h of harnessDefs) {
      const hItems = rest.filter((s) => s.harnessGroup === h.id);
      if (hItems.length === 0) continue;
      const { pinnedItems, sections } = splitNativePinnedAndSections(h.id, hItems);
      out.push({
        id: `harness:${h.id}`,
        label: h.label,
        harnessLogo: h.id,
        pinnedItems: pinnedItems.length > 0 ? pinnedItems : undefined,
        sections,
      });
    }
    return out;
  }

  if (groupBy === 'harness') {
    return harnessDefs.map((d) => {
      const hItems = rest
        .filter((s) => s.harnessGroup === d.id)
        .sort((a, b) => {
          if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
          return b.updatedAt - a.updatedAt;
        });
      return {
        id: `flat-h:${d.id}`,
        label: d.label,
        harnessLogo: d.id,
        items: hItems,
      };
    }).filter((g) => (g.items?.length ?? 0) > 0);
  }

  if (groupBy === 'folders') {
    const out: TopGroup[] = [];
    const pinned = rest.filter((s) => s.pinned).sort((a, b) => b.updatedAt - a.updatedAt);
    if (pinned.length > 0) {
      out.push({ id: 'harness-pinned-flat', label: 'Pinned', headless: true, items: pinned });
    }
    const folderMap = new Map<string, UnifiedSession[]>();
    for (const f of folders) folderMap.set(f.id, []);
    const unfiled: UnifiedSession[] = [];
    for (const s of rest) {
      if (s.pinned) continue;
      if (s.folderId && folderMap.has(s.folderId)) folderMap.get(s.folderId)!.push(s);
      else unfiled.push(s);
    }
    for (const f of folders) {
      const items = folderMap.get(f.id) ?? [];
      if (items.length > 0) out.push({ id: f.id, label: f.name, folderId: f.id, items });
    }
    if (unfiled.length > 0) {
      out.push({ id: 'unfiled', label: 'Conversations', folderId: null, items: unfiled });
    }
    return out;
  }

  // Unified cross-harness by Project: same-named sections from every harness coalesce into one group.
  // Detect any home-directory usernames present across sessions so e.g. `/home/<user>` ("<user>")
  // and `~` ("Home (~)") coalesce into one `Home (~)` group.
  const knownHomeUsernames = new Set<string>();
  for (const s of rest) {
    const u = homeUsernameFromPath(s.cwd);
    if (u) knownHomeUsernames.add(u.toLowerCase());
  }
  const projMap = new Map<string, { label: string; fromSection: boolean; items: UnifiedSession[] }>();
  for (const s of rest) {
    const { key, label, fromSection } = projectGroupFor(s, knownHomeUsernames);
    let entry = projMap.get(key);
    if (!entry) {
      entry = { label, fromSection, items: [] };
      projMap.set(key, entry);
    } else if (fromSection && !entry.fromSection) {
      // A named section's spelling wins over a folder-derived project name.
      entry.label = label;
      entry.fromSection = true;
    }
    entry.items.push(s);
  }
  return Array.from(projMap.entries())
    .map(([key, { label, items }]) => ({ id: `proj:${key}`, label, items }))
    .sort((a, b) => (b.items[0]?.updatedAt ?? 0) - (a.items[0]?.updatedAt ?? 0));
}

const HOME_DIR_PATH_RE = /^(?:~|\/(?:home|Users)\/([^/]+)|[A-Za-z]:[\\/]+Users[\\/]+([^\\/]+))$/;
const HOME_LABEL_RE = /^(?:home\s*\(~\)|~\s*\(home\)|~|home)$/i;

/** Extracts the username when `cwd` points directly at a user's home directory (Linux/macOS/Windows). */
export function homeUsernameFromPath(cwd?: string | null): string | null {
  if (!cwd) return null;
  const normalized = cwd.trim().replace(/[\\/]+$/, '');
  const m = normalized.match(HOME_DIR_PATH_RE);
  if (!m) return null;
  return (m[1] || m[2] || '').trim() || null;
}

/** True when `label` refers to the user's home directory (`Home (~)`, `~`, or the home dir's username). */
export function isHomeProjectLabel(
  label: string,
  cwd?: string | null,
  knownHomeUsernames?: ReadonlySet<string>
): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (HOME_LABEL_RE.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  const cwdUser = homeUsernameFromPath(cwd);
  if (cwdUser && lower === cwdUser.toLowerCase()) return true;
  if (knownHomeUsernames && knownHomeUsernames.has(lower)) return true;
  return false;
}

/** Folds case, spaces and underscores so "BlueBubbles Native" and "bluebubbles_native" match "bluebubbles-native". */
export function normalizeProjectKey(name: string): string {
  const trimmed = name.trim();
  if (HOME_LABEL_RE.test(trimmed)) return 'home';
  return trimmed
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

/**
 * The Project view group of a session: its section (assigned with sh_organize move_section, or the
 * harness's own section) when it has one, otherwise the project derived from its working folder.
 * Home-directory aliases (`~`, `Home (~)`, `~ (Home)`, and a section named after the home directory's
 * username like `/home/alice` → `alice`) coalesce into a single `Home (~)` group.
 */
export function projectGroupFor(
  s: UnifiedSession,
  knownHomeUsernames?: ReadonlySet<string>
): { key: string; label: string; fromSection: boolean } {
  const section = s.nativeSection?.trim();
  if (section && section !== 'Ungrouped' && section !== 'Pinned') {
    if (isHomeProjectLabel(section, s.cwd, knownHomeUsernames)) {
      return { key: 'home', label: 'Home (~)', fromSection: false };
    }
    return { key: normalizeProjectKey(section), label: section, fromSection: true };
  }
  const label = s.projectName?.trim() || 'General';
  if (isHomeProjectLabel(label, s.cwd, knownHomeUsernames)) {
    return { key: 'home', label: 'Home (~)', fromSection: false };
  }
  return { key: normalizeProjectKey(label), label, fromSection: false };
}

/**
 * Partitions already-grouped (and sorted) sidebar sections into recent (`items`)
 * and activity-hidden (`olderItems`) slices when `maxInactiveDays` is active.
 *
 * - Sections with at least one recent/pinned/active item stay visible and carry
 *   their `olderItems` for per-section inline disclosure (`Show N older` / `Hide older`).
 * - Completely stale sections stay hidden unless every non-headless section in
 *   the view would otherwise be empty (or the user already expanded that section),
 *   so the user is never stranded on a blank list when older chats exist.
 */
export function partitionGroupsByActivityWindow(
  groups: TopGroup[],
  maxInactiveDays: ActivityWindowDays,
  childrenByParentId?: Map<string, UnifiedSession[]>,
  expandedOlderSections?: Record<string, boolean>,
  nowMs: number = Date.now()
): TopGroup[] {
  if (maxInactiveDays === null) return groups;

  const splitList = (list: UnifiedSession[]): { recent: UnifiedSession[]; older: UnifiedSession[] } => {
    const recent: UnifiedSession[] = [];
    const older: UnifiedSession[] = [];
    for (const s of list) {
      const children = childrenByParentId?.get(s.id) ?? [];
      if (matchesActivityWindow(s, maxInactiveDays, children, nowMs)) {
        recent.push(s);
      } else {
        older.push(s);
      }
    }
    return { recent, older };
  };

  const partitioned: Array<{ group: TopGroup; hasRecent: boolean; hasOlder: boolean; isExpanded: boolean }> =
    groups.map((grp) => {
      if (grp.headless) {
        return { group: grp, hasRecent: (grp.items?.length ?? 0) > 0, hasOlder: false, isExpanded: false };
      }
      if (grp.sections) {
        const mappedSections = grp.sections.map((sec) => {
          const { recent, older } = splitList(sec.items);
          return {
            sec: {
              ...sec,
              items: recent,
              olderItems: older.length > 0 ? older : undefined,
            },
            hasRecent: recent.length > 0,
            hasOlder: older.length > 0,
            isExpanded: Boolean(expandedOlderSections?.[sec.id]),
          };
        });
        const anyRecentInSections = mappedSections.some((m) => m.hasRecent);
        const keptSections = mappedSections
          .filter((m) => m.hasRecent || m.isExpanded)
          .map((m) => m.sec);
        const allNonEmptySections = mappedSections
          .filter((m) => m.hasRecent || m.hasOlder)
          .map((m) => m.sec);
        const hasPinned = (grp.pinnedItems?.length ?? 0) > 0;
        const hasRecent = hasPinned || anyRecentInSections;
        const hasOlder = mappedSections.some((m) => m.hasOlder);
        const isExpanded = mappedSections.some((m) => m.isExpanded);
        return {
          group: {
            ...grp,
            sections: hasRecent || isExpanded ? keptSections : allNonEmptySections,
          },
          hasRecent,
          hasOlder,
          isExpanded,
        };
      }
      const { recent, older } = splitList(grp.items ?? []);
      const hasPinned = (grp.pinnedItems?.length ?? 0) > 0;
      const isExpanded = Boolean(expandedOlderSections?.[grp.id]);
      return {
        group: {
          ...grp,
          items: recent,
          olderItems: older.length > 0 ? older : undefined,
        },
        hasRecent: hasPinned || recent.length > 0,
        hasOlder: older.length > 0,
        isExpanded,
      };
    });

  const anyVisibleNonHeadless = partitioned.some(
    (p) => !p.group.headless && (p.hasRecent || p.isExpanded)
  );
  if (anyVisibleNonHeadless) {
    return partitioned
      .filter((p) => p.group.headless || p.hasRecent || p.isExpanded)
      .map((p) => p.group);
  }
  // Every non-headless group only has older chats: keep them with `items: []` + `olderItems`
  // so the user can expand older conversations right inside each section.
  return partitioned
    .filter((p) => p.group.headless || p.hasRecent || p.hasOlder)
    .map((p) => p.group);
}

/**
 * Flattens currently expanded sidebar groups into exact rendered top-to-bottom
 * order (used for Shift+Click range multi-selection).
 */
export function flattenVisibleSessions(
  topGroups: TopGroup[],
  collapsed: Record<string, boolean>,
  globalPinned: UnifiedSession[] = [],
  expandedOlderSections?: Record<string, boolean>
): UnifiedSession[] {
  const list: UnifiedSession[] = [...globalPinned];
  for (const grp of topGroups) {
    if (!grp.headless && collapsed[grp.id]) continue;
    if (grp.pinnedItems && grp.pinnedItems.length > 0) {
      list.push(...grp.pinnedItems);
    }
    if (grp.sections) {
      for (const sec of grp.sections) {
        if (collapsed[sec.id]) continue;
        list.push(...sec.items);
        if (expandedOlderSections?.[sec.id] && sec.olderItems?.length) {
          list.push(...sec.olderItems);
        }
      }
    } else if (grp.items) {
      list.push(...grp.items);
      if (expandedOlderSections?.[grp.id] && grp.olderItems?.length) {
        list.push(...grp.olderItems);
      }
    }
  }
  return list;
}

/** How threads are ordered inside each sidebar group. 'native' keeps each harness's own order. */
export type SidebarSortBy = 'native' | 'active' | 'created';

export const SIDEBAR_SORT_OPTIONS: Array<[SidebarSortBy, string]> = [
  ['native', 'Native order'],
  ['active', 'Last active'],
  ['created', 'Newest first'],
];

/**
 * Reorder grouped sidebar threads by last activity or creation time. Sections and groups
 * move too, ordered by their newest thread; headless pinned rows stay on top.
 */
export function sortSidebarGroups(groups: TopGroup[], sortBy: SidebarSortBy): TopGroup[] {
  if (sortBy === 'native') return groups;
  const key = (s: UnifiedSession) => (sortBy === 'active' ? s.updatedAt : s.createdAt) || 0;
  const sortItems = (items: UnifiedSession[]) =>
    [...items].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return key(b) - key(a);
    });
  const newest = (items: UnifiedSession[]) => items.reduce((m, s) => Math.max(m, key(s)), 0);

  const sorted = groups.map((g) => {
    // Keep headless pinned strips and per-harness pinnedItems in their manual/stable order
    if (g.headless) return g;
    const sections = g.sections
      ?.map((sec) => ({ ...sec, items: sortItems(sec.items) }))
      .sort((a, b) => newest(b.items) - newest(a.items));
    return {
      ...g,
      items: g.items ? sortItems(g.items) : undefined,
      sections,
    };
  });
  const groupNewest = (g: TopGroup) =>
    Math.max(
      newest(g.items ?? []),
      newest(g.pinnedItems ?? []),
      ...(g.sections ?? []).map((sec) => newest(sec.items))
    );
  const headless = sorted.filter((g) => g.headless);
  const rest = sorted.filter((g) => !g.headless);
  // Top-level harness sections and custom folders always preserve their manual order.
  const isHarnessTopLevel = rest.length > 0 && rest.every((g) => Boolean(g.harnessLogo));
  const isCustomFoldersTopLevel = rest.length > 0 && rest.every((g) => g.folderId !== undefined);
  const orderedRest =
    isHarnessTopLevel || isCustomFoldersTopLevel
      ? rest
      : [...rest].sort((a, b) => groupNewest(b) - groupNewest(a));
  return [...headless, ...orderedRest];
}

/**
 * Short badge for the machine a session runs on: the last octet of an IPv4 address
 * (`192.168.0.3` -> `.3`), otherwise the first label of the host name.
 */
export function hostBadgeLabel(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const host = address.replace(/^.*@/, '');
  const v4 = host.match(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.(\d{1,3})$/);
  if (v4) return `.${v4[1]}`;
  return host.split('.')[0].slice(0, 8);
}

/**
 * Orders sidebar search results by the index's relevance score (title matches first,
 * whole words above partial ones). A parent ranks by its best-matching child thread.
 * Sessions the index didn't return but the local text filter kept come last, newest first.
 */
export function rankSearchResults(
  sessions: UnifiedSession[],
  hitsById: ReadonlyMap<string, { score: number }>,
  childrenByParentId?: Map<string, UnifiedSession[]>
): UnifiedSession[] {
  const scoreOf = (s: UnifiedSession): number => {
    let best = hitsById.get(s.id)?.score ?? -1;
    for (const c of childrenByParentId?.get(s.id) ?? []) {
      const cs = hitsById.get(c.id)?.score;
      if (cs !== undefined && cs > best) best = cs;
    }
    return best;
  };
  return sessions
    .map((s) => ({ s, score: scoreOf(s) }))
    .sort((a, b) => b.score - a.score || (b.s.updatedAt || 0) - (a.s.updatedAt || 0))
    .map((x) => x.s);
}

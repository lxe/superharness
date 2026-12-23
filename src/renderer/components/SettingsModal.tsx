import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FolderOpen,
  GripVertical,
  Mic,
  Smartphone,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DetectedSystemApps,
  ExternalAppsSettings,
  HarnessDetection,
  HarnessGroup,
  OrganizeAction,
  SidebarGroupBy,
  StartAtLoginState,
  SummarizerUsageStats,
  SuperHarnessSettings,
  SuperHarnessState,
} from '../../shared/types';
import {
  getAvailableMasterHarnesses,
  getHarnessEnableSwitchState,
  getNeedsLoginHarnesses,
  MASTER_ENGINE_HARNESSES,
  resolveMasterHarness,
} from '../../shared/harnessAvailability';
import {
  Button,
  Checkbox,
  ChoicePills,
  IconButton,
  Input,
  Modal,
  Select,
  SettingsGroup,
  SettingsRow,
  Switch,
  UnitNumberInput,
} from '../ui';
import { DictationSettingsPane } from './DictationSettingsPane';
import { ShortcutRecorder, SingleKeyRecorder } from './ShortcutRecorder';
import { MobileSettingsPane } from './MobileSettingsPane';
import {
  DEFAULT_DICTATION_SHORTCUT,
  defaultPushToTalkKey,
  isMacPlatform,
  pushToTalkKeyLabel,
  resolveEffectivePushToTalkKey,
} from '../utils/shortcut';
import { HarnessLogo } from './HarnessLogo';
import { AcpAgentsEditor } from './AcpAgentsEditor';
import { SuperHarnessMark } from './SuperHarnessMark';
import { HarnessUpdateAction, HarnessUpdateDetails, HarnessUpdateStatus } from './HarnessUpdateControls';
import { useHarnessUpdateJobs } from '../utils/harnessUpdates';

/** The Electron app, not the browser page the web server serves. */
const IS_DESKTOP_APP = typeof navigator !== 'undefined' && /\bElectron\//.test(navigator.userAgent);
const IS_MAC_APP = IS_DESKTOP_APP && /Mac/i.test(navigator.userAgent);

export type SettingsTab = 'workspace' | 'apps' | 'dictation' | 'mobile' | 'harnesses' | 'master';

interface Props {
  harnesses: HarnessDetection[];
  state: SuperHarnessState;
  controlPort: number;
  initialTab?: SettingsTab;
  onClose: () => void;
  onRefresh: () => void;
  onUpdateSettings: (patch: Partial<SuperHarnessSettings>) => void;
  onOrganize: (actions: OrganizeAction[]) => void;
}

interface NavItem {
  id: SettingsTab;
  label: string;
  section: 'General' | 'Agents';
  keywords: string;
  Icon: React.FC<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  {
    id: 'workspace',
    label: 'Workspace',
    section: 'General',
    keywords: 'sidebar group conversations archived hidden folders directory poll refresh',
    Icon: Sliders,
  },
  {
    id: 'apps',
    label: 'Apps and preview',
    section: 'General',
    keywords: 'editor terminal file manager links click previewer',
    Icon: AppWindow,
  },
  {
    id: 'dictation',
    label: 'Dictation',
    section: 'General',
    keywords: 'dictation voice speech microphone mic transcription whisper yapyap server shortcut',
    Icon: Mic,
  },
  {
    id: 'mobile',
    label: 'Mobile',
    section: 'General',
    keywords: 'mobile phone iphone ios pair pairing qr code tailscale bonjour lan devices revoke port',
    Icon: Smartphone,
  },
  {
    id: 'harnesses',
    label: 'Harnesses',
    section: 'Agents',
    keywords: 'codex claude antigravity remote control daemon binary version',
    Icon: Cpu,
  },
  {
    id: 'master',
    label: 'Master agent',
    section: 'Agents',
    keywords: 'orchestrator model mcp api control plane working directory',
    Icon: Sparkles,
  },
];

const POLL_OPTIONS = [
  { value: 1000, label: '1s' },
  { value: 5000, label: '5s' },
  { value: 30000, label: '30s' },
  { value: 0, label: 'Off' },
];

function normalizePollChoice(ms: number): number {
  if (ms === 0) return 0;
  if (ms <= 2000) return 1000;
  if (ms <= 12000) return 5000;
  return 30000;
}

function formatScannedAgo(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}

const HARNESS_DISPLAY_NAMES: Record<HarnessGroup, string> = {
  acp: 'ACP agents (Gemini CLI, …)',
  codex: 'OpenAI Codex',
  claude: 'Claude',
  antigravity: 'Google Antigravity',
  muse: 'Muse (Meta)',
  pi: 'Pi',
  opencode: 'OpenCode',
  grok: 'Grok Build (xAI)',
};

function formatHarnessVersion(raw?: string | null): string | null {
  if (!raw) return null;
  const verMatch = raw.match(/\d+\.\d+(?:\.\d+)?/);
  if (verMatch) return verMatch[0];
  const first = raw.split(' ')[0]?.trim();
  return first && !/^(codex|claude|agy)/i.test(first) ? first : null;
}

function shortenHome(p: string): string {
  return p.replace(/^\/home\/[^/]+/, '~').replace(/^\/Users\/[^/]+/, '~');
}

export const SettingsModal: React.FC<Props> = ({
  harnesses,
  state,
  controlPort,
  initialTab = 'workspace',
  onClose,
  onRefresh,
  onUpdateSettings,
  onOrganize,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [navSearch, setNavSearch] = useState('');
  const [systemApps, setSystemApps] = useState<DetectedSystemApps | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [summaryRefreshing, setSummaryRefreshing] = useState(false);
  const [summaryRefreshNote, setSummaryRefreshNote] = useState<string | null>(null);
  const [summaryStats, setSummaryStats] = useState<SummarizerUsageStats | null>(null);
  const [busyHarness, setBusyHarness] = useState<string | null>(null);
  /** Harness whose one-time config change (HarnessDetection.setup) is being confirmed. */
  const [setupFor, setSetupFor] = useState<HarnessGroup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const updates = useHarnessUpdateJobs();
  const [updateErrors, setUpdateErrors] = useState<Partial<Record<HarnessGroup, string>>>({});
  const startUpdate = (id: HarnessGroup) => {
    setUpdateErrors((prev) => ({ ...prev, [id]: undefined }));
    void updates.start(id).then((error) => {
      if (error) setUpdateErrors((prev) => ({ ...prev, [id]: error }));
    });
  };
  const [copiedBin, setCopiedBin] = useState<string | null>(null);
  const [expandedHarness, setExpandedHarness] = useState<Record<string, boolean>>({});
  const [scannedAt, setScannedAt] = useState<number>(() => Date.now());

  // Folder inline creation, rename & drag reorder
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameFolderDraft, setRenameFolderDraft] = useState('');
  const [dragFolderId, setDragFolderId] = useState<string | null>(null);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [startAtLogin, setStartAtLoginState] = useState<StartAtLoginState | null>(null);
  const [startAtLoginError, setStartAtLoginError] = useState<string | null>(null);

  useEffect(() => {
    if (IS_DESKTOP_APP && window.superHarness?.getStartAtLogin) {
      void window.superHarness.getStartAtLogin().then(setStartAtLoginState).catch(() => {});
    }
    if (typeof window !== 'undefined' && window.superHarness?.getSystemApps) {
      void window.superHarness.getSystemApps().then(setSystemApps);
    }
    if (typeof window !== 'undefined' && window.superHarness?.getSummaryStats) {
      void window.superHarness.getSummaryStats().then(setSummaryStats).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // The setup dialog closes itself on Escape; Settings stays open behind it.
        if (setupFor) return;
        if (renamingFolderId) {
          setRenamingFolderId(null);
        } else if (addingFolder) {
          setAddingFolder(false);
        } else {
          onClose();
        }
      } else if (
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, renamingFolderId, addingFolder, setupFor]);

  const { settings, folders, overrides } = state;
  const updateApps = (patch: Partial<ExternalAppsSettings>) => {
    onUpdateSettings({ apps: { ...settings.apps, ...patch } });
  };

  // Count conversations assigned to each custom folder
  const folderCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const ov of Object.values(overrides || {})) {
      if (ov.folderId) {
        map.set(ov.folderId, (map.get(ov.folderId) ?? 0) + 1);
      }
    }
    return map;
  }, [overrides]);

  const filteredNavItems = useMemo(() => {
    const q = navSearch.trim().toLowerCase();
    if (!q) return NAV_ITEMS;
    return NAV_ITEMS.filter(
      (n) => n.label.toLowerCase().includes(q) || n.keywords.toLowerCase().includes(q)
    );
  }, [navSearch]);

  const handleControl = async (
    harness: HarnessGroup,
    action: 'start_remote' | 'stop_remote' | 'open_login_terminal'
  ) => {
    setBusyHarness(`${harness}:${action}`);
    setActionMsg(null);
    try {
      const res = await window.superHarness.controlHarness(harness, action);
      setActionMsg(
        res.ok
          ? res.output || `${harness} ${action} succeeded`
          : `Error: ${res.error || 'failed'}`
      );
      onRefresh();
    } catch (err) {
      setActionMsg(`Error: ${err instanceof Error ? err.message : String(err)}`);
      onRefresh();
    } finally {
      setBusyHarness(null);
    }
  };

  const handleCopyPath = (id: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedBin(id);
    setTimeout(() => setCopiedBin((cur) => (cur === id ? null : cur)), 1400);
  };

  const handlePickMasterCwd = async () => {
    const dir = await window.superHarness.pickDirectory();
    if (dir) onUpdateSettings({ master: { ...settings.master, cwd: dir } });
  };

  const handlePickDefaultCwd = async () => {
    const dir = await window.superHarness.pickDirectory();
    if (dir) onUpdateSettings({ defaultNewSessionCwd: dir });
  };

  const handleCreateFolder = () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    onOrganize([{ type: 'create_folder', folderName: trimmed }]);
    setNewFolderName('');
    setAddingFolder(false);
  };

  const handleCommitRenameFolder = (folderId: string) => {
    const trimmed = renameFolderDraft.trim();
    if (trimmed) {
      onOrganize([{ type: 'rename_folder', folderId, folderName: trimmed }]);
    }
    setRenamingFolderId(null);
  };

  const handleDropFolder = (targetId: string) => {
    if (!dragFolderId || dragFolderId === targetId) {
      setDragFolderId(null);
      setDragOverFolderId(null);
      return;
    }
    const orderedIds = folders.map((f) => f.id);
    const fromIdx = orderedIds.indexOf(dragFolderId);
    const toIdx = orderedIds.indexOf(targetId);
    if (fromIdx !== -1 && toIdx !== -1) {
      orderedIds.splice(fromIdx, 1);
      orderedIds.splice(toIdx, 0, dragFolderId);
      onOrganize([{ type: 'reorder_folders', folderIds: orderedIds }]);
    }
    setDragFolderId(null);
    setDragOverFolderId(null);
  };

  const installedCount = harnesses.filter((h) => h.installed).length;
  const activeMeta = NAV_ITEMS.find((n) => n.id === tab)!;

  return (
    <div
      onClick={onClose}
      className="sh-no-drag fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-5"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Superharness Settings"
        onClick={(e) => e.stopPropagation()}
        className="w-[880px] max-w-[92vw] h-[640px] max-h-[86vh] rounded-2xl border border-line-subtle bg-surface-canvas shadow-[0_24px_64px_-12px_rgba(0,0,0,0.8)] flex overflow-hidden select-none"
      >
        {/* Left Navigation Rail */}
        <aside className="w-60 shrink-0 bg-surface-rail border-r border-line-hairline flex flex-col">
          <div className="px-4 pt-5 pb-4">
            <div className="h-9 pl-3 pr-1.5 rounded-xl bg-surface-popover sh-shadow-card focus-within:bg-surface-raised/85 focus-within:sh-shadow-card-focus transition-all flex items-center gap-2">
              <Search className="w-3.5 h-3.5 text-ink-faint shrink-0" strokeWidth={1.75} />
              <input
                ref={searchInputRef}
                value={navSearch}
                onChange={(e) => setNavSearch(e.target.value)}
                placeholder="Search settings…"
                className="flex-1 min-w-0 bg-transparent text-[13.5px] leading-normal text-ink-primary placeholder:text-ink-faint focus:outline-none focus-visible:shadow-none"
              />
              {navSearch ? (
                <IconButton size="xs" label="Clear search" onClick={() => setNavSearch('')}>
                  <X className="w-3.5 h-3.5" />
                </IconButton>
              ) : (
                <kbd
                  aria-label="/"
                  className="w-6 h-6 inline-flex items-center justify-center rounded-lg bg-white/[0.06] text-ink-faint shrink-0"
                >
                  {/* Drawn, not typed: a font's "/" sits high in its line box and never centers. */}
                  <svg viewBox="0 0 12 12" className="w-3 h-3" aria-hidden="true">
                    <path
                      d="M7.75 2 4.25 10"
                      stroke="currentColor"
                      strokeWidth={1.4}
                      strokeLinecap="round"
                    />
                  </svg>
                </kbd>
              )}
            </div>
          </div>

          <nav className="flex-1 px-3 pb-4 space-y-5 overflow-y-auto">
            {(['General', 'Agents'] as const).map((section) => {
              const items = filteredNavItems.filter((n) => n.section === section);
              if (items.length === 0) return null;
              return (
                <div key={section} className="space-y-1">
                  <div className="px-2.5 pb-1 text-micro font-medium text-ink-faint">
                    {section}
                  </div>
                  {items.map(({ id, label, Icon }) => {
                    const active = tab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setTab(id)}
                        className={`w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-label transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none ${
                          active
                            ? 'bg-white/[0.1] text-ink-primary font-medium'
                            : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.05]'
                        }`}
                      >
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-ink-primary' : 'text-ink-faint'
                          }`}
                        />
                        <span className="truncate flex-1 text-left">{label}</span>
                        {id === 'harnesses' && (
                          <span className="text-micro tabular-nums text-ink-faint">
                            {installedCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>

          {/* Undulating porcelain sculptural mark in the lower sidebar */}
          <div className="px-4 pb-8 pt-4 flex items-center justify-center select-none">
            <SuperHarnessMark
              size={108}
              animated
              className="text-ink-secondary/70 hover:text-ink-primary transition-colors duration-300"
            />
          </div>
        </aside>

        {/* Right Content Pane */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Pane Header — equalized 24px top / 32px horizontal breathing room */}
          <div className="px-8 pt-6 pb-5 flex items-start justify-between gap-4 shrink-0">
            <div className="min-w-0 pt-0.5">
              <h3 className="text-[19px] font-semibold text-ink-primary tracking-tight leading-tight">
                {activeMeta.label}
              </h3>
              {tab === 'harnesses' && (
                <p className="text-caption text-ink-faint mt-1">
                  {installedCount} detected · scanned {formatScannedAgo(scannedAt)}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              {tab === 'harnesses' && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setScannedAt(Date.now());
                    onRefresh();
                    void window.superHarness.checkHarnessUpdates();
                  }}
                  iconLeft={<RefreshCw className="w-3.5 h-3.5" />}
                >
                  Rescan
                </Button>
              )}
              <IconButton
                size="md"
                label="Close settings (Esc)"
                onClick={onClose}
                className="-mr-1.5"
              >
                <X className="w-4 h-4" />
              </IconButton>
            </div>
          </div>

          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto px-8 pb-8 pt-0 space-y-8">
            {actionMsg && (
              <div className="rounded-xl bg-surface-subtle sh-shadow-card px-3.5 py-2.5 text-caption text-ink-secondary font-mono flex items-start justify-between gap-2">
                <span className="break-words min-w-0">{actionMsg}</span>
                <IconButton size="xs" label="Dismiss" onClick={() => setActionMsg(null)}>
                  <X className="w-3 h-3" />
                </IconButton>
              </div>
            )}

            {/* WORKSPACE */}
            {tab === 'workspace' && (
              <div className="space-y-7">
                <SettingsGroup title="Sidebar">
                  <SettingsRow
                    label="Group conversations by"
                    description="How the left rail is organized"
                    control={
                      <Select
                        inputSize="sm"
                        className="w-48"
                        value={settings.sidebarGroupBy}
                        onChange={(e) =>
                          onUpdateSettings({ sidebarGroupBy: e.target.value as SidebarGroupBy })
                        }
                      >
                        <option value="native">Harness</option>
                        <option value="harness">Harness (flat)</option>
                        <option value="project">Project</option>
                        <option value="folders">Custom folders</option>
                        <option value="recent">Recent</option>
                      </Select>
                    }
                  />

                  <SettingsRow
                    label="Also show"
                    description="Hidden here means hidden in Superharness"
                    control={
                      <div className="flex items-center gap-5">
                        <Checkbox
                          checked={settings.showArchived}
                          label="Archived"
                          onChange={(v) => onUpdateSettings({ showArchived: v })}
                        />
                        <Checkbox
                          checked={settings.showHidden}
                          label="Hidden"
                          onChange={(v) => onUpdateSettings({ showHidden: v })}
                        />
                      </div>
                    }
                  />

                  <SettingsRow
                    label="Desktop notifications"
                    description="When a task finishes or needs your input while this window isn't in front"
                    control={
                      <Switch
                        checked={settings.desktopNotifications !== false}
                        label="Desktop notifications"
                        onChange={(v) => onUpdateSettings({ desktopNotifications: v })}
                      />
                    }
                  />

                  <SettingsRow
                    label="Show summaries in the list"
                    description="A second line under each thread: its summary, or your latest message"
                    control={
                      <Switch
                        checked={Boolean(settings.showListSummaries)}
                        label="Show summaries in the list"
                        onChange={(v) => onUpdateSettings({ showListSummaries: v })}
                      />
                    }
                  />

                  <SettingsRow
                    label="Sessions per harness"
                    description="Older ones load on scroll"
                    control={
                      <UnitNumberInput
                        ariaLabel="Sessions per harness"
                        value={settings.maxSessionsPerHarness}
                        unit="max"
                        min={10}
                        max={300}
                        step={10}
                        onChange={(v) =>
                          onUpdateSettings({
                            maxSessionsPerHarness: Math.min(300, Math.max(10, v || 80)),
                          })
                        }
                      />
                    }
                  />
                </SettingsGroup>

                {IS_DESKTOP_APP && (
                  <SettingsGroup title="App">
                    <SettingsRow
                      label="Start at login"
                      description={
                        startAtLoginError ??
                        (startAtLogin && !startAtLogin.supported
                          ? 'Needs the installed app'
                          : 'Open Superharness when you sign in to this computer')
                      }
                      control={
                        <Switch
                          checked={Boolean(startAtLogin?.enabled)}
                          disabled={!startAtLogin?.supported}
                          label="Start at login"
                          onChange={(v) => {
                            setStartAtLoginError(null);
                            void window.superHarness.setStartAtLogin(v).then((res) => {
                              setStartAtLoginState({ supported: res.supported, enabled: res.enabled });
                              if (res.error) setStartAtLoginError(res.error);
                            });
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      label={IS_MAC_APP ? 'Close to menu bar' : 'Close to tray'}
                      description={
                        IS_MAC_APP
                          ? 'Closing the window keeps Superharness running; open or quit it from the menu bar icon'
                          : 'Closing the window keeps Superharness running; open or quit it from the tray icon'
                      }
                      control={
                        <Switch
                          checked={settings.closeToTray === true}
                          label={IS_MAC_APP ? 'Close to menu bar' : 'Close to tray'}
                          onChange={(v) => onUpdateSettings({ closeToTray: v })}
                        />
                      }
                    />
                    <SettingsRow
                      label="Use system title bar and borders"
                      description="Show the OS title bar and window borders instead of borderless chrome"
                      control={
                        <Switch
                          checked={settings.useSystemTitleBar === true}
                          label="Use system title bar and borders"
                          onChange={(v) => onUpdateSettings({ useSystemTitleBar: v })}
                        />
                      }
                    />
                  </SettingsGroup>
                )}

                <SettingsGroup title="Thread summaries">
                  <SettingsRow
                    label="Summarize threads"
                    description="A small model writes one line on what each thread is doing, shown under its title"
                    control={
                      <Switch
                        checked={settings.summaries?.enabled ?? true}
                        label="Summarize threads"
                        onChange={(enabled) =>
                          onUpdateSettings({
                            summaries: {
                              enabled,
                              model: settings.summaries?.model || 'claude-haiku-5-5',
                              provider: settings.summaries?.provider,
                            },
                          })
                        }
                      />
                    }
                  />
                  <SettingsRow
                    label="Model"
                    description={
                      (settings.summaries?.provider === 'codex' ||
                        /^(gpt-|o[134]\b|codex)/i.test(settings.summaries?.model || ''))
                        ? 'Runs ephemerally through Codex after a thread goes quiet'
                        : settings.summaries?.provider === 'local'
                          ? 'Runs locally after a thread goes quiet'
                          : 'Runs through Claude Code after a thread goes quiet'
                    }
                    control={
                      <Select
                        inputSize="sm"
                        className="w-52"
                        disabled={!(settings.summaries?.enabled ?? true)}
                        value={settings.summaries?.model || 'claude-haiku-5-5'}
                        onChange={(e) => {
                          const model = e.target.value;
                          const provider = /^(gpt-|o[134]\b|codex)/i.test(model) ? 'codex' : 'claude';
                          onUpdateSettings({
                            summaries: {
                              enabled: settings.summaries?.enabled ?? true,
                              model,
                              provider,
                            },
                          });
                        }}
                      >
                        <option value="gpt-6-luna">GPT-6-Luna (Codex)</option>
                        <option value="gpt-6.2-sol">GPT-6.2-Sol (Codex)</option>
                        <option value="claude-haiku-5-5">Claude Haiku 5.5</option>
                        <option value="claude-sonnet-5-5">Claude Sonnet 5.5</option>
                      </Select>
                    }
                  />
                  <SettingsRow
                    label="Refresh now"
                    description={summaryRefreshNote ?? 'Summarize every recently changed thread right away'}
                    control={
                      <Button
                        size="sm"
                        disabled={summaryRefreshing || !(settings.summaries?.enabled ?? true)}
                        onClick={() => {
                          setSummaryRefreshing(true);
                          setSummaryRefreshNote(null);
                          window.superHarness
                            .refreshSummaries()
                            .then((r) => {
                              const tokStr =
                                typeof r.tokens === 'number' && r.tokens > 0
                                  ? ` · ${r.tokens >= 1000 ? `${(r.tokens / 1000).toFixed(1)}k` : r.tokens} tokens`
                                  : '';
                              const costStr =
                                typeof r.costUsd === 'number'
                                  ? ` · $${r.costUsd < 0.01 ? r.costUsd.toFixed(4) : r.costUsd.toFixed(3)}`
                                  : '';
                              setSummaryRefreshNote(
                                r.ok
                                  ? `Updated ${r.summarized} thread${r.summarized === 1 ? '' : 's'}${tokStr}${costStr}`
                                  : r.error || 'Refresh failed'
                              );
                              if (window.superHarness?.getSummaryStats) {
                                void window.superHarness.getSummaryStats().then(setSummaryStats).catch(() => {});
                              }
                            })
                            .catch((err: unknown) =>
                              setSummaryRefreshNote(err instanceof Error ? err.message : String(err))
                            )
                            .finally(() => setSummaryRefreshing(false));
                        }}
                      >
                        {summaryRefreshing ? 'Summarizing…' : 'Refresh'}
                      </Button>
                    }
                  />
                  <SettingsRow
                    label="Token use & spend"
                    description={(() => {
                      if (!summaryStats || summaryStats.totalRuns === 0) {
                        return 'No summarizer runs recorded yet';
                      }
                      const fmtTok = (n: number) =>
                        n >= 1_000_000
                          ? `${(n / 1_000_000).toFixed(2)}M`
                          : n >= 1000
                            ? `${(n / 1000).toFixed(1)}k`
                            : `${n}`;
                      const fmtUsd = (n: number) =>
                        n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`;
                      const totalTok =
                        summaryStats.totalInputTokens +
                        summaryStats.totalCacheReadTokens +
                        summaryStats.totalCacheCreationTokens +
                        summaryStats.totalOutputTokens;
                      return (
                        <span className="tabular-nums">
                          24h: {fmtTok(summaryStats.last24hTokens)} tok · {fmtUsd(summaryStats.last24hCostUsd)}
                          {' · '}
                          All time: {fmtTok(totalTok)} tok · {fmtUsd(summaryStats.totalCostUsd)} (
                          {summaryStats.totalRuns} {summaryStats.totalRuns === 1 ? 'run' : 'runs'},{' '}
                          {summaryStats.totalThreads} {summaryStats.totalThreads === 1 ? 'thread' : 'threads'})
                        </span>
                      );
                    })()}
                    control={
                      summaryStats && summaryStats.totalRuns > 0 ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            if (window.superHarness?.resetSummaryStats) {
                              void window.superHarness.resetSummaryStats().then(setSummaryStats);
                            }
                          }}
                        >
                          Reset
                        </Button>
                      ) : null
                    }
                  />
                </SettingsGroup>

                <SettingsGroup title="New conversations">
                  <SettingsRow
                    label="Start in"
                    description={
                      <span className="font-mono text-ink-muted">
                        {shortenHome(settings.defaultNewSessionCwd || '~')}
                      </span>
                    }
                    control={
                      <Button
                        size="sm"
                        variant="secondary"
                        iconLeft={<FolderOpen className="w-3.5 h-3.5" />}
                        onClick={() => void handlePickDefaultCwd()}
                      >
                        Change
                      </Button>
                    }
                  />
                </SettingsGroup>

                <SettingsGroup
                  title="Folders"
                  action={
                    <Button
                      size="xs"
                      variant="ghost"
                      iconLeft={<Plus className="w-3.5 h-3.5" />}
                      onClick={() => setAddingFolder(true)}
                    >
                      New folder
                    </Button>
                  }
                >
                  {addingFolder && (
                    <div className="py-2.5 flex items-center gap-2">
                      <Input
                        autoFocus
                        inputSize="sm"
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleCreateFolder();
                          if (e.key === 'Escape') {
                            setAddingFolder(false);
                            setNewFolderName('');
                          }
                        }}
                        placeholder="Folder name…"
                      />
                      <Button size="sm" variant="primary" onClick={handleCreateFolder}>
                        Add
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setAddingFolder(false);
                          setNewFolderName('');
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}

                  {folders.length === 0 && !addingFolder ? (
                    <div className="py-3 text-caption text-ink-faint">
                      No custom folders yet.
                    </div>
                  ) : (
                    folders.map((f) => {
                      const count = folderCounts.get(f.id) ?? 0;
                      const isRenaming = renamingFolderId === f.id;
                      const isDragTarget = dragOverFolderId === f.id && dragFolderId !== f.id;
                      return (
                        <div
                          key={f.id}
                          draggable={!isRenaming}
                          onDragStart={() => setDragFolderId(f.id)}
                          onDragOver={(e) => {
                            e.preventDefault();
                            setDragOverFolderId(f.id);
                          }}
                          onDragLeave={() =>
                            setDragOverFolderId((cur) => (cur === f.id ? null : cur))
                          }
                          onDrop={(e) => {
                            e.preventDefault();
                            handleDropFolder(f.id);
                          }}
                          onDragEnd={() => {
                            setDragFolderId(null);
                            setDragOverFolderId(null);
                          }}
                          className={`group h-11 px-2 flex items-center justify-between gap-3 transition-colors ${
                            isDragTarget
                              ? 'bg-white/[0.08] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.2)]'
                              : 'hover:bg-white/[0.04]'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <GripVertical
                              className="w-3.5 h-3.5 text-ink-faint/60 group-hover:text-ink-muted cursor-grab shrink-0"
                              aria-hidden="true"
                            />
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ background: f.color }}
                            />
                            {isRenaming ? (
                              <Input
                                autoFocus
                                inputSize="sm"
                                className="max-w-xs"
                                value={renameFolderDraft}
                                onChange={(e) => setRenameFolderDraft(e.target.value)}
                                onBlur={() => handleCommitRenameFolder(f.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleCommitRenameFolder(f.id);
                                  if (e.key === 'Escape') setRenamingFolderId(null);
                                }}
                              />
                            ) : (
                              <span className="text-body font-medium text-ink-primary leading-[1.35] pt-[1px] truncate">
                                {f.name}
                              </span>
                            )}
                          </div>

                          <div className="relative flex items-center justify-end w-14 h-7 shrink-0">
                            <span className="text-caption tabular-nums text-ink-faint transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
                              {count}
                            </span>
                            <div className="absolute inset-y-0 right-0 flex items-center gap-0.5 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto transition-opacity">
                              <IconButton
                                size="xs"
                                label={`Rename ${f.name}`}
                                onClick={() => {
                                  setRenamingFolderId(f.id);
                                  setRenameFolderDraft(f.name);
                                }}
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </IconButton>
                              <IconButton
                                size="xs"
                                tone="danger"
                                label={`Delete ${f.name}`}
                                onClick={() =>
                                  onOrganize([{ type: 'delete_folder', folderId: f.id }])
                                }
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </IconButton>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </SettingsGroup>

                <SettingsGroup title="Advanced" collapsible defaultOpen={false}>
                  <SettingsRow
                    label="Fallback refresh"
                    description="File watching is instant; this is the backup poll"
                    control={
                      <ChoicePills
                        value={normalizePollChoice(settings.pollIntervalMs)}
                        options={POLL_OPTIONS}
                        onChange={(ms) => onUpdateSettings({ pollIntervalMs: ms })}
                      />
                    }
                  />
                </SettingsGroup>
              </div>
            )}

            {/* HARNESSES — Flat hairline-divided rows, uniform 2-line geometry, expandable inline details */}
            {tab === 'harnesses' && (
              <div className="divide-y divide-line-hairline border-t border-line-hairline">
                {harnesses.map((h) => {
                  const { enabled, checked: switchChecked, disabled: switchDisabled } = getHarnessEnableSwitchState(h, settings.enabledHarnesses);
                  const isExpanded = Boolean(expandedHarness[h.id]);
                  const shortVer = formatHarnessVersion(h.version);
                  const displayName = HARNESS_DISPLAY_NAMES[h.id] || h.name;
                  // ACP is a group of agents, not one binary, so it has no version or runtime to show.
                  const runtimeBits = h.id === 'acp' ? '' : [
                    shortVer,
                    h.desktopAppRunning
                      ? h.id === 'claude'
                        ? 'desktop + tmux'
                        : 'desktop'
                      : h.installed
                        ? 'cli'
                        : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  // A switched-off harness is not scanned, so it reads as not installed; say Off
                  // instead and keep its switch usable so it can be turned back on. ACP agents are
                  // configured here, so their row opens even with none set up yet.
                  const expandable = h.installed || h.id === 'acp';
                  const needsLogin = enabled && h.installed && h.auth?.loggedIn === false;
                  const summaryLine = !enabled
                    ? 'Off'
                    : h.id === 'acp'
                      ? h.installed
                        ? `${h.notes} · ${h.activeSessionCount} active · ${h.totalSessionCount} threads`
                        : 'None configured · click to add'
                      : !h.installed
                        ? 'Not found on PATH'
                        : needsLogin
                          ? `Not signed in · run \`${h.auth?.loginCommand || h.id}\` in terminal`
                          : `${h.activeSessionCount} active · ${h.totalSessionCount} threads`;

                  return (
                    <div
                      key={h.id}
                      className={`transition-opacity ${enabled ? '' : 'opacity-60'}`}
                    >
                      {/* Line 1: identity + switch. Line 2: version, runtime and counts. Line 3
                          (only when there is something to do): remote control, update, setup —
                          aligned under the text so nothing competes with the name. */}
                      <div className="py-3.5 flex items-start gap-4">
                        <div className="w-9 h-9 mt-0.5 rounded-lg bg-surface-subtle shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] flex items-center justify-center shrink-0">
                          <HarnessLogo harness={h.id} size={18} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() =>
                                expandable &&
                                setExpandedHarness((prev) => ({ ...prev, [h.id]: !prev[h.id] }))
                              }
                              className={`min-w-0 flex-1 text-left focus:outline-none focus-visible:shadow-none ${
                                expandable ? 'cursor-pointer group' : 'cursor-default'
                              }`}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-body font-semibold text-ink-primary group-hover:text-white transition-colors truncate">
                                  {displayName}
                                </span>
                                {expandable &&
                                  (isExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-ink-faint shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 text-ink-faint opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
                                  ))}
                              </div>
                              <div className="text-caption text-ink-muted mt-0.5 truncate">
                                {enabled && h.installed && runtimeBits ? `${runtimeBits} · ${summaryLine}` : summaryLine}
                              </div>
                            </button>
                            <div className="shrink-0 self-start pt-0.5">
                              <Switch
                                checked={switchChecked}
                                disabled={switchDisabled}
                                label={`Enable ${displayName}`}
                                onChange={(next) =>
                                  onUpdateSettings({
                                    enabledHarnesses: {
                                      ...settings.enabledHarnesses,
                                      [h.id]: next,
                                    },
                                  })
                                }
                              />
                            </div>
                          </div>
                          {enabled && h.installed && (
                            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2 empty:hidden">
                          {needsLogin && (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busyHarness !== null}
                              iconLeft={<Terminal className="w-3.5 h-3.5 text-amber-300" />}
                              onClick={() => void handleControl(h.id, 'open_login_terminal')}
                            >
                              {busyHarness === `${h.id}:open_login_terminal`
                                ? 'Opening terminal…'
                                : 'Open Terminal to Sign In'}
                            </Button>
                          )}
                          {h.installed && h.capabilities.canControlDaemon && (
                            h.id === 'claude' ? (
                              <span className="inline-flex items-center gap-1.5 text-caption text-ink-muted whitespace-nowrap">
                                <span
                                  className={`w-1.5 h-1.5 rounded-full ${
                                    h.remoteControlEnabled ? 'bg-emerald-400' : 'bg-zinc-600'
                                  }`}
                                />
                                <span>
                                  {h.remoteControlEnabled ? 'Remote on' : 'Remote off'}
                                </span>
                              </span>
                            ) : (
                              <label className="inline-flex items-center gap-2 text-caption text-ink-muted cursor-pointer">
                                <span>Remote</span>
                                <Switch
                                  size="sm"
                                  checked={h.remoteControlEnabled}
                                  disabled={busyHarness !== null}
                                  label={`Remote control for ${displayName}`}
                                  onChange={(next) => void handleControl(h.id, next ? 'start_remote' : 'stop_remote')}
                                />
                                {busyHarness === `${h.id}:start_remote` || busyHarness === `${h.id}:stop_remote`
                                  ? <span>Updating…</span>
                                  : h.remoteControlStatus === 'connecting' ? <span>Connecting…</span>
                                  : h.remoteControlStatus === 'errored' ? <span className="text-status-danger">Connection error</span>
                                  : h.remoteControlStatus === 'connected' ? <span className="text-emerald-400">Connected</span>
                                  : null}
                              </label>
                            )
                          )}

                          {h.installed && enabled && h.setup && !h.setup.done && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setSetupError(null);
                                setSetupFor(h.id);
                              }}
                            >
                              Configure
                            </Button>
                          )}
                          {h.installed && (
                            <HarnessUpdateAction
                              harness={h}
                              job={updates.jobs[h.id]}
                              onStart={() => startUpdate(h.id)}
                            />
                          )}
                            </div>
                          )}
                        </div>
                      </div>

                      {updates.jobs[h.id] && (
                        <HarnessUpdateStatus
                          job={updates.jobs[h.id]!}
                          onCancel={() => void updates.cancel(h.id)}
                          onDismiss={() => updates.dismiss(h.id)}
                        />
                      )}
                      {updateErrors[h.id] && (
                        <p className="pl-[52px] pb-4 -mt-1 text-caption text-status-danger">{updateErrors[h.id]}</p>
                      )}

                      {/* Progressive disclosure: clean key-value details aligned under title */}
                      {h.id === 'acp' && isExpanded && <AcpAgentsEditor onChanged={onRefresh} />}
                      {h.installed && h.id !== 'acp' && isExpanded && (
                        <div className="pl-[52px] pb-4 pt-0.5 space-y-2 text-caption">
                          {h.notes && (
                            <div className="grid grid-cols-[96px_1fr] gap-3 items-baseline">
                              <span className="text-ink-faint">Sessions</span>
                              <span className="text-ink-secondary">{h.notes}</span>
                            </div>
                          )}
                          <HarnessUpdateDetails
                            harness={h}
                            job={updates.jobs[h.id]}
                            onStart={() => startUpdate(h.id)}
                          />
                          <div className="grid grid-cols-[96px_1fr] gap-3 items-baseline">
                            <span className="text-ink-faint">Processes</span>
                            <span className="tabular-nums text-ink-secondary">
                              {h.runningProcesses}
                            </span>
                          </div>
                          <div className="grid grid-cols-[96px_1fr] gap-3 items-center">
                            <span className="text-ink-faint">Binary</span>
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                title={h.binaryPath || 'none'}
                                className="font-mono text-micro text-ink-secondary truncate"
                              >
                                {h.binaryPath ? shortenHome(h.binaryPath) : 'none'}
                              </span>
                              {h.binaryPath && (
                                <IconButton
                                  size="xs"
                                  label="Copy binary path"
                                  onClick={() => handleCopyPath(h.id, h.binaryPath!)}
                                >
                                  {copiedBin === h.id ? (
                                    <Check className="w-3 h-3 text-status-success" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                </IconButton>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* APPS AND PREVIEW */}
            {tab === 'apps' && (
              <div className="space-y-7">
                <SettingsGroup title="Link behavior">
                  <SettingsRow
                    label="Open file links in"
                    description="When clicking a file path inside a conversation"
                    control={
                      <Select
                        inputSize="sm"
                        className="w-52"
                        value={settings.apps.fileClickAction}
                        onChange={(e) =>
                          updateApps({
                            fileClickAction:
                              e.target.value as ExternalAppsSettings['fileClickAction'],
                          })
                        }
                      >
                        <option value="internal">Built-in previewer</option>
                        <option value="editor">Editor</option>
                        <option value="system">System default</option>
                      </Select>
                    }
                  />
                  <SettingsRow
                    label="Open folder links in"
                    description="When opening a workspace or directory link"
                    control={
                      <Select
                        inputSize="sm"
                        className="w-52"
                        value={settings.apps.folderClickAction}
                        onChange={(e) =>
                          updateApps({
                            folderClickAction:
                              e.target.value as ExternalAppsSettings['folderClickAction'],
                          })
                        }
                      >
                        <option value="file-manager">File manager</option>
                        <option value="internal">Built-in previewer</option>
                        <option value="editor">Editor</option>
                        <option value="terminal">Terminal</option>
                      </Select>
                    }
                  />
                </SettingsGroup>

                <SettingsGroup
                  title="External apps"
                  description="Leave blank to use the first detected app on your system."
                >
                  <SettingsRow
                    label="Editor"
                    description={
                      <>
                        Uses <code className="font-mono text-ink-secondary">{'{path}'}</code> and{' '}
                        <code className="font-mono text-ink-secondary">{'{line}'}</code>
                      </>
                    }
                    control={
                      <div className="w-64 space-y-1.5">
                        <Input
                          inputSize="sm"
                          mono
                          value={settings.apps.editorCommand}
                          onChange={(e) => updateApps({ editorCommand: e.target.value })}
                          placeholder={
                            systemApps?.editors[0]?.command || 'cursor --goto {path}:{line}'
                          }
                        />
                        {systemApps && systemApps.editors.length > 0 && (
                          <div className="flex flex-wrap gap-1 justify-end">
                            {systemApps.editors.map((ed) => (
                              <Button
                                key={ed.id}
                                size="xs"
                                variant={settings.apps.editorCommand === ed.command ? 'subtle' : 'ghost'}
                                onClick={() => updateApps({ editorCommand: ed.command })}
                              >
                                {ed.label}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    }
                  />

                  <SettingsRow
                    label="File manager"
                    description={
                      <>
                        Uses <code className="font-mono text-ink-secondary">{'{path}'}</code>
                      </>
                    }
                    control={
                      <div className="w-64 space-y-1.5">
                        <Input
                          inputSize="sm"
                          mono
                          value={settings.apps.fileManagerCommand}
                          onChange={(e) => updateApps({ fileManagerCommand: e.target.value })}
                          placeholder={systemApps?.fileManagers[0]?.command || 'dolphin {path}'}
                        />
                        {systemApps && systemApps.fileManagers.length > 0 && (
                          <div className="flex flex-wrap gap-1 justify-end">
                            {systemApps.fileManagers.map((fm) => (
                              <Button
                                key={fm.id}
                                size="xs"
                                variant={settings.apps.fileManagerCommand === fm.command ? 'subtle' : 'ghost'}
                                onClick={() => updateApps({ fileManagerCommand: fm.command })}
                              >
                                {fm.label}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    }
                  />

                  <SettingsRow
                    label="Terminal"
                    description={
                      <>
                        Uses <code className="font-mono text-ink-secondary">{'{cwd}'}</code>
                      </>
                    }
                    control={
                      <div className="w-64 space-y-1.5">
                        <Input
                          inputSize="sm"
                          mono
                          value={settings.apps.terminalCommand}
                          onChange={(e) => updateApps({ terminalCommand: e.target.value })}
                          placeholder={
                            systemApps?.terminals[0]?.command || 'kitty --directory {cwd}'
                          }
                        />
                        {systemApps && systemApps.terminals.length > 0 && (
                          <div className="flex flex-wrap gap-1 justify-end">
                            {systemApps.terminals.map((tm) => (
                              <Button
                                key={tm.id}
                                size="xs"
                                variant={settings.apps.terminalCommand === tm.command ? 'subtle' : 'ghost'}
                                onClick={() => updateApps({ terminalCommand: tm.command })}
                              >
                                {tm.label}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    }
                  />
                </SettingsGroup>
              </div>
            )}

            {/* DICTATION */}
            {tab === 'dictation' && (
              <DictationSettingsPane
                settings={settings}
                onUpdateSettings={onUpdateSettings}
                extraRows={
                  <>
                  <SettingsRow
                    label="Keyboard shortcut"
                    description="Starts and stops dictation in the composer you're typing in"
                    control={
                      <ShortcutRecorder
                        value={settings.dictation?.shortcut || DEFAULT_DICTATION_SHORTCUT}
                        defaultValue={DEFAULT_DICTATION_SHORTCUT}
                        onChange={(shortcut) =>
                          onUpdateSettings({
                            dictation: { ...(settings.dictation ?? { baseUrl: '' }), shortcut },
                          })
                        }
                      />
                    }
                  />
                  <SettingsRow
                    label="Push to talk"
                    description="Hold the key to dictate, release it to transcribe"
                    control={
                      <Switch
                        checked={Boolean(settings.dictation?.pushToTalk)}
                        label="Push to talk"
                        onChange={(pushToTalk) =>
                          onUpdateSettings({
                            dictation: { ...(settings.dictation ?? { baseUrl: '' }), pushToTalk },
                          })
                        }
                      />
                    }
                  />
                  {settings.dictation?.pushToTalk && (() => {
                    const isMac = isMacPlatform();
                    const defaultPttKey = defaultPushToTalkKey(isMac);
                    const effectivePttKey = resolveEffectivePushToTalkKey(settings.dictation?.pushToTalkKey, isMac);
                    return (
                      <SettingsRow
                        label="Push-to-talk key"
                        description={
                          effectivePttKey === 'CapsLock'
                            ? 'Caps Lock still turns capitals on and off with each press'
                            : 'Click, then press a modifier or function key to use'
                        }
                        control={
                          <SingleKeyRecorder
                            value={effectivePttKey}
                            defaultValue={defaultPttKey}
                            formatValue={(code) => pushToTalkKeyLabel(code, isMac)}
                            ariaLabel="Record push-to-talk key"
                            onChange={(pushToTalkKey) =>
                              onUpdateSettings({
                                dictation: { ...(settings.dictation ?? { baseUrl: '' }), pushToTalkKey },
                              })
                            }
                          />
                        }
                      />
                    );
                  })()}
                  </>
                }
              />
            )}

            {/* MOBILE */}
            {tab === 'mobile' && (
              <MobileSettingsPane settings={settings} onUpdateSettings={onUpdateSettings} />
            )}

            {/* MASTER AGENT */}
            {tab === 'master' && (() => {
              const allMasterOptions: Array<{
                value: HarnessGroup;
                label: string;
                icon: React.ReactNode;
              }> = [
                {
                  value: 'claude',
                  label: 'Claude',
                  icon: <HarnessLogo harness="claude" size={13} />,
                },
                {
                  value: 'codex',
                  label: 'Codex',
                  icon: <HarnessLogo harness="codex" size={13} />,
                },
                {
                  value: 'antigravity',
                  label: 'AGY',
                  icon: <HarnessLogo harness="antigravity" size={13} />,
                },
                {
                  value: 'muse',
                  label: 'Muse',
                  icon: <HarnessLogo harness="muse" size={13} />,
                },
              ];
              const availableMaster = getAvailableMasterHarnesses(harnesses, settings.enabledHarnesses);
              const availableOptions = allMasterOptions.filter((opt) =>
                availableMaster.includes(opt.value)
              );
              const effectiveMasterHarness =
                resolveMasterHarness(settings.master.harness, harnesses, settings.enabledHarnesses) ??
                settings.master.harness;
              const masterNeedingLogin = getNeedsLoginHarnesses(
                harnesses,
                settings.enabledHarnesses
              ).filter((h) => MASTER_ENGINE_HARNESSES.includes(h.id));

              return (
              <div className="space-y-7">
                <SettingsGroup title="Orchestrator">
                  <SettingsRow
                    label="Run with"
                    description="Only enabled, installed, and signed-in harnesses are offered"
                    control={
                      availableOptions.length > 0 ? (
                        <ChoicePills<HarnessGroup>
                          value={effectiveMasterHarness}
                          onChange={(eng) =>
                            onUpdateSettings({ master: { ...settings.master, harness: eng, model: '' } })
                          }
                          options={availableOptions}
                        />
                      ) : (
                        <span className="text-caption text-amber-300">
                          No orchestrator harness ready
                        </span>
                      )
                    }
                  />

                  {masterNeedingLogin.length > 0 && (
                    <SettingsRow
                      label="Sign in required"
                      description={`Sign in via terminal to use ${masterNeedingLogin.map((h) => h.name).join(', ')} as orchestrator`}
                      control={
                        <div className="flex flex-wrap items-center gap-2">
                          {masterNeedingLogin.map((h) => (
                            <Button
                              key={h.id}
                              size="sm"
                              variant="secondary"
                              disabled={busyHarness !== null}
                              iconLeft={<Terminal className="w-3.5 h-3.5 text-amber-300" />}
                              onClick={() => void handleControl(h.id, 'open_login_terminal')}
                            >
                              Sign in to {h.name}
                            </Button>
                          ))}
                        </div>
                      }
                    />
                  )}

                  <SettingsRow
                    label="Model"
                    description="Leave blank to use the harness default"
                    control={
                      <Input
                        inputSize="sm"
                        className="w-56"
                        value={settings.master.model}
                        onChange={(e) =>
                          onUpdateSettings({
                            master: { ...settings.master, model: e.target.value },
                          })
                        }
                        placeholder="Harness default"
                      />
                    }
                  />

                  <SettingsRow
                    label="Working directory"
                    description={
                      <span className="font-mono text-ink-muted">
                        {shortenHome(settings.master.cwd || '~')}
                      </span>
                    }
                    control={
                      <Button
                        size="sm"
                        variant="secondary"
                        iconLeft={<FolderOpen className="w-3.5 h-3.5" />}
                        onClick={() => void handlePickMasterCwd()}
                      >
                        Change
                      </Button>
                    }
                  />
                </SettingsGroup>

                <SettingsGroup title="Control API and MCP">
                  <SettingsRow
                    label="Loopback endpoint"
                    description="Per-session bearer auth for local tool calls"
                    control={
                      <span className="font-mono text-caption text-ink-secondary">
                        127.0.0.1:{controlPort}
                      </span>
                    }
                  />
                  <SettingsRow
                    label="MCP server"
                    description="Wired into Master Orchestrator for cross-harness dispatch"
                    control={
                      <span className="inline-flex items-center gap-1.5 text-caption text-ink-secondary">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                        <span className="font-mono">super-harness-mcp</span>
                      </span>
                    }
                  />
                </SettingsGroup>
              </div>
              );
            })()}
          </div>
        </div>
      </div>
      {(() => {
        const target = setupFor ? harnesses.find((h) => h.id === setupFor) : undefined;
        const offer = target?.setup;
        if (!target || !offer) return null;
        const apply = async () => {
          setBusyHarness(`${target.id}:apply_setup`);
          setSetupError(null);
          try {
            const res = await window.superHarness.controlHarness(target.id, 'apply_setup');
            if (!res.ok) {
              setSetupError(res.error || 'The change could not be made.');
              return;
            }
            setActionMsg(res.output || `${HARNESS_DISPLAY_NAMES[target.id] || target.name} configured`);
            setSetupFor(null);
            onRefresh();
          } finally {
            setBusyHarness(null);
          }
        };
        return (
          <Modal
            title={offer.title}
            icon={<HarnessLogo harness={target.id} size={16} />}
            onClose={() => setSetupFor(null)}
            footer={
              <>
                <Button size="sm" variant="ghost" onClick={() => setSetupFor(null)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyHarness === `${target.id}:apply_setup`}
                  onClick={() => void apply()}
                >
                  Make this change
                </Button>
              </>
            }
          >
            <div className="space-y-4 text-caption text-ink-secondary leading-relaxed">
              <p>{offer.description}</p>
              <div className="space-y-1.5">
                <div className="text-micro text-ink-faint">
                  Superharness adds this to <span className="font-mono">{offer.file}</span> and keeps a copy of
                  the old file beside it:
                </div>
                <pre className="rounded-lg bg-black/25 px-3 py-2.5 font-mono text-micro text-ink-primary whitespace-pre-wrap">
                  {offer.change}
                </pre>
              </div>
              {setupError && <p className="text-rose-300">{setupError}</p>}
            </div>
          </Modal>
        );
      })()}
    </div>
  );
};

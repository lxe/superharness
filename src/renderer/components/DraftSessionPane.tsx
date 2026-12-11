import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FolderOpen,
  FolderPlus,
  HelpCircle,
  Plus,
  Radio,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import type {
  HarnessCatalog,
  HarnessDetection,
  HarnessGroup,
  HarnessModelOption,
  ImageAttachment,
  StartSessionRequest,
} from '../../shared/types';
import {
  getNeedsLoginHarnesses,
  getStartableHarnessGroups,
  preferredClaudeStartHarness,
} from '../../shared/harnessAvailability';
import { Badge, Button, IconButton, MenuDivider, MenuFilter, MenuList, PopoverSurface, WorkingOrb } from '../ui';
import { mediaUrlForPath } from '../utils/format';
import {
  resolveEffortSelectionChange,
  resolveModelSelectionChange,
  resolveSessionModelControls,
} from '../utils/modelOptions';
import { DictationButton } from './DictationButton';
import { HarnessLogo } from './HarnessLogo';
import { AttachmentFileTile } from './AttachmentFileTile';
import { filesToAttachments, isImageAttachment } from '../utils/attachments';
import { ImageLightbox, type PreviewImageItem } from './ImageLightbox';
import { getComposerDraft, setComposerDraft, useComposerDraft } from '../utils/composerDraftStore';
import { useWindowCloseInset } from './WindowCloseButton';

export interface DraftConversation {
  id: string;
  harness: StartSessionRequest['harness'] | null;
  /** For `acp`: the configured agent ID. */
  agent?: string;
  cwd: string;
  model: string;
  reasoningEffort?: string;
  remoteControl: boolean;
  prompt: string;
  attachments?: ImageAttachment[];
  createdAt: number;
}

const EFFORT_META: Record<string, { label: string; hint: string }> = {
  low: { label: 'Low', hint: 'Fastest responses, light reasoning' },
  medium: { label: 'Medium', hint: 'Balanced speed & reasoning depth' },
  high: { label: 'High', hint: 'Thorough multi-step reasoning' },
  xhigh: { label: 'Extra High', hint: 'Extended deep reasoning' },
  max: { label: 'Max', hint: 'Maximum thinking budget' },
  ultra: { label: 'Ultra', hint: 'Deepest possible reasoning' },
};

function formatEffortLabel(level: string): string {
  return EFFORT_META[level.toLowerCase()]?.label ?? level;
}

interface Props {
  draft: DraftConversation;
  catalog?: HarnessCatalog | null;
  harnesses?: HarnessDetection[];
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>;
  onOpenLoginTerminal?: (harness: HarnessGroup) => Promise<{ ok: boolean; output?: string; error?: string }>;
  onRefreshCatalog?: () => void;
  onUpdateDraft: (patch: Partial<DraftConversation>) => void;
  onDiscard: () => void;
  onLaunched: (sessionId?: string) => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
}

interface DraftHarnessCardOption {
  group: HarnessGroup;
  startHarness: StartSessionRequest['harness'];
  label: string;
  caption: string;
}

const DRAFT_HARNESS_OPTIONS: DraftHarnessCardOption[] = [
  { group: 'antigravity', startHarness: 'antigravity', label: 'Antigravity', caption: 'Direct ACP' },
  { group: 'codex', startHarness: 'codex', label: 'Codex', caption: 'OpenAI agent' },
  { group: 'muse', startHarness: 'muse', label: 'Muse', caption: 'Headless sessions' },
  { group: 'pi', startHarness: 'pi', label: 'Pi', caption: 'RPC coding agent' },
  { group: 'opencode', startHarness: 'opencode', label: 'OpenCode', caption: 'Server sessions' },
  { group: 'grok', startHarness: 'grok', label: 'Grok', caption: 'ACP coding agent' },
  { group: 'claude', startHarness: 'claude-tmux', label: 'Claude', caption: 'Claude Code · tmux' },
];

function groupForDraftHarness(h: StartSessionRequest['harness'] | null): HarnessGroup | null {
  if (!h) return null;
  if (h === 'antigravity') return 'antigravity';
  if (h === 'codex') return 'codex';
  if (h === 'muse') return 'muse';
  if (h === 'pi') return 'pi';
  if (h === 'opencode') return 'opencode';
  if (h === 'grok') return 'grok';
  if (h === 'acp') return 'acp';
  return 'claude';
}

function shortenPath(p: string): string {
  const parts = p.split('/').filter(Boolean);
  if (parts.length <= 2) return p;
  return `…/${parts.slice(-2).join('/')}`;
}

export const DraftSessionPane: React.FC<Props> = ({
  draft,
  catalog,
  harnesses,
  enabledHarnesses,
  onOpenLoginTerminal,
  onRefreshCatalog,
  onUpdateDraft,
  onDiscard,
  onLaunched,
  canGoBack,
  canGoForward,
  onNavigateBack,
  onNavigateForward,
}) => {
  const windowCloseInset = useWindowCloseInset();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginLaunchStatus, setLoginLaunchStatus] = useState<string | null>(null);
  const [openingLoginFor, setOpeningLoginFor] = useState<HarnessGroup | null>(null);
  const [highlightPicker, setHighlightPicker] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [lightbox, setLightbox] = useState<{ images: PreviewImageItem[]; index: number } | null>(
    null
  );
  const attachments = draft.attachments ?? [];
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);

  const [projectSearch, setProjectSearch] = useState('');
  const [modelSearch, setModelSearch] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectError, setNewProjectError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const projectTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const thinkingTriggerRef = useRef<HTMLButtonElement | null>(null);

  // The prompt text lives in the composer draft store (persisted on every keystroke), so typing
  // re-renders this pane and the sidebar's draft title only, not App. Drafts saved before this
  // carried their text on the draft object; copy it in once.
  const prompt = useComposerDraft(draft.id).text;
  useEffect(() => {
    if (draft.prompt) {
      if (!getComposerDraft(draft.id).text) {
        setComposerDraft(draft.id, (prev) => ({ ...prev, text: draft.prompt }));
      }
      onUpdateDraft({ prompt: '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.id]);
  const setPrompt = useCallback(
    (text: string) => setComposerDraft(draft.id, (prev) => ({ ...prev, text })),
    [draft.id]
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 56), 240)}px`;
  }, [prompt, draft.id]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [draft.id]);

  const selectedGroup = groupForDraftHarness(draft.harness);
  const acpAgents = catalog?.acpAgents ?? [];
  const selectedAcpAgent = draft.harness === 'acp' ? acpAgents.find((a) => a.id === draft.agent) : undefined;

  // ACP agents each report their own models, so the picker shows the chosen agent's list.
  const modelCatalog = useMemo(
    () =>
      catalog && selectedGroup === 'acp'
        ? { ...catalog, models: { ...catalog.models, acp: selectedAcpAgent?.models ?? [] } }
        : catalog,
    [catalog, selectedGroup, selectedAcpAgent]
  );

  // Only show harnesses that are installed, enabled, and can start new threads.
  // When `harnesses` is omitted (e.g. Storybook), preserve all options.
  const startableHarnessSet = useMemo(
    () => (harnesses === undefined ? null : new Set(getStartableHarnessGroups(harnesses, enabledHarnesses))),
    [harnesses, enabledHarnesses]
  );

  const visibleHarnessOptions = useMemo(() => {
    if (!startableHarnessSet) return DRAFT_HARNESS_OPTIONS;
    const claudeHarness = preferredClaudeStartHarness(harnesses?.find((h) => h.id === 'claude'));
    return DRAFT_HARNESS_OPTIONS.filter((opt) => startableHarnessSet.has(opt.group)).map((opt) =>
      opt.group === 'claude' && claudeHarness === 'claude-cli'
        ? { ...opt, startHarness: claudeHarness, caption: 'Claude Code · CLI' }
        : opt
    );
  }, [startableHarnessSet, harnesses]);

  const visibleAcpAgents = useMemo(() => {
    if (acpAgents.length === 0) return [];
    if (!startableHarnessSet) return acpAgents;
    return startableHarnessSet.has('acp') ? acpAgents : [];
  }, [acpAgents, startableHarnessSet]);

  const hasAnyStartableOption = visibleHarnessOptions.length > 0 || visibleAcpAgents.length > 0;

  const needsLoginHarnesses = useMemo(
    () => (harnesses ? getNeedsLoginHarnesses(harnesses, enabledHarnesses) : []),
    [harnesses, enabledHarnesses]
  );

  // Never leave a draft pointing at a harness that became unavailable, disabled, or logged out.
  useEffect(() => {
    if (harnesses === undefined || harnesses.length === 0) return;
    if (!selectedGroup) return;
    if (selectedGroup === 'acp') {
      if (visibleAcpAgents.length === 0) {
        const fallback = visibleHarnessOptions[0]?.startHarness ?? null;
        onUpdateDraft({ harness: fallback, agent: undefined, model: '', reasoningEffort: '' });
      } else if (!draft.agent || !visibleAcpAgents.some((a) => a.id === draft.agent)) {
        onUpdateDraft({ agent: visibleAcpAgents[0].id, model: '', reasoningEffort: '' });
      }
      return;
    }
    const selectedOption = visibleHarnessOptions.find((opt) => opt.group === selectedGroup);
    if (selectedGroup === 'claude' && selectedOption && draft.harness !== selectedOption.startHarness) {
      onUpdateDraft({ harness: selectedOption.startHarness });
      return;
    }
    if (!selectedOption) {
      if (visibleHarnessOptions[0]) {
        onUpdateDraft({ harness: visibleHarnessOptions[0].startHarness, agent: undefined, model: '', reasoningEffort: '' });
      } else if (visibleAcpAgents[0]) {
        onUpdateDraft({ harness: 'acp', agent: visibleAcpAgents[0].id, model: '', reasoningEffort: '' });
      } else {
        onUpdateDraft({ harness: null, agent: undefined, model: '', reasoningEffort: '' });
      }
    }
  }, [harnesses, selectedGroup, draft.harness, draft.agent, visibleHarnessOptions, visibleAcpAgents, onUpdateDraft]);

  const handleOpenLogin = async (group: HarnessGroup) => {
    setOpeningLoginFor(group);
    setLoginLaunchStatus(null);
    setError(null);
    try {
      const fn =
        onOpenLoginTerminal ??
        ((id: HarnessGroup) => window.superHarness.controlHarness(id, 'open_login_terminal'));
      const res = await fn(group);
      if (res.ok) {
        setLoginLaunchStatus('Terminal opened. Complete sign-in there; available harnesses will update automatically.');
      } else {
        setError(res.error || `Could not open terminal for ${group}`);
      }
    } finally {
      setOpeningLoginFor(null);
    }
  };

  const draftModelControls = useMemo(() => {
    if (!selectedGroup) return null;
    return resolveSessionModelControls(
      selectedGroup,
      draft.model || undefined,
      draft.reasoningEffort,
      modelCatalog,
      selectedGroup
    );
  }, [selectedGroup, draft.model, draft.reasoningEffort, modelCatalog]);

  const availableModels = useMemo<HarnessModelOption[]>(
    () => draftModelControls?.models ?? [],
    [draftModelControls]
  );

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return availableModels;
    return availableModels.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.group || '').toLowerCase().includes(q)
    );
  }, [availableModels, modelSearch]);

  const defaultModelOption = useMemo(
    () => availableModels.find((m) => m.isDefault),
    [availableModels]
  );

  const selectedModelOption = draftModelControls?.activeModelOption;

  // Resolve available thinking / reasoning modes for the active harness + model
  const availableThinkingLevels = useMemo<string[]>(
    () => draftModelControls?.thinkingLevels ?? [],
    [draftModelControls]
  );

  const defaultThinkingLevel = draftModelControls?.defaultEffort;

  const handleSelectModel = (modelId: string) => {
    if (!selectedGroup || !draftModelControls) return;
    const patch = resolveModelSelectionChange(
      selectedGroup,
      modelId,
      draftModelControls.activeEffort || draft.reasoningEffort,
      draftModelControls.models,
      draftModelControls.rawModels
    );
    onUpdateDraft(patch);
    setModelMenuOpen(false);
  };

  const handleSelectThinking = (level: string) => {
    if (!selectedGroup || !draftModelControls) return;
    const patch = resolveEffortSelectionChange(
      selectedGroup,
      level,
      draft.model || undefined,
      draftModelControls.models,
      draftModelControls.rawModels
    );
    onUpdateDraft(patch);
    setThinkingMenuOpen(false);
  };

  const projects = useMemo(() => {
    const all = catalog?.projects ?? [];
    const q = projectSearch.trim().toLowerCase();
    const filtered = q
      ? all.filter(
          (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
        )
      : all;
    if (!selectedGroup) return filtered;
    // Gently float projects already used by the selected harness to the top
    return [...filtered].sort((a, b) => {
      const aMatch = a.harnesses.includes(selectedGroup) ? 0 : 1;
      const bMatch = b.harnesses.includes(selectedGroup) ? 0 : 1;
      return aMatch - bMatch;
    });
  }, [catalog?.projects, projectSearch, selectedGroup]);

  const selectedProjectLabel = useMemo(() => {
    const match = (catalog?.projects ?? []).find((p) => p.path === draft.cwd);
    if (match) return match.name;
    const parts = draft.cwd.split('/').filter(Boolean);
    return parts[parts.length - 1] || draft.cwd || '~';
  }, [catalog?.projects, draft.cwd]);

  const handleSelectHarness = (nextHarness: StartSessionRequest['harness'], agent?: string) => {
    const nextGroup = groupForDraftHarness(nextHarness);
    // Different ACP agents have different models, so switching agent resets the model too.
    const switchingGroup = nextGroup !== selectedGroup || agent !== draft.agent;
    onUpdateDraft({
      harness: nextHarness,
      agent,
      // Reset model & thinking selection when switching between different harnesses
      ...(switchingGroup ? { model: '', reasoningEffort: '' } : {}),
    });
    setError(null);
  };

  const handleBrowseFolder = async () => {
    const dir = await window.superHarness.pickDirectory();
    if (dir) {
      onUpdateDraft({ cwd: dir });
      setProjectMenuOpen(false);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjectName.trim()) return;
    setNewProjectError(null);
    const res = await window.superHarness.createProjectDirectory(draft.cwd, newProjectName.trim());
    if (!res.ok || !res.path) {
      setNewProjectError(res.error || 'Could not create directory');
      return;
    }
    onUpdateDraft({ cwd: res.path });
    setNewProjectName('');
    setCreatingProject(false);
    setProjectMenuOpen(false);
    onRefreshCatalog?.();
  };

  const appendAttachments = (nextItems: ImageAttachment[]) => {
    if (nextItems.length === 0) return;
    const prev = draftRef.current.attachments ?? [];
    onUpdateDraft({ attachments: [...prev, ...nextItems] });
  };

  const handleRemoveAttachment = (id: string) => {
    const prev = draftRef.current.attachments ?? [];
    onUpdateDraft({ attachments: prev.filter((a) => a.id !== id) });
  };

  const ingestFiles = async (files: FileList | File[]) => {
    const saved = await filesToAttachments(files);
    if (saved.length > 0) appendAttachments(saved);
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    const seen = new Set<string>();
    const pushFile = (f: File | null) => {
      if (!f) return;
      const key = `${f.name}:${f.size}:${f.type}`;
      if (seen.has(key)) return;
      seen.add(key);
      files.push(f);
    };

    const items = e.clipboardData?.items;
    if (items) {
      for (const item of Array.from(items)) {
        if (item.kind === 'file') pushFile(item.getAsFile());
      }
    }
    if (files.length === 0 && e.clipboardData?.files?.length) {
      for (const f of Array.from(e.clipboardData.files)) pushFile(f);
    }

    if (files.length > 0) {
      e.preventDefault();
      await ingestFiles(files);
      return;
    }

    // Fallback for Wayland/Electron clipboards where clipboardData omits image items
    const plainText = e.clipboardData?.getData('text/plain') || '';
    if (!plainText) {
      const nativeImg = await window.superHarness.readClipboardImage();
      if (nativeImg) {
        appendAttachments([nativeImg]);
      }
    }
  };

  const handlePickImages = async () => {
    const picked = await window.superHarness.pickAttachmentFiles();
    if (picked.length > 0) {
      appendAttachments(picked);
    }
  };

  const handleLaunch = async () => {
    const launchPrompt = getComposerDraft(draft.id).text.trim();
    if (busy || (!launchPrompt && attachments.length === 0)) return;
    if (!draft.harness) {
      setHighlightPicker(true);
      setError('Pick a harness above to start this conversation.');
      setTimeout(() => setHighlightPicker(false), 1200);
      return;
    }
    if (draft.harness === 'acp' && !acpAgents.some((a) => a.id === draft.agent)) {
      setError('Pick one of your ACP agents above.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await window.superHarness.startSession({
        harness: draft.harness,
        cwd: draft.cwd,
        model: draft.model.trim() || undefined,
        reasoningEffort: draft.reasoningEffort?.trim() || undefined,
        prompt: launchPrompt || undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        remoteControl: draft.remoteControl,
        agent: draft.harness === 'acp' ? draft.agent : undefined,
      });
      if (!res.ok) {
        setError(res.error || 'Failed to launch conversation');
      } else {
        onLaunched(res.sessionId);
      }
    } finally {
      setBusy(false);
    }
  };

  const headerTitle =
    selectedGroup === 'antigravity'
      ? 'Antigravity'
      : selectedGroup === 'codex'
        ? 'Codex'
        : selectedGroup === 'muse'
          ? 'Muse'
          : selectedGroup === 'pi'
            ? 'Pi'
            : selectedGroup === 'opencode'
            ? 'OpenCode'
            : selectedGroup === 'grok'
              ? 'Grok'
            : selectedGroup === 'acp'
            ? (selectedAcpAgent?.name ?? 'ACP agent')
            : selectedGroup === 'claude'
            ? 'Claude'
            : null;

  return (
    <section className="flex-1 min-w-0 h-full flex flex-col bg-surface-canvas">
      {/* Header */}
      <header
        className={`sh-drag-region h-12 px-5 border-b border-line-hairline flex items-center justify-between gap-3 shrink-0 ${windowCloseInset}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {(onNavigateBack || onNavigateForward) && (
            <div className="flex items-center gap-0.5 shrink-0 -ml-1.5 mr-0.5">
              <IconButton
                size="xs"
                label="Back (Alt+← / Mouse Back)"
                disabled={!canGoBack}
                onClick={onNavigateBack}
              >
                <ChevronLeft className="w-4 h-4" />
              </IconButton>
              <IconButton
                size="xs"
                label="Forward (Alt+→ / Mouse Forward)"
                disabled={!canGoForward}
                onClick={onNavigateForward}
              >
                <ChevronRight className="w-4 h-4" />
              </IconButton>
            </div>
          )}
          {selectedGroup ? (
            <HarnessLogo harness={selectedGroup} size={16} />
          ) : (
            <HelpCircle className="w-4 h-4 text-ink-muted shrink-0" />
          )}
          <h1 className="text-label font-medium text-ink-primary truncate">
            {headerTitle ? `New ${headerTitle} Conversation` : 'New Conversation'}
          </h1>
        </div>
        <IconButton label="Discard draft" onClick={onDiscard}>
          <X className="w-4 h-4" />
        </IconButton>
      </header>

      {/* Center Canvas */}
      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-8 flex flex-col items-center">
        <div className="w-full max-w-[640px] my-auto space-y-5">
          <div className="space-y-1">
            <h2 className="text-[22px] leading-tight font-semibold tracking-tight text-ink-primary">
              Choose a harness
            </h2>
            <p className="text-caption text-ink-muted">
              {hasAnyStartableOption
                ? 'You can switch anytime before sending your first message.'
                : needsLoginHarnesses.length > 0
                  ? 'Sign in to a harness below to start a conversation.'
                  : 'Install or enable a harness in Settings → Harnesses.'}
            </p>
          </div>

          {/* One compact picker; unavailable harnesses are secondary actions, not a warning card. */}
          {(hasAnyStartableOption || needsLoginHarnesses.length > 0) && (
            <div
              className="space-y-2"
              role="group"
              aria-label="Harnesses"
            >
              {hasAnyStartableOption && (
                <div className="flex flex-wrap gap-2">
                  {visibleHarnessOptions.map((opt) => {
                    const active = selectedGroup === opt.group;
                    return (
                      <button
                        key={opt.group}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleSelectHarness(opt.startHarness)}
                        className={`flex-[1_1_160px] min-w-0 flex items-center gap-2.5 text-left rounded-lg px-3 py-2.5 ring-1 ring-inset transition-colors cursor-pointer ${active
                          ? 'bg-surface-raised ring-line-strong'
                          : highlightPicker
                            ? 'bg-surface-subtle ring-status-warning hover:bg-surface-popover'
                            : 'bg-surface-subtle ring-line-hairline hover:bg-surface-popover hover:ring-line-subtle'
                        }`}
                      >
                        <HarnessLogo harness={opt.group} size={19} />
                        <div className="flex-1 min-w-0">
                          <div className="text-label font-medium text-ink-primary truncate">{opt.label}</div>
                          <div className="mt-0.5 text-micro text-ink-muted truncate">{opt.caption}</div>
                        </div>
                        <Check aria-hidden="true" className={`w-3.5 h-3.5 shrink-0 text-ink-primary ${active ? '' : 'invisible'}`} strokeWidth={2} />
                      </button>
                    );
                  })}
                  {visibleAcpAgents.map((agent) => {
                    const active = draft.harness === 'acp' && draft.agent === agent.id;
                    return (
                      <button
                        key={`acp:${agent.id}`}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleSelectHarness('acp', agent.id)}
                        className={`flex-[1_1_160px] min-w-0 flex items-center gap-2.5 text-left rounded-lg px-3 py-2.5 ring-1 ring-inset transition-colors cursor-pointer ${active
                          ? 'bg-surface-raised ring-line-strong'
                          : highlightPicker
                            ? 'bg-surface-subtle ring-status-warning hover:bg-surface-popover'
                            : 'bg-surface-subtle ring-line-hairline hover:bg-surface-popover hover:ring-line-subtle'
                        }`}
                      >
                        <HarnessLogo harness="acp" size={19} />
                        <div className="flex-1 min-w-0">
                          <div className="text-label font-medium text-ink-primary truncate">{agent.name}</div>
                          <div className="mt-0.5 text-micro text-ink-muted truncate">ACP agent</div>
                        </div>
                        <Check aria-hidden="true" className={`w-3.5 h-3.5 shrink-0 text-ink-primary ${active ? '' : 'invisible'}`} strokeWidth={2} />
                      </button>
                    );
                  })}
                </div>
              )}

              {needsLoginHarnesses.length > 0 && (
                <>
                  {hasAnyStartableOption && <MenuDivider />}
                  <div className="px-3 pt-1 pb-0.5 text-micro font-medium text-ink-muted">Needs sign-in</div>
                  {needsLoginHarnesses.map((h) => {
                    const cmd = h.auth?.loginCommand || h.id;
                    const launching = openingLoginFor === h.id;
                    return (
                      <div key={h.id} className="min-w-0 flex items-center gap-2.5 px-3 py-1.5">
                        <HarnessLogo harness={h.id} size={19} />
                        <div className="min-w-0 flex-1">
                          <div className="text-caption font-medium text-ink-secondary truncate">{h.name}</div>
                          <div className="text-micro text-ink-muted truncate">Sign in via <code className="font-mono">{cmd}</code></div>
                        </div>
                        <Button
                          size="xs"
                          variant="subtle"
                          disabled={launching}
                          iconLeft={<Terminal className="w-3.5 h-3.5" />}
                          onClick={() => void handleOpenLogin(h.id)}
                        >
                          {launching ? 'Opening…' : 'Sign in'}
                        </Button>
                      </div>
                    );
                  })}
                  {loginLaunchStatus && <p role="status" className="px-3 py-1.5 text-micro text-ink-muted">{loginLaunchStatus}</p>}
                </>
              )}
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-caption text-rose-200">
              {error}
            </div>
          )}

          {/* Inline Composer */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (e.dataTransfer.files?.length) {
                void ingestFiles(e.dataTransfer.files);
              }
            }}
            className={`rounded-xl transition-all ${
              dragOver
                ? 'bg-surface-raised ring-1 ring-inset ring-white/15 shadow-[0_1px_3px_rgba(0,0,0,0.26),0_6px_14px_rgba(0,0,0,0.18)]'
                : 'bg-surface-popover sh-shadow-card focus-within:bg-surface-raised/80 focus-within:sh-shadow-card-focus'
            }`}
          >
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2 px-3.5 pt-3">
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="relative group rounded-lg overflow-hidden border border-line-subtle bg-black/40 w-16 h-16"
                  >
                    {isImageAttachment(att) ? (
                      <button
                        type="button"
                        onClick={() => {
                          const images = attachments.filter(isImageAttachment);
                          setLightbox({
                            images: images.map((a) => ({
                              src: a.previewDataUrl || mediaUrlForPath(a.path),
                              name: a.name,
                              path: a.path,
                            })),
                            index: images.indexOf(att),
                          });
                        }}
                        title={`Preview ${att.name}`}
                        className="w-full h-full block cursor-pointer"
                      >
                        <img
                          src={att.previewDataUrl || mediaUrlForPath(att.path)}
                          alt={att.name}
                          className="w-full h-full object-cover hover:brightness-110 transition-all"
                        />
                      </button>
                    ) : (
                      <AttachmentFileTile attachment={att} />
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveAttachment(att.id);
                      }}
                      title={`Remove ${att.name}`}
                      aria-label={`Remove ${att.name}`}
                      className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/80 text-ink-primary flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onPaste={(e) => void handlePaste(e)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleLaunch();
                }
              }}
              placeholder={
                headerTitle
                  ? `Message ${headerTitle}…`
                  : 'Write your first message…'
              }
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-body text-ink-primary placeholder:text-ink-faint focus:outline-none focus-visible:shadow-none max-h-60 overflow-y-auto leading-relaxed"
            />

            <div className="px-2 pb-2 pt-0.5 flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1 flex-wrap min-w-0">
                <IconButton
                  shape="circle"
                  label="Attach files (or paste / drop them)"
                  onClick={() => void handlePickImages()}
                >
                  <Plus className="w-4 h-4" strokeWidth={1.75} />
                </IconButton>
                {/* Project Selector Popover */}
                <div className="relative">
                  <button
                    ref={projectTriggerRef}
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen((v) => !v);
                      setModelMenuOpen(false);
                      setThinkingMenuOpen(false);
                      setCreatingProject(false);
                      setNewProjectError(null);
                    }}
                    title={draft.cwd}
                    className={`h-7 px-2 rounded-lg inline-flex items-center gap-1.5 text-caption leading-none transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none max-w-[220px] ${
                      projectMenuOpen
                        ? 'bg-white/[0.09] text-ink-primary'
                        : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.06]'
                    }`}
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-ink-faint shrink-0" strokeWidth={1.75} />
                    <span className="truncate leading-none translate-y-[0.5px]">{selectedProjectLabel}</span>
                    <ChevronDown className="w-3 h-3 text-ink-faint shrink-0 translate-y-[0.5px]" />
                  </button>

                  {projectMenuOpen && (
                    <PopoverSurface
                      width="auto"
                      onClose={() => setProjectMenuOpen(false)}
                      ignoreRef={projectTriggerRef}
                      className="absolute left-0 bottom-[calc(100%+8px)] z-40 w-80 p-2 space-y-2"
                    >
                      <div className="flex items-center gap-2 px-2.5 h-8 rounded-lg bg-surface-rail shadow-[inset_0_1px_2px_rgba(0,0,0,0.32)] focus-within:ring-1 focus-within:ring-white/15">
                        <Search className="w-3.5 h-3.5 text-ink-faint shrink-0" />
                        <input
                          autoFocus
                          value={projectSearch}
                          onChange={(e) => setProjectSearch(e.target.value)}
                          placeholder="Search harness projects…"
                          className="flex-1 min-w-0 bg-transparent text-caption text-ink-primary placeholder:text-ink-faint focus:outline-none focus-visible:shadow-none"
                        />
                      </div>

                      <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
                        {projects.length === 0 ? (
                          <div className="px-2.5 py-3 text-caption text-ink-faint text-center">
                            No matching projects
                          </div>
                        ) : (
                          projects.map((proj) => {
                            const active = draft.cwd === proj.path;
                            return (
                              <button
                                key={proj.path}
                                type="button"
                                onClick={() => {
                                  onUpdateDraft({ cwd: proj.path });
                                  setProjectMenuOpen(false);
                                }}
                                className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-white/[0.1] text-ink-primary'
                                    : 'text-ink-secondary hover:bg-white/[0.05]'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="text-caption font-medium truncate">
                                    {proj.name}
                                  </div>
                                  <div className="text-micro font-mono text-ink-faint truncate">
                                    {shortenPath(proj.path)}
                                  </div>
                                </div>
                                <div className="h-[1lh] text-caption flex items-center gap-1 shrink-0">
                                  {proj.harnesses.map((h) => (
                                    <HarnessLogo key={h} harness={h} size={12} />
                                  ))}
                                  {active && <Check className="w-3.5 h-3.5 text-ink-primary ml-0.5" />}
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>

                      <MenuDivider />

                      {creatingProject ? (
                        <form onSubmit={(e) => void handleCreateProject(e)} className="space-y-2 p-1">
                          <div className="text-micro text-ink-muted">
                            Create inside <span className="font-mono text-ink-secondary">{shortenPath(draft.cwd)}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <input
                              autoFocus
                              value={newProjectName}
                              onChange={(e) => setNewProjectName(e.target.value)}
                              placeholder="new-project-name"
                              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-surface-code border border-line-subtle text-caption text-ink-primary placeholder:text-ink-faint focus:outline-none focus:border-line-strong"
                            />
                            <Button size="xs" variant="primary" type="submit">
                              Create
                            </Button>
                          </div>
                          {newProjectError && (
                            <div className="text-micro text-rose-300">{newProjectError}</div>
                          )}
                        </form>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="subtle"
                            className="flex-1"
                            iconLeft={<FolderPlus className="w-3.5 h-3.5" />}
                            onClick={() => setCreatingProject(true)}
                          >
                            New project
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            className="flex-1"
                            iconLeft={<FolderOpen className="w-3.5 h-3.5" />}
                            onClick={() => void handleBrowseFolder()}
                          >
                            Browse…
                          </Button>
                        </div>
                      )}
                    </PopoverSurface>
                  )}
                </div>

                {/* Model Selector Popover (mirrors the selected harness's live models) */}
                <div className="relative">
                  <button
                    ref={modelTriggerRef}
                    type="button"
                    onClick={() => {
                      const nextOpen = !modelMenuOpen;
                      setModelMenuOpen(nextOpen);
                      setProjectMenuOpen(false);
                      setThinkingMenuOpen(false);
                      if (nextOpen) {
                        void window.superHarness?.getHarnessCatalog?.(false);
                      }
                    }}
                    disabled={!selectedGroup}
                    title={draft.model || defaultModelOption?.label || 'Select model'}
                    className={`h-7 px-2 rounded-lg inline-flex items-center gap-1.5 text-caption leading-none transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none max-w-[230px] disabled:opacity-45 disabled:cursor-not-allowed ${
                      modelMenuOpen
                        ? 'bg-white/[0.09] text-ink-primary'
                        : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.06]'
                    }`}
                  >
                    <span className="inline-flex items-center justify-center shrink-0">
                      {draft.harness ? (
                        <HarnessLogo harness={draft.harness} size={14} />
                      ) : (
                        <Cpu className="w-3.5 h-3.5 text-ink-faint" strokeWidth={1.75} />
                      )}
                    </span>
                    <span className="truncate leading-none translate-y-[0.5px]">
                      {selectedModelOption?.label ||
                        draft.model ||
                        (defaultModelOption ? `${defaultModelOption.label}` : 'Default model')}
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-ink-faint shrink-0" />
                  </button>

                  {modelMenuOpen && selectedGroup && (
                    <PopoverSurface
                      width="auto"
                      compact
                      onClose={() => setModelMenuOpen(false)}
                      ignoreRef={modelTriggerRef}
                      className="absolute left-0 bottom-[calc(100%+8px)] z-40 w-80"
                    >
                      <MenuFilter
                        autoFocus
                        value={modelSearch}
                        onChange={setModelSearch}
                        placeholder={`Filter ${headerTitle || ''} models…`}
                      />

                      <MenuList>
                        {!modelSearch.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              handleSelectModel('');
                            }}
                            className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                              !draft.model
                                ? 'bg-white/[0.1] text-ink-primary'
                                : 'text-ink-secondary hover:bg-white/[0.05]'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-caption font-medium">Harness default</div>
                              {defaultModelOption && (
                                <div className="text-micro text-ink-faint truncate">
                                  Currently {defaultModelOption.label}
                                </div>
                              )}
                            </div>
                            {!draft.model && (
                              <span className="h-[1lh] text-caption inline-flex items-center shrink-0">
                                <Check className="w-3.5 h-3.5 text-ink-primary" />
                              </span>
                            )}
                          </button>
                        )}

                        {filteredModels.map((m) => {
                          const active = Boolean(draft.model) && selectedModelOption?.id === m.id;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => {
                                handleSelectModel(m.id);
                              }}
                              className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                                active
                                  ? 'bg-white/[0.1] text-ink-primary'
                                  : 'text-ink-secondary hover:bg-white/[0.05]'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-caption font-medium truncate">{m.label}</span>
                                  {m.isDefault && <Badge tone="neutral">default</Badge>}
                                </div>
                                <div className="text-micro font-mono text-ink-faint truncate">
                                  {m.id}
                                </div>
                              </div>
                              {active && (
                                <span className="h-[1lh] text-caption inline-flex items-center shrink-0">
                                  <Check className="w-3.5 h-3.5 text-ink-primary" />
                                </span>
                              )}
                            </button>
                          );
                        })}

                        {modelSearch.trim() &&
                          !filteredModels.some((m) => m.id === modelSearch.trim()) && (
                            <button
                              type="button"
                              onClick={() => {
                                onUpdateDraft({ model: modelSearch.trim() });
                                setModelMenuOpen(false);
                              }}
                              className="w-full text-left px-2.5 py-2 rounded-lg text-caption text-ink-secondary hover:bg-white/[0.06] cursor-pointer"
                            >
                              Use custom model:{' '}
                              <span className="font-mono text-ink-primary">
                                {modelSearch.trim()}
                              </span>
                            </button>
                          )}
                      </MenuList>
                    </PopoverSurface>
                  )}
                </div>

                {/* Thinking / Reasoning Effort Selector Popover */}
                <div className="relative">
                  <button
                    ref={thinkingTriggerRef}
                    type="button"
                    onClick={() => {
                      setThinkingMenuOpen((v) => !v);
                      setModelMenuOpen(false);
                      setProjectMenuOpen(false);
                    }}
                    disabled={!selectedGroup || availableThinkingLevels.length === 0}
                    title="Model thinking mode"
                    className={`h-7 px-2 rounded-lg inline-flex items-center gap-1.5 text-caption leading-none transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none disabled:opacity-45 disabled:cursor-not-allowed ${
                      thinkingMenuOpen
                        ? 'bg-white/[0.09] text-ink-primary'
                        : 'text-ink-muted hover:text-ink-primary hover:bg-white/[0.06]'
                    }`}
                  >
                    <Brain className="w-3.5 h-3.5 text-ink-faint shrink-0" strokeWidth={1.75} />
                    <span className="leading-none translate-y-[0.5px]">
                      {draft.reasoningEffort
                        ? formatEffortLabel(draft.reasoningEffort)
                        : defaultThinkingLevel
                          ? formatEffortLabel(defaultThinkingLevel)
                          : 'Thinking'}
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-ink-faint shrink-0" />
                  </button>

                  {thinkingMenuOpen && selectedGroup && (
                    <PopoverSurface
                      width="auto"
                      onClose={() => setThinkingMenuOpen(false)}
                      ignoreRef={thinkingTriggerRef}
                      className="absolute left-0 bottom-[calc(100%+8px)] z-40 w-64 p-1.5 space-y-0.5"
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectThinking('')}
                        className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                          !draft.reasoningEffort
                            ? 'bg-white/[0.1] text-ink-primary'
                            : 'text-ink-secondary hover:bg-white/[0.05]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-caption font-medium">Harness default</div>
                          {defaultThinkingLevel && (
                            <div className="text-micro text-ink-faint">
                              Currently {formatEffortLabel(defaultThinkingLevel)}
                            </div>
                          )}
                        </div>
                        {!draft.reasoningEffort && (
                          <span className="h-[1lh] text-caption inline-flex items-center shrink-0">
                            <Check className="w-3.5 h-3.5 text-ink-primary" />
                          </span>
                        )}
                      </button>

                      <MenuDivider />

                      {availableThinkingLevels.map((lvl) => {
                        const active = draft.reasoningEffort === lvl;
                        const meta = EFFORT_META[lvl] ?? { label: lvl, hint: '' };
                        return (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => handleSelectThinking(lvl)}
                            className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                              active
                                ? 'bg-white/[0.1] text-ink-primary'
                                : 'text-ink-secondary hover:bg-white/[0.05]'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-caption font-medium">{meta.label}</span>
                                {defaultThinkingLevel === lvl && (
                                  <Badge tone="neutral">default</Badge>
                                )}
                              </div>
                              {meta.hint && (
                                <div className="text-micro text-ink-faint leading-snug">
                                  {meta.hint}
                                </div>
                              )}
                            </div>
                            {active && (
                              <span className="h-[1lh] text-caption inline-flex items-center shrink-0">
                                <Check className="w-3.5 h-3.5 text-ink-primary" />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </PopoverSurface>
                  )}
                </div>

                {draft.harness === 'claude-tmux' && (
                  <button
                    type="button"
                    onClick={() => onUpdateDraft({ remoteControl: !draft.remoteControl })}
                    aria-pressed={Boolean(draft.remoteControl)}
                    className={`h-7 px-2 rounded-lg inline-flex items-center gap-1.5 text-caption leading-none transition-colors cursor-pointer focus:outline-none focus-visible:shadow-none ${
                      draft.remoteControl
                        ? 'text-indigo-200 hover:bg-white/[0.06]'
                        : 'text-ink-faint hover:text-ink-primary hover:bg-white/[0.06]'
                    }`}
                  >
                    <Radio className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                    <span className="leading-none translate-y-[0.5px]">Remote</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <DictationButton
                  textareaRef={textareaRef}
                  value={prompt}
                  onChange={setPrompt}
                />
                <button
                  type="button"
                  disabled={busy || !selectedGroup || (!prompt.trim() && attachments.length === 0)}
                  onClick={() => void handleLaunch()}
                  title={selectedGroup ? 'Start conversation (Enter)' : 'Choose a harness first'}
                  aria-label="Start conversation"
                  className="w-7 h-7 rounded-full bg-ink-primary text-surface-rail flex items-center justify-center hover:bg-white disabled:opacity-25 disabled:cursor-not-allowed transition-all cursor-pointer"
                >
                  {busy ? (
                    <WorkingOrb tone="master" size="sm" />
                  ) : (
                    <ArrowUp className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
    </section>
  );
};

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Download, Eye, EyeOff, Play, Square, Trash2, X } from 'lucide-react';
import type {
  DictationMode,
  DictationSettings,
  DictationStatus,
  LocalDictationBackend,
  LocalDictationModelInfo,
  LocalDictationSettings,
  LocalDictationState,
  SuperHarnessSettings,
} from '../../shared/types';
import {
  Badge,
  Button,
  ChoicePills,
  IconButton,
  Input,
  Modal,
  ProgressBar,
  Select,
  SettingsGroup,
  SettingsRow,
  Switch,
  cn,
  shouldDismissPopover,
} from '../ui';

/** Optional injectable bridge used by Storybook and tests; defaults to `window.superHarness`. */
export interface DictationSettingsBridge {
  getLocalDictationState: () => Promise<LocalDictationState>;
  onLocalDictationState?: (cb: (state: LocalDictationState) => void) => () => void;
  startLocalDictationServer: (cfg: LocalDictationSettings) => Promise<{ ok: boolean; error?: string }>;
  stopLocalDictationServer: () => Promise<{ ok: boolean }>;
  downloadLocalDictationModel: (modelId: string) => Promise<{ ok: boolean; error?: string }>;
  cancelLocalDictationDownload: () => Promise<{ ok: boolean }>;
  deleteLocalDictationModel: (modelId: string) => Promise<{ ok: boolean }>;
  getDictationStatus: (cfg: DictationSettings) => Promise<DictationStatus>;
}

interface Props {
  settings: SuperHarnessSettings;
  onUpdateSettings: (patch: Partial<SuperHarnessSettings>) => void;
  /** Extra rows for the Desktop group (the shortcut recorder). */
  extraRows?: React.ReactNode;
  /** Optional bridge override for Storybook / unit tests. */
  bridge?: DictationSettingsBridge;
  /** Optional initial local state (avoids flicker in Storybook / tests). */
  initialLocalState?: LocalDictationState;
  /** Story/test helper: open the model dropdown on mount. */
  defaultDropdownOpen?: boolean;
  /** Story/test helper: open the download confirmation modal for a model ID on mount. */
  initialConfirmModelId?: string;
}

type TestState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; status: DictationStatus };

export interface ParsedModelDisplay {
  name: string;
  quant: string | null;
  sizeLabel: string;
}

export function formatModelBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

/** Splits `"Whisper Large v3 Turbo (FP16)"` into `{ name, quant, sizeLabel }`. */
export function parseModelDisplay(
  model: Pick<LocalDictationModelInfo, 'id' | 'label' | 'sizeBytes' | 'downloadedBytes'>
): ParsedModelDisplay {
  const match = model.label.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  const name = match ? match[1].trim() : model.label.trim();
  const quant = match ? match[2].trim().toUpperCase() : null;
  const sizeLabel = formatModelBytes(model.downloadedBytes ?? model.sizeBytes);
  return { name, quant, sizeLabel };
}

function backendLabel(backend: string): string {
  switch (backend) {
    case 'cuda':
      return 'NVIDIA CUDA';
    case 'vulkan':
      return 'Vulkan GPU';
    case 'metal':
      return 'Apple Metal';
    case 'cpu':
      return 'CPU';
    default:
      return backend;
  }
}

export interface DictationModelDropdownProps {
  models: LocalDictationModelInfo[];
  selectedModelId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (model: LocalDictationModelInfo) => void;
  onDelete?: (modelId: string) => void;
  disabled?: boolean;
  downloadingModelId?: string;
}

/** Custom model selector displaying model name, quant type badge, and size. */
export const DictationModelDropdown: React.FC<DictationModelDropdownProps> = ({
  models,
  selectedModelId,
  open,
  onOpenChange,
  onSelect,
  onDelete,
  disabled = false,
  downloadingModelId,
}) => {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; width: number; flipUp: boolean } | null>(
    null
  );
  const [highlightIdx, setHighlightIdx] = useState<number>(-1);

  const selectedModel = models.find((m) => m.id === selectedModelId) ?? models[0];
  const selectedDisplay = selectedModel ? parseModelDisplay(selectedModel) : null;

  const updateCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estimatedHeight = Math.min(models.length * 42 + 14, 280);
    const spaceBelow = window.innerHeight - rect.bottom;
    const flipUp = spaceBelow < estimatedHeight + 12 && rect.top > estimatedHeight + 12;
    const width = Math.max(rect.width, 356);
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const left = Math.min(Math.max(8, rect.right - width), maxLeft);
    setCoords({
      top: flipUp ? rect.top - 6 : rect.bottom + 6,
      left,
      width,
      flipUp,
    });
  }, [models.length]);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updateCoords();
    const idx = models.findIndex((m) => m.id === selectedModelId);
    setHighlightIdx(idx >= 0 ? idx : 0);
  }, [open, models, selectedModelId, updateCoords]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (shouldDismissPopover(e.target as Node | null, menuRef.current, triggerRef.current)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (models.length === 0 ? -1 : (i + 1) % models.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (models.length === 0 ? -1 : (i - 1 + models.length) % models.length));
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (models.length > 0) setHighlightIdx(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        if (models.length > 0) setHighlightIdx(models.length - 1);
      } else if (e.key === 'Enter') {
        if (highlightIdx >= 0 && highlightIdx < models.length) {
          e.preventDefault();
          onOpenChange(false);
          onSelect(models[highlightIdx]);
        }
      }
    };
    const onReflow = () => updateCoords();
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [open, models, highlightIdx, onOpenChange, onSelect, updateCoords]);

  const hasAnyDeletable = Boolean(
    onDelete && models.some((m) => m.downloaded && m.id !== selectedModelId && m.id !== downloadingModelId)
  );

  const menu =
    open && coords ? (
      <div
        ref={menuRef}
        role="listbox"
        aria-label="Whisper models"
        style={{
          position: 'fixed',
          top: coords.top,
          left: coords.left,
          width: coords.width,
          transform: coords.flipUp ? 'translateY(-100%)' : undefined,
        }}
        className={cn(
          'sh-no-drag z-[9999] rounded-xl bg-surface-popover p-1.5 select-none',
          'shadow-[0_6px_18px_rgba(0,0,0,0.42),0_1px_2px_rgba(0,0,0,0.32),inset_0_1px_0_rgba(255,255,255,0.06)]'
        )}
      >
        <div className="space-y-0.5 max-h-64 overflow-y-auto sh-scroll-hover">
          {models.map((m, idx) => {
            const parsed = parseModelDisplay(m);
            const isSelected = m.id === selectedModelId;
            const isHighlighted = idx === highlightIdx;
            const isDownloading = downloadingModelId === m.id;
            const canDelete = Boolean(onDelete && m.downloaded && !isSelected && !isDownloading);

            return (
              <div
                key={m.id}
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setHighlightIdx(idx)}
                onClick={() => {
                  if (disabled) return;
                  onOpenChange(false);
                  onSelect(m);
                }}
                className={cn(
                  'group flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-caption transition-colors cursor-pointer',
                  isSelected
                    ? 'bg-white/[0.08] text-ink-primary'
                    : isHighlighted
                      ? 'bg-white/[0.06] text-ink-primary'
                      : 'text-ink-secondary hover:bg-white/[0.06] hover:text-ink-primary'
                )}
              >
                <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
                  {isSelected && m.downloaded ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : m.downloaded ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400/75" title="Downloaded" />
                  ) : (
                    <Download className="w-3 h-3 text-ink-faint" />
                  )}
                </span>

                <span className={cn('truncate flex-1 min-w-0 leading-none pt-[0.5px]', isSelected && 'font-medium')}>
                  {parsed.name}
                </span>

                <span className="shrink-0 w-11 flex items-center justify-end">
                  {parsed.quant && (
                    <Badge tone="neutral" size="xs" mono>
                      {parsed.quant}
                    </Badge>
                  )}
                </span>

                <span className="shrink-0 w-[56px] text-right text-micro font-mono tabular-nums leading-none sh-cap-center text-ink-muted">
                  {parsed.sizeLabel}
                </span>

                {hasAnyDeletable && (
                  <span className="shrink-0 w-5 h-5 flex items-center justify-center">
                    {canDelete && (
                      <button
                        type="button"
                        aria-label={`Delete ${m.label}`}
                        title={`Delete ${m.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDelete?.(m.id);
                        }}
                        className="w-5 h-5 rounded flex items-center justify-center text-ink-faint opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-rose-300 hover:bg-rose-500/15 transition-all cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label="Transcription model"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled || models.length === 0}
        onClick={() => onOpenChange(!open)}
        className={cn(
          'sh-no-drag w-[324px] max-w-full h-8 px-3 rounded-lg text-left flex items-center gap-2 transition-all cursor-pointer select-none',
          'bg-surface-raised hover:bg-surface-bubble text-ink-primary',
          'shadow-[0_1px_2px_rgba(0,0,0,0.24),inset_0_1px_0_rgba(255,255,255,0.06)]',
          'focus:outline-none focus-visible:shadow-none focus-visible:ring-1 focus-visible:ring-white/20 disabled:opacity-45 disabled:cursor-not-allowed',
          open && 'bg-surface-bubble ring-1 ring-white/15'
        )}
      >
        {selectedDisplay ? (
          <>
            <span className="text-caption text-ink-primary truncate flex-1 min-w-0 leading-none pt-[0.5px]">
              {selectedDisplay.name}
            </span>
            {selectedDisplay.quant && (
              <Badge tone="neutral" size="xs" mono className="shrink-0">
                {selectedDisplay.quant}
              </Badge>
            )}
            <span className="shrink-0 text-micro font-mono tabular-nums leading-none sh-cap-center text-ink-muted">
              {selectedDisplay.sizeLabel}
            </span>
          </>
        ) : (
          <span className="text-caption text-ink-faint flex-1">Loading models…</span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'w-3.5 h-3.5 text-ink-muted shrink-0 transition-transform duration-150',
            open && 'rotate-180 text-ink-secondary'
          )}
        />
      </button>
      {menu && (typeof document !== 'undefined' && document.body ? createPortal(menu, document.body) : menu)}
    </>
  );
};

/** Settings → Dictation: built-in native whisperd server (default) or an external OpenAI-compatible server. */
export const DictationSettingsPane: React.FC<Props> = ({
  settings,
  onUpdateSettings,
  extraRows,
  bridge: bridgeProp,
  initialLocalState,
  defaultDropdownOpen = false,
  initialConfirmModelId,
}) => {
  const saved: DictationSettings = settings.dictation ?? { baseUrl: '' };
  const mode: DictationMode = saved.mode ?? (saved.baseUrl?.trim() ? 'external' : 'local');

  // The saved API key never reaches the renderer (only `hasApiKey`); the field holds a new key.
  const [draft, setDraft] = useState({
    baseUrl: saved.baseUrl ?? '',
    apiKey: '',
    model: saved.model ?? '',
    language: saved.language ?? '',
  });
  const [showKey, setShowKey] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [localState, setLocalState] = useState<LocalDictationState | null>(initialLocalState ?? null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(defaultDropdownOpen);
  const [confirmModel, setConfirmModel] = useState<LocalDictationModelInfo | null>(() => {
    if (!initialConfirmModelId || !initialLocalState) return null;
    return initialLocalState.models.find((m) => m.id === initialConfirmModelId) ?? null;
  });
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // Capture Escape when our confirmation modal is open so parent SettingsModal stays open.
  useEffect(() => {
    if (!confirmModel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setConfirmModel(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [confirmModel]);

  const getBridge = useCallback((): DictationSettingsBridge | undefined => {
    if (bridgeProp) return bridgeProp;
    const winBridge = window.superHarness;
    if (typeof winBridge?.getLocalDictationState === 'function') {
      return winBridge;
    }
    return undefined;
  }, [bridgeProp]);

  // Follow changes made elsewhere.
  useEffect(() => {
    setDraft({
      baseUrl: saved.baseUrl ?? '',
      apiKey: '',
      model: saved.model ?? '',
      language: saved.language ?? '',
    });
  }, [saved.baseUrl, saved.hasApiKey, saved.model, saved.language]);

  // Fetch local hardware/model/server state & subscribe to live updates.
  useEffect(() => {
    let alive = true;
    const bridge = getBridge();
    if (!bridge) return;

    void bridge.getLocalDictationState().then((st) => {
      if (alive) setLocalState(st);
    });
    const unsub =
      typeof bridge.onLocalDictationState === 'function'
        ? bridge.onLocalDictationState((st) => {
            if (alive) setLocalState(st);
          })
        : undefined;
    return () => {
      alive = false;
      unsub?.();
    };
  }, [getBridge]);

  const commit = (key: keyof typeof draft) => {
    const value = draft[key].trim();
    if ((saved[key] ?? '') === value) return;
    onUpdateSettings({ dictation: { ...saved, [key]: value } });
    if (key === 'apiKey') setDraft((d) => ({ ...d, apiKey: '' }));
    setTest({ kind: 'idle' });
  };

  const clearApiKey = () => {
    onUpdateSettings({ dictation: { ...saved, apiKey: '' } });
    setTest({ kind: 'idle' });
  };

  const field = (key: keyof typeof draft) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [key]: e.target.value })),
    onBlur: () => commit(key),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
    },
  });

  const setMode = (nextMode: DictationMode) => {
    if (nextMode === mode) return;
    const defaultModelId =
      saved.local?.modelId || localState?.hardware.recommendedModelId || 'small-q8_0';
    onUpdateSettings({
      dictation: {
        ...saved,
        mode: nextMode,
        local:
          nextMode === 'local'
            ? {
                modelId: defaultModelId,
                backend: saved.local?.backend ?? 'auto',
                autoStart: saved.local?.autoStart ?? true,
                port: saved.local?.port,
              }
            : saved.local,
      },
    });
    setTest({ kind: 'idle' });
  };

  const updateLocal = (patch: Partial<NonNullable<DictationSettings['local']>>) => {
    const current = saved.local ?? {
      modelId: localState?.hardware.recommendedModelId || 'small-q8_0',
      backend: 'auto' as LocalDictationBackend,
      autoStart: true,
    };
    onUpdateSettings({
      dictation: {
        ...saved,
        mode: 'local',
        local: { ...current, ...patch },
      },
    });
  };

  const selectedModelId =
    saved.local?.modelId || localState?.hardware.recommendedModelId || 'small-q8_0';
  const selectedBackend: LocalDictationBackend = saved.local?.backend ?? 'auto';
  const autoStart = saved.local?.autoStart ?? true;

  const handleStartLocal = async (overrideModelId?: string, overrideBackend?: LocalDictationBackend) => {
    const bridge = getBridge();
    if (!bridge) return;
    const modelId = overrideModelId ?? selectedModelId;
    const backend = overrideBackend ?? selectedBackend;
    setBusyAction('start');
    try {
      await bridge.startLocalDictationServer({
        modelId,
        backend,
        autoStart,
        port: saved.local?.port,
      });
      const st = await bridge.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopLocal = async () => {
    const bridge = getBridge();
    if (!bridge) return;
    setBusyAction('stop');
    try {
      await bridge.stopLocalDictationServer();
      const st = await bridge.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const activateModel = (modelId: string) => {
    updateLocal({ modelId });
    if (localState?.phase === 'running' && localState.activeModelId !== modelId) {
      void handleStartLocal(modelId, selectedBackend);
    }
  };

  const handleDownloadAndSelect = async (model: LocalDictationModelInfo) => {
    const bridge = getBridge();
    if (!bridge) return;
    setConfirmModel(null);
    setDownloadError(null);
    setBusyAction(`dl:${model.id}`);
    try {
      const res = await bridge.downloadLocalDictationModel(model.id);
      const st = await bridge.getLocalDictationState();
      setLocalState(st);
      if (res.ok) {
        activateModel(model.id);
      } else if (res.error && !/cancel/i.test(res.error)) {
        setDownloadError(res.error);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    const bridge = getBridge();
    if (!bridge) return;
    setBusyAction(`del:${modelId}`);
    try {
      await bridge.deleteLocalDictationModel(modelId);
      const st = await bridge.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDropdownSelect = (model: LocalDictationModelInfo) => {
    setDownloadError(null);
    if (model.downloaded) {
      if (model.id !== selectedModelId || localState?.activeModelId !== model.id) {
        activateModel(model.id);
      }
      return;
    }
    // Not downloaded yet: prompt before downloading so the user can confirm or pick another model.
    setConfirmModel(model);
  };

  const handleCancelDownload = async () => {
    const bridge = getBridge();
    if (!bridge) return;
    await bridge.cancelLocalDictationDownload();
  };

  const runTest = async () => {
    const bridge = getBridge();
    if (!bridge) return;
    setTest({ kind: 'busy' });
    const status = await bridge.getDictationStatus({
      ...saved,
      mode: 'external',
      baseUrl: draft.baseUrl.trim(),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      model: draft.model.trim(),
      language: draft.language.trim(),
    });
    setTest({ kind: 'done', status });
  };

  let testLine: React.ReactNode = null;
  if (test.kind === 'done') {
    const st = test.status;
    testLine = !st.configured ? (
      <span className="text-ink-muted">Enter a server URL first</span>
    ) : st.healthy ? (
      <span className="inline-flex items-center gap-1.5 text-ink-secondary">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
        <span className="truncate">Connected{st.model ? ` · ${st.model}` : ''}</span>
      </span>
    ) : (
      <span className="text-rose-300/90 break-words">{st.error || 'Not reachable'}</span>
    );
  }

  const hw = localState?.hardware;
  const hwSummary = hw
    ? hw.hasGpu && hw.gpuName
      ? `${hw.gpuName}${hw.vramMb ? ` · ${Math.round(hw.vramMb / 1024)} GB` : ''}`
      : `CPU · ${hw.cpuCores} cores`
    : undefined;

  const phase = localState?.phase ?? 'stopped';
  const isBusyPhase = phase === 'installing' || phase === 'starting' || busyAction === 'start';
  const activeDownload = localState?.download;
  const downloadingModel = activeDownload
    ? localState?.models.find((m) => m.id === activeDownload.modelId)
    : undefined;

  let serverStatusNode: React.ReactNode;
  if (phase === 'running') {
    serverStatusNode = (
      <span className="inline-flex items-center gap-1.5 text-ink-secondary">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
        <span className="truncate">
          Running{localState?.activeBackend ? ` · ${backendLabel(localState.activeBackend)}` : ''}
        </span>
      </span>
    );
  } else if (phase === 'installing' || phase === 'starting') {
    serverStatusNode = (
      <span className="inline-flex items-center gap-1.5 text-amber-300/90">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
        <span className="truncate">{localState?.statusMessage || 'Starting…'}</span>
      </span>
    );
  } else if (phase === 'error' && localState?.error) {
    serverStatusNode = <span className="text-rose-300/90 break-words">{localState.error}</span>;
  } else {
    serverStatusNode = <span className="text-ink-muted">Stopped</span>;
  }

  const modelRowDescription = activeDownload ? (
    <div className="flex items-center gap-2 pt-1 max-w-xs">
      <ProgressBar value={activeDownload.percent} tone="antigravity" size="sm" className="flex-1" />
      <span className="text-[11px] font-mono text-ink-muted tabular-nums shrink-0">
        {downloadingModel ? `${parseModelDisplay(downloadingModel).quant ?? ''} ` : ''}
        {activeDownload.percent}% · {formatModelBytes(activeDownload.downloadedBytes)} /{' '}
        {formatModelBytes(activeDownload.totalBytes)}
      </span>
      <IconButton size="xs" label="Cancel download" onClick={() => void handleCancelDownload()}>
        <X className="w-3.5 h-3.5" />
      </IconButton>
    </div>
  ) : downloadError ? (
    <span className="text-rose-300/90">{downloadError}</span>
  ) : undefined;

  const confirmDisplay = confirmModel ? parseModelDisplay(confirmModel) : null;

  return (
    <div className="space-y-7">
      <SettingsGroup title="Engine">
        <SettingsRow
          label="Mode"
          control={
            <ChoicePills<DictationMode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'local', label: 'Built-in' },
                { value: 'external', label: 'External' },
              ]}
            />
          }
        />
      </SettingsGroup>

      {mode === 'external' ? (
        <SettingsGroup title="External Server">
          <SettingsRow
            label="Server URL"
            description={saved.hasApiKey ? "Changing servers clears the saved API key." : undefined}
            control={
              <Input
                inputSize="sm"
                mono
                className="w-72"
                placeholder="http://host:8122"
                {...field('baseUrl')}
              />
            }
          />
          <SettingsRow
            label="API key"
            control={
              <div className="flex items-center gap-1.5">
                <Input
                  inputSize="sm"
                  mono
                  className="w-60"
                  type={showKey ? 'text' : 'password'}
                  placeholder={saved.hasApiKey ? 'Key saved' : 'Optional'}
                  autoComplete="off"
                  spellCheck={false}
                  {...field('apiKey')}
                />
                <IconButton label={showKey ? 'Hide API key' : 'Show API key'} onClick={() => setShowKey((v) => !v)}>
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </IconButton>
                {saved.hasApiKey && (
                  <IconButton label="Remove saved API key" onClick={clearApiKey}>
                    <X className="w-3.5 h-3.5" />
                  </IconButton>
                )}
              </div>
            }
          />
          <SettingsRow
            label="Model"
            control={<Input inputSize="sm" className="w-56" placeholder="Server default" {...field('model')} />}
          />
          <SettingsRow
            label="Language"
            control={<Input inputSize="sm" className="w-24" placeholder="Auto" {...field('language')} />}
          />
          <SettingsRow
            label="Connection"
            description={testLine ?? undefined}
            control={
              <Button
                size="sm"
                variant="secondary"
                loading={test.kind === 'busy'}
                disabled={test.kind === 'busy'}
                onClick={() => void runTest()}
              >
                Test
              </Button>
            }
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup title="Local Server">
          <SettingsRow
            label="Server"
            description={serverStatusNode}
            control={
              phase === 'running' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  iconLeft={<Square className="w-3 h-3" />}
                  loading={busyAction === 'stop'}
                  disabled={busyAction !== null}
                  onClick={() => void handleStopLocal()}
                >
                  Stop
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  iconLeft={<Play className="w-3 h-3" />}
                  loading={isBusyPhase}
                  disabled={isBusyPhase || Boolean(activeDownload)}
                  onClick={() => void handleStartLocal()}
                >
                  Start
                </Button>
              )
            }
          />

          <SettingsRow
            label="Model"
            description={modelRowDescription}
            control={
              <DictationModelDropdown
                models={localState?.models ?? []}
                selectedModelId={selectedModelId}
                open={dropdownOpen}
                onOpenChange={setDropdownOpen}
                onSelect={handleDropdownSelect}
                onDelete={(id) => void handleDeleteModel(id)}
                disabled={Boolean(activeDownload) || isBusyPhase}
                downloadingModelId={activeDownload?.modelId}
              />
            }
          />

          <SettingsRow
            label="Accelerator"
            description={hwSummary}
            control={
              <Select
                inputSize="sm"
                className="w-48"
                value={selectedBackend}
                onChange={(e) => {
                  const next = e.target.value as LocalDictationBackend;
                  updateLocal({ backend: next });
                  if (localState?.phase === 'running') {
                    void handleStartLocal(selectedModelId, next);
                  }
                }}
              >
                <option value="auto">
                  Auto ({hw ? backendLabel(hw.recommendedBackend) : 'Detecting'})
                </option>
                {(hw?.availableBackends ?? ['cpu']).map((b) => (
                  <option key={b} value={b}>
                    {backendLabel(b)}
                  </option>
                ))}
              </Select>
            }
          />

          <SettingsRow
            label="Start automatically"
            control={
              <Switch checked={autoStart} onChange={(checked) => updateLocal({ autoStart: checked })} />
            }
          />

          <SettingsRow
            label="Language"
            control={<Input inputSize="sm" className="w-24" placeholder="Auto" {...field('language')} />}
          />
        </SettingsGroup>
      )}

      {extraRows && <SettingsGroup title="Desktop">{extraRows}</SettingsGroup>}

      {confirmModel && confirmDisplay && (
        <Modal
          open
          width="sm"
          title="Download model?"
          icon={<Download className="w-4 h-4" />}
          onClose={() => setConfirmModel(null)}
          footer={
            <>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setConfirmModel(null);
                  setDropdownOpen(true);
                }}
              >
                Choose another
              </Button>
              <Button
                size="sm"
                variant="primary"
                iconLeft={<Download className="w-3.5 h-3.5" />}
                onClick={() => void handleDownloadAndSelect(confirmModel)}
              >
                Download ({confirmDisplay.sizeLabel})
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            <div className="rounded-xl bg-surface-subtle px-3.5 py-2.5 flex items-center gap-2 shadow-[inset_0_1px_2px_rgba(0,0,0,0.28)]">
              <span className="text-caption font-medium text-ink-primary truncate flex-1 leading-none pt-[0.5px]">
                {confirmDisplay.name}
              </span>
              {confirmDisplay.quant && (
                <Badge tone="neutral" size="xs" mono className="shrink-0">
                  {confirmDisplay.quant}
                </Badge>
              )}
              <span className="shrink-0 text-micro font-mono tabular-nums leading-none sh-cap-center text-ink-muted">
                {confirmDisplay.sizeLabel}
              </span>
            </div>
            <p className="text-caption text-ink-secondary">
              This model isn&apos;t downloaded yet. Download it now, or pick another model.
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
};

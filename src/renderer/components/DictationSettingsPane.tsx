import React, { useEffect, useState } from 'react';
import { Check, Cpu, Download, Eye, EyeOff, Play, Square, Trash2, X } from 'lucide-react';
import type {
  DictationMode,
  DictationSettings,
  DictationStatus,
  LocalDictationBackend,
  LocalDictationModelInfo,
  LocalDictationState,
  SuperHarnessSettings,
} from '../../shared/types';
import {
  Badge,
  Button,
  ChoicePills,
  IconButton,
  Input,
  ProgressBar,
  Select,
  SettingsGroup,
  SettingsRow,
  Switch,
} from '../ui';

interface Props {
  settings: SuperHarnessSettings;
  onUpdateSettings: (patch: Partial<SuperHarnessSettings>) => void;
  /** Extra rows for the Desktop group (the shortcut recorder). */
  extraRows?: React.ReactNode;
}

type TestState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; status: DictationStatus };

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

function backendLabel(backend: string): string {
  switch (backend) {
    case 'cuda':
      return 'NVIDIA CUDA';
    case 'metal':
      return 'Apple Metal';
    case 'openvino':
      return 'Intel OpenVINO';
    case 'cpu':
      return 'CPU';
    default:
      return backend;
  }
}

/** Settings → Dictation: either an external OpenAI-compatible server or the built-in local Whisper server. */
export const DictationSettingsPane: React.FC<Props> = ({ settings, onUpdateSettings, extraRows }) => {
  const saved: DictationSettings = settings.dictation ?? { baseUrl: '' };
  const mode: DictationMode = saved.mode ?? 'external';

  const [draft, setDraft] = useState({
    baseUrl: saved.baseUrl ?? '',
    apiKey: saved.apiKey ?? '',
    model: saved.model ?? '',
    language: saved.language ?? '',
  });
  const [showKey, setShowKey] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [localState, setLocalState] = useState<LocalDictationState | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Follow changes made elsewhere (another window, the one-time YapYap prefill).
  useEffect(() => {
    setDraft({
      baseUrl: saved.baseUrl ?? '',
      apiKey: saved.apiKey ?? '',
      model: saved.model ?? '',
      language: saved.language ?? '',
    });
  }, [saved.baseUrl, saved.apiKey, saved.model, saved.language]);

  // Fetch local hardware/model/server state & subscribe to live updates.
  useEffect(() => {
    let alive = true;
    const bridge = window.superHarness;
    if (typeof bridge?.getLocalDictationState !== 'function') return;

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
  }, []);

  const commit = (key: keyof typeof draft) => {
    const value = draft[key].trim();
    if ((saved[key] ?? '') === value) return;
    onUpdateSettings({ dictation: { ...saved, [key]: value } });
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
    const modelId = overrideModelId ?? selectedModelId;
    const backend = overrideBackend ?? selectedBackend;
    setBusyAction('start');
    try {
      await window.superHarness.startLocalDictationServer({
        modelId,
        backend,
        autoStart,
        port: saved.local?.port,
      });
      const st = await window.superHarness.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopLocal = async () => {
    setBusyAction('stop');
    try {
      await window.superHarness.stopLocalDictationServer();
      const st = await window.superHarness.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadModel = async (modelId: string) => {
    setBusyAction(`dl:${modelId}`);
    try {
      const res = await window.superHarness.downloadLocalDictationModel(modelId);
      const st = await window.superHarness.getLocalDictationState();
      setLocalState(st);
      if (res.ok && !saved.local?.modelId) {
        updateLocal({ modelId });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setBusyAction(`del:${modelId}`);
    try {
      await window.superHarness.deleteLocalDictationModel(modelId);
      const st = await window.superHarness.getLocalDictationState();
      setLocalState(st);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectModel = (model: LocalDictationModelInfo) => {
    updateLocal({ modelId: model.id });
    if (localState?.phase === 'running' && localState.activeModelId !== model.id) {
      void handleStartLocal(model.id, selectedBackend);
    }
  };

  const runTest = async () => {
    setTest({ kind: 'busy' });
    const status = await window.superHarness.getDictationStatus({
      ...saved,
      mode: 'external',
      baseUrl: draft.baseUrl.trim(),
      apiKey: draft.apiKey.trim(),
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
      ? `${hw.gpuName}${hw.vramMb ? ` (${Math.round(hw.vramMb / 1024)} GB)` : ''} · ${backendLabel(hw.recommendedBackend)}`
      : `CPU (${hw.cpuCores} cores)`
    : 'Detecting hardware…';

  const phase = localState?.phase ?? 'stopped';
  const isBusyPhase = phase === 'installing' || phase === 'starting' || busyAction === 'start';

  let serverStatusNode: React.ReactNode;
  if (phase === 'running') {
    serverStatusNode = (
      <span className="inline-flex items-center gap-1.5 text-ink-secondary">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
        <span className="truncate">
          Running on {localState?.baseUrl}
          {localState?.activeModelId ? ` · ${localState.activeModelId}` : ''}
          {localState?.activeBackend ? ` (${backendLabel(localState.activeBackend)})` : ''}
        </span>
      </span>
    );
  } else if (phase === 'installing' || phase === 'starting') {
    serverStatusNode = (
      <span className="inline-flex items-center gap-1.5 text-amber-300/90">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
        <span className="truncate">{localState?.statusMessage || 'Starting built-in server…'}</span>
      </span>
    );
  } else if (phase === 'error' && localState?.error) {
    serverStatusNode = <span className="text-rose-300/90 break-words">{localState.error}</span>;
  } else {
    serverStatusNode = (
      <span className="text-ink-muted">
        Stopped. Start to transcribe locally for both Desktop and paired phones.
      </span>
    );
  }

  return (
    <div className="space-y-7">
      <SettingsGroup
        title="Transcription Engine"
        description="Use an external OpenAI-compatible server (like Yap Yap on another machine) or run Superharness's built-in local Whisper server on this computer. Paired phones automatically proxy through whichever you pick."
      >
        <SettingsRow
          label="Mode"
          description="Where voice audio is transcribed"
          control={
            <ChoicePills<DictationMode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'external', label: 'External server' },
                { value: 'local', label: 'Built-in (Local)' },
              ]}
            />
          }
        />
      </SettingsGroup>

      {mode === 'external' ? (
        <SettingsGroup
          title="External Server"
          description="Any OpenAI-compatible transcription server (POST /v1/audio/transcriptions)."
        >
          <SettingsRow
            label="Server URL"
            description="For example http://192.168.0.10:8122"
            control={
              <Input inputSize="sm" mono className="w-72" placeholder="http://host:port" {...field('baseUrl')} />
            }
          />
          <SettingsRow
            label="API key"
            description="Optional. Sent as a Bearer token"
            control={
              <div className="flex items-center gap-1.5">
                <Input
                  inputSize="sm"
                  mono
                  className="w-60"
                  type={showKey ? 'text' : 'password'}
                  placeholder="None"
                  autoComplete="off"
                  spellCheck={false}
                  {...field('apiKey')}
                />
                <IconButton label={showKey ? 'Hide API key' : 'Show API key'} onClick={() => setShowKey((v) => !v)}>
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </IconButton>
              </div>
            }
          />
          <SettingsRow
            label="Model"
            description="Optional. Leave blank for the server default"
            control={<Input inputSize="sm" className="w-56" placeholder="Server default" {...field('model')} />}
          />
          <SettingsRow
            label="Language"
            description="Optional ISO code such as en. Leave blank to auto-detect"
            control={<Input inputSize="sm" className="w-28" placeholder="Auto" {...field('language')} />}
          />
          <SettingsRow
            label="Connection"
            description={testLine ?? 'Checks the server and the API key'}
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
        <>
          <SettingsGroup
            title="Built-in Server"
            description="Runs a local OpenAI-compatible Whisper server (distilled from Yap Yap) bound to 127.0.0.1 with an ephemeral token."
          >
            <SettingsRow
              label="Hardware"
              description={
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                  <span>{hwSummary}</span>
                  {hw && !hw.hasFfmpeg && (
                    <Badge tone="warning" size="xs">
                      ffmpeg missing (needed for iPhone m4a)
                    </Badge>
                  )}
                  {hw && !hw.hasUv && !hw.hasPython && (
                    <Badge tone="danger" size="xs">
                      Install uv or Python 3.12+
                    </Badge>
                  )}
                </span>
              }
              control={
                <Badge tone={hw?.hasGpu ? 'success' : 'neutral'} size="sm">
                  {hw?.hasGpu ? 'GPU accelerated' : 'CPU mode'}
                </Badge>
              }
            />
            <SettingsRow
              label="Server"
              description={serverStatusNode}
              control={
                phase === 'running' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyAction === 'stop'}
                    disabled={busyAction !== null}
                    onClick={() => void handleStopLocal()}
                  >
                    <Square className="w-3 h-3" />
                    Stop
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={isBusyPhase}
                    disabled={isBusyPhase || Boolean(localState?.download)}
                    onClick={() => void handleStartLocal()}
                  >
                    <Play className="w-3 h-3" />
                    Start
                  </Button>
                )
              }
            />
            <SettingsRow
              label="Accelerator"
              description={
                hw?.recommendedBackend === 'cuda' && !hw.hasCudaToolkit
                  ? 'CUDA GPU detected (install CUDA toolkit nvcc for GPU compilation, otherwise runs on CPU)'
                  : 'Auto picks the fastest detected accelerator on this machine'
              }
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
              description="Launch the local dictation server when Superharness opens"
              control={
                <Switch
                  checked={autoStart}
                  onChange={(checked) => updateLocal({ autoStart: checked })}
                />
              }
            />
            <SettingsRow
              label="Language"
              description="Optional ISO code such as en. Leave blank to auto-detect"
              control={<Input inputSize="sm" className="w-28" placeholder="Auto" {...field('language')} />}
            />
          </SettingsGroup>

          <SettingsGroup
            title="Models"
            description="Downloaded directly from Hugging Face into ~/.config/super-harness/dictation/models. Pick a larger model on GPU or a smaller one for fast CPU transcription."
          >
            {(localState?.models ?? []).map((m) => {
              const isSelected = m.id === selectedModelId;
              const isDownloading = localState?.download?.modelId === m.id;
              const dl = isDownloading ? localState?.download : undefined;

              return (
                <SettingsRow
                  key={m.id}
                  label={m.label}
                  description={
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5 text-ink-muted">
                        <span>
                          {m.description} · {formatBytes(m.downloadedBytes ?? m.sizeBytes)}
                        </span>
                        {m.recommended && (
                          <Badge tone="accent" size="xs">
                            Recommended
                          </Badge>
                        )}
                        {isSelected && m.downloaded && (
                          <Badge tone="success" size="xs" icon={<Check className="w-2.5 h-2.5" />}>
                            Selected
                          </Badge>
                        )}
                      </div>
                      {dl && (
                        <div className="flex items-center gap-2 max-w-xs">
                          <ProgressBar value={dl.percent} tone="antigravity" size="sm" className="flex-1" />
                          <span className="text-[11px] font-mono text-ink-muted tabular-nums shrink-0">
                            {dl.percent}% ({formatBytes(dl.downloadedBytes)} / {formatBytes(dl.totalBytes)})
                          </span>
                        </div>
                      )}
                    </div>
                  }
                  control={
                    isDownloading ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void window.superHarness.cancelLocalDictationDownload()}
                      >
                        <X className="w-3.5 h-3.5" />
                        Cancel
                      </Button>
                    ) : m.downloaded ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          variant={isSelected ? 'secondary' : 'primary'}
                          disabled={isSelected || isBusyPhase}
                          onClick={() => handleSelectModel(m)}
                        >
                          {isSelected ? 'Selected' : 'Use'}
                        </Button>
                        <IconButton
                          label={`Delete ${m.label}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleDeleteModel(m.id)}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </IconButton>
                      </div>
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(localState?.download) || busyAction !== null}
                        onClick={() => void handleDownloadModel(m.id)}
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download
                      </Button>
                    )
                  }
                />
              );
            })}
          </SettingsGroup>
        </>
      )}

      {extraRows && <SettingsGroup title="Desktop">{extraRows}</SettingsGroup>}
    </div>
  );
};

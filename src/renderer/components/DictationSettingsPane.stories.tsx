import type { Meta, StoryObj } from '@storybook/react';
import React, { useMemo, useRef, useState } from 'react';
import type {
  DictationSettings,
  DictationStatus,
  LocalDictationModelInfo,
  LocalDictationState,
  SuperHarnessSettings,
} from '../../shared/types';
import {
  DictationSettingsPane,
  type DictationSettingsBridge,
} from './DictationSettingsPane';
import { ShortcutRecorder, SingleKeyRecorder } from './ShortcutRecorder';
import { SettingsRow, Switch } from '../ui';
import {
  DEFAULT_DICTATION_SHORTCUT,
  DEFAULT_PUSH_TO_TALK_KEY,
  pushToTalkKeyLabel,
} from '../utils/shortcut';

const GPU_MODELS: LocalDictationModelInfo[] = [
  {
    id: 'large-v3-turbo',
    label: 'Whisper Large v3 Turbo (FP16)',
    description: 'Full unquantized precision',
    sizeBytes: 1_620_000_000,
    downloaded: true,
    downloadedBytes: 1_620_000_000,
    recommended: true,
    tier: 'gpu',
  },
  {
    id: 'large-v3-turbo-q8_0',
    label: 'Whisper Large v3 Turbo (Q8)',
    description: 'Compact 8-bit Turbo',
    sizeBytes: 874_000_000,
    downloaded: true,
    downloadedBytes: 874_000_000,
    recommended: false,
    tier: 'gpu',
  },
  {
    id: 'large-v3-turbo-q5_0',
    label: 'Whisper Large v3 Turbo (Q5)',
    description: 'Lighter Turbo model',
    sizeBytes: 574_000_000,
    downloaded: false,
    recommended: false,
    tier: 'any',
  },
  {
    id: 'small-q8_0',
    label: 'Whisper Small (Q8)',
    description: 'Fast on CPU',
    sizeBytes: 264_000_000,
    downloaded: false,
    recommended: false,
    tier: 'cpu',
  },
  {
    id: 'base-q8_0',
    label: 'Whisper Base (Q8)',
    description: 'Ultra-lightweight',
    sizeBytes: 82_000_000,
    downloaded: false,
    recommended: false,
    tier: 'cpu',
  },
];

const LOCAL_RUNNING_STATE: LocalDictationState = {
  phase: 'running',
  baseUrl: 'http://127.0.0.1:48847',
  activeModelId: 'large-v3-turbo',
  activeBackend: 'cuda',
  runtimeInstalled: true,
  hardware: {
    platform: 'linux',
    arch: 'x64',
    cpuCores: 16,
    hasGpu: true,
    gpuName: 'NVIDIA GeForce RTX 5090',
    vramMb: 32607,
    recommendedBackend: 'cuda',
    availableBackends: ['cuda', 'vulkan', 'cpu'],
    recommendedModelId: 'large-v3-turbo',
    hasVulkan: true,
    hasFfmpeg: true,
  },
  models: GPU_MODELS,
};

const LOCAL_DOWNLOADING_STATE: LocalDictationState = {
  ...LOCAL_RUNNING_STATE,
  download: {
    modelId: 'large-v3-turbo-q5_0',
    downloadedBytes: 241_080_000,
    totalBytes: 574_000_000,
    percent: 42,
  },
};

const LOCAL_STOPPED_CPU_STATE: LocalDictationState = {
  phase: 'stopped',
  runtimeInstalled: true,
  hardware: {
    platform: 'linux',
    arch: 'x64',
    cpuCores: 8,
    hasGpu: false,
    recommendedBackend: 'cpu',
    availableBackends: ['cpu'],
    recommendedModelId: 'small-q8_0',
    hasVulkan: false,
    hasFfmpeg: true,
  },
  models: GPU_MODELS.map((m) => ({
    ...m,
    downloaded: m.id === 'small-q8_0',
    downloadedBytes: m.id === 'small-q8_0' ? m.sizeBytes : undefined,
    recommended: m.id === 'small-q8_0',
  })),
};

const BASE_SETTINGS: SuperHarnessSettings = {
  pollIntervalMs: 5000,
  maxSessionsPerHarness: 80,
  sidebarGroupBy: 'native',
  showArchived: false,
  showHidden: false,
  enabledHarnesses: { codex: true, claude: true, antigravity: true, muse: true, pi: true, opencode: true, grok: true, acp: true },
  master: { harness: 'claude', model: '', cwd: '~', autoApplyActions: true },
  defaultNewSessionCwd: '~',
  apps: {
    fileClickAction: 'internal',
    folderClickAction: 'file-manager',
    editorCommand: '',
    fileManagerCommand: '',
    terminalCommand: '',
  },
  dictation: {
    mode: 'local',
    baseUrl: '',
    local: {
      modelId: 'large-v3-turbo',
      backend: 'auto',
      autoStart: true,
    },
  },
};

function InteractiveDictationStory({
  initialState,
  initialSettings = BASE_SETTINGS,
  defaultDropdownOpen = false,
  initialConfirmModelId,
}: {
  initialState: LocalDictationState;
  initialSettings?: SuperHarnessSettings;
  defaultDropdownOpen?: boolean;
  initialConfirmModelId?: string;
}) {
  const [settings, setSettings] = useState<SuperHarnessSettings>(initialSettings);
  const stateRef = useRef<LocalDictationState>(initialState);
  const listenersRef = useRef(new Set<(s: LocalDictationState) => void>());
  const cancelRef = useRef<(() => void) | null>(null);

  const emit = (next: LocalDictationState) => {
    stateRef.current = next;
    listenersRef.current.forEach((cb) => cb(next));
  };

  const bridge = useMemo<DictationSettingsBridge>(
    () => ({
      getLocalDictationState: async () => stateRef.current,
      onLocalDictationState: (cb) => {
        listenersRef.current.add(cb);
        return () => listenersRef.current.delete(cb);
      },
      startLocalDictationServer: async (cfg) => {
        emit({
          ...stateRef.current,
          phase: 'running',
          activeModelId: cfg.modelId,
          activeBackend:
            cfg.backend === 'auto' ? stateRef.current.hardware.recommendedBackend : cfg.backend,
          baseUrl: 'http://127.0.0.1:48847',
          error: undefined,
        });
        return { ok: true };
      },
      stopLocalDictationServer: async () => {
        emit({
          ...stateRef.current,
          phase: 'stopped',
          activeModelId: undefined,
          activeBackend: undefined,
          baseUrl: undefined,
        });
        return { ok: true };
      },
      downloadLocalDictationModel: async (modelId) => {
        const model = stateRef.current.models.find((m) => m.id === modelId);
        if (!model) return { ok: false, error: 'Unknown model' };
        return new Promise((resolve) => {
          let pct = 0;
          let cancelled = false;
          const timer = setInterval(() => {
            if (cancelled) return;
            pct = Math.min(100, pct + 20);
            if (pct >= 100) {
              clearInterval(timer);
              cancelRef.current = null;
              emit({
                ...stateRef.current,
                download: undefined,
                models: stateRef.current.models.map((m) =>
                  m.id === modelId ? { ...m, downloaded: true, downloadedBytes: m.sizeBytes } : m
                ),
              });
              resolve({ ok: true });
            } else {
              emit({
                ...stateRef.current,
                download: {
                  modelId,
                  percent: pct,
                  downloadedBytes: Math.round((model.sizeBytes * pct) / 100),
                  totalBytes: model.sizeBytes,
                },
              });
            }
          }, 260);
          cancelRef.current = () => {
            cancelled = true;
            clearInterval(timer);
            cancelRef.current = null;
            emit({ ...stateRef.current, download: undefined });
            resolve({ ok: false, error: 'Download cancelled' });
          };
        });
      },
      cancelLocalDictationDownload: async () => {
        cancelRef.current?.();
        return { ok: true };
      },
      deleteLocalDictationModel: async (modelId) => {
        emit({
          ...stateRef.current,
          models: stateRef.current.models.map((m) =>
            m.id === modelId ? { ...m, downloaded: false, downloadedBytes: undefined } : m
          ),
        });
        return { ok: true };
      },
      getDictationStatus: async (cfg: DictationSettings): Promise<DictationStatus> => {
        if (!cfg.baseUrl?.trim()) return { ok: false, configured: false, healthy: false };
        return {
          ok: true,
          configured: true,
          healthy: true,
          model: cfg.model || 'whisper-large-v3-turbo',
        };
      },
    }),
    []
  );

  return (
    <div className="w-[620px] max-w-[92vw] p-6 rounded-2xl bg-surface-canvas border border-line-hairline">
      <DictationSettingsPane
        settings={settings}
        onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
        bridge={bridge}
        initialLocalState={initialState}
        defaultDropdownOpen={defaultDropdownOpen}
        initialConfirmModelId={initialConfirmModelId}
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
                    setSettings((prev) => ({
                      ...prev,
                      dictation: { ...(prev.dictation ?? { baseUrl: '' }), shortcut },
                    }))
                  }
                />
              }
            />
            <SettingsRow
              label="Push to talk"
              description="Hold the key to dictate, release it to transcribe"
              control={
                <Switch
                  checked={Boolean(settings.dictation?.pushToTalk ?? true)}
                  label="Push to talk"
                  onChange={(pushToTalk) =>
                    setSettings((prev) => ({
                      ...prev,
                      dictation: { ...(prev.dictation ?? { baseUrl: '' }), pushToTalk },
                    }))
                  }
                />
              }
            />
            {(settings.dictation?.pushToTalk ?? true) && (
              <SettingsRow
                label="Push-to-talk key"
                description={
                  (settings.dictation?.pushToTalkKey || DEFAULT_PUSH_TO_TALK_KEY) === 'CapsLock'
                    ? 'Caps Lock still turns capitals on and off with each press'
                    : 'Click, then press the key to use'
                }
                control={
                  <SingleKeyRecorder
                    value={settings.dictation?.pushToTalkKey || DEFAULT_PUSH_TO_TALK_KEY}
                    defaultValue={DEFAULT_PUSH_TO_TALK_KEY}
                    formatValue={pushToTalkKeyLabel}
                    ariaLabel="Record push-to-talk key"
                    onChange={(pushToTalkKey) =>
                      setSettings((prev) => ({
                        ...prev,
                        dictation: { ...(prev.dictation ?? { baseUrl: '' }), pushToTalkKey },
                      }))
                    }
                  />
                }
              />
            )}
          </>
        }
      />
    </div>
  );
}

const meta: Meta = {
  title: 'Domain/DictationSettingsPane',
  parameters: {
    layout: 'centered',
  },
};
export default meta;

export const LocalRunning: StoryObj = {
  render: () => <InteractiveDictationStory initialState={LOCAL_RUNNING_STATE} />,
};

export const DropdownOpen: StoryObj = {
  render: () => (
    <InteractiveDictationStory initialState={LOCAL_RUNNING_STATE} defaultDropdownOpen />
  ),
};

export const DownloadConfirmModal: StoryObj = {
  render: () => (
    <InteractiveDictationStory
      initialState={LOCAL_RUNNING_STATE}
      initialConfirmModelId="large-v3-turbo-q5_0"
    />
  ),
};

export const DownloadingModel: StoryObj = {
  render: () => <InteractiveDictationStory initialState={LOCAL_DOWNLOADING_STATE} />,
};

export const LocalStoppedCpu: StoryObj = {
  render: () => (
    <InteractiveDictationStory
      initialState={LOCAL_STOPPED_CPU_STATE}
      initialSettings={{
        ...BASE_SETTINGS,
        dictation: {
          mode: 'local',
          baseUrl: '',
          local: { modelId: 'small-q8_0', backend: 'auto', autoStart: true },
        },
      }}
    />
  ),
};

export const ExternalServer: StoryObj = {
  render: () => (
    <InteractiveDictationStory
      initialState={LOCAL_RUNNING_STATE}
      initialSettings={{
        ...BASE_SETTINGS,
        dictation: {
          mode: 'external',
          baseUrl: 'http://192.168.0.10:8122',
          apiKey: 'secret-token',
          model: 'large-v3-turbo',
          language: '',
        },
      }}
    />
  ),
};

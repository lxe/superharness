import type { Preview } from '@storybook/react';
import '../src/renderer/styles.css';

// Provide a harmless mock window.superHarness for composite stories
if (typeof window !== 'undefined' && !window.superHarness) {
  (window as unknown as Record<string, unknown>).superHarness = {
    openExternalUrl: async (url: string) => {
      console.info('[Storybook mock] openExternalUrl:', url);
      return { ok: true };
    },
    getHarnessUpdateJobs: async () => [],
    onHarnessUpdate: () => () => {},
    checkHarnessUpdates: async () => ({ ok: true }),
    getSystemApps: async () => ({}),
    getSummaryStats: async () => null,
    getMobileAccessInfo: async () => null,
    onPairingEvent: () => () => {},
    getLocalDictationState: async () => ({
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
      models: [
        {
          id: 'large-v3-turbo',
          label: 'Whisper Large v3 Turbo (FP16)',
          description: 'Full precision',
          sizeBytes: 1_620_000_000,
          downloaded: true,
          downloadedBytes: 1_620_000_000,
          recommended: true,
          tier: 'gpu',
        },
        {
          id: 'large-v3-turbo-q8_0',
          label: 'Whisper Large v3 Turbo (Q8)',
          description: '8-bit Turbo',
          sizeBytes: 874_000_000,
          downloaded: true,
          downloadedBytes: 874_000_000,
          recommended: false,
          tier: 'gpu',
        },
        {
          id: 'large-v3-turbo-q5_0',
          label: 'Whisper Large v3 Turbo (Q5)',
          description: 'Lighter Turbo',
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
      ],
    }),
    onLocalDictationState: () => () => {},
    startLocalDictationServer: async () => ({ ok: true }),
    stopLocalDictationServer: async () => ({ ok: true }),
    downloadLocalDictationModel: async () => ({ ok: true }),
    cancelLocalDictationDownload: async () => ({ ok: true }),
    deleteLocalDictationModel: async () => ({ ok: true }),
    getDictationStatus: async () => ({ ok: true, configured: true, healthy: true, model: 'large-v3-turbo' }),
  };
}

const preview: Preview = {
  parameters: {
    layout: 'centered',
    backgrounds: {
      default: 'Canvas (#16171b)',
      values: [
        { name: 'Canvas (#16171b)', value: '#16171b' },
        { name: 'Rail (#111215)', value: '#111215' },
        { name: 'Code (#101114)', value: '#101114' },
      ],
    },
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
};

export default preview;

import { describe, expect, it } from 'vitest';
import { getDictationReadiness } from '../src/shared/dictationReadiness';
import { checkDictationServer } from '../src/main/services/dictation';
import type { LocalDictationState } from '../src/shared/types';

function makeLocalState(overrides: Partial<LocalDictationState> = {}): LocalDictationState {
  return {
    hardware: {
      platform: 'darwin',
      arch: 'arm64',
      cpuCores: 10,
      hasGpu: true,
      gpuName: 'Apple M1 Max',
      hasVulkan: false,
      recommendedBackend: 'metal',
      availableBackends: ['metal', 'cpu'],
      recommendedModelId: 'large-v3-turbo',
      hasFfmpeg: true,
    },
    models: [
      {
        id: 'large-v3-turbo',
        label: 'Whisper Large v3 Turbo (FP16)',
        description: 'GPU model',
        sizeBytes: 1_620_000_000,
        tier: 'gpu',
        recommended: true,
        downloaded: false,
      },
      {
        id: 'small-q8_0',
        label: 'Whisper Small (Q8)',
        description: 'CPU model',
        sizeBytes: 264_000_000,
        tier: 'cpu',
        recommended: false,
        downloaded: false,
      },
    ],
    phase: 'stopped',
    runtimeInstalled: false,
    ...overrides,
  };
}

describe('getDictationReadiness', () => {
  it('fails closed when dictation has never been enabled or configured', () => {
    const fresh = getDictationReadiness(undefined, null);
    expect(fresh.ready).toBe(false);
    expect(fresh.code).toBe('not_configured');
    expect(fresh.openSettings).toBe(true);
    expect(fresh.reason).toMatch(/not|isn’t enabled/i);

    const freshWithStoppedLocal = getDictationReadiness(undefined, makeLocalState());
    expect(freshWithStoppedLocal.ready).toBe(false);
    expect(freshWithStoppedLocal.code).toBe('not_configured');
  });

  it('requires a non-empty server URL in external mode', () => {
    expect(getDictationReadiness({ mode: 'external', baseUrl: '' }, null)).toMatchObject({
      ready: false,
      code: 'not_configured',
      openSettings: true,
    });
    expect(getDictationReadiness({ mode: 'external', baseUrl: '   ' }, null)).toMatchObject({
      ready: false,
      code: 'not_configured',
    });
    expect(
      getDictationReadiness({ mode: 'external', baseUrl: 'http://127.0.0.1:8122' }, null)
    ).toEqual({
      ready: true,
      code: 'ready',
    });
    // Legacy settings with baseUrl and omitted mode still resolve as external ready
    expect(getDictationReadiness({ baseUrl: 'http://10.0.0.2:8122' }, null)).toEqual({
      ready: true,
      code: 'ready',
    });
  });

  it('blocks shortcuts and recording in local mode unless model is downloaded, warmed, and running', () => {
    const localCfg = { mode: 'local' as const, baseUrl: '', local: { modelId: 'large-v3-turbo' } };

    // 1. State not yet fetched -> fail closed
    expect(getDictationReadiness(localCfg, null)).toMatchObject({
      ready: false,
      code: 'stopped',
    });

    // 2. Stopped & model not downloaded
    expect(getDictationReadiness(localCfg, makeLocalState({ phase: 'stopped' }))).toMatchObject({
      ready: false,
      code: 'model_not_downloaded',
      openSettings: true,
    });

    // 3. Model actively downloading
    const downloading = getDictationReadiness(
      localCfg,
      makeLocalState({
        phase: 'stopped',
        download: {
          modelId: 'large-v3-turbo',
          downloadedBytes: 500_000_000,
          totalBytes: 1_000_000_000,
          percent: 50,
        },
      })
    );
    expect(downloading).toMatchObject({ ready: false, code: 'downloading' });
    expect(downloading.reason).toContain('50%');

    // 4. Native whisperd runtime installing
    expect(
      getDictationReadiness(localCfg, makeLocalState({ phase: 'installing' }))
    ).toMatchObject({
      ready: false,
      code: 'installing',
    });

    // 5. Server starting / warming up model
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({ phase: 'starting', statusMessage: 'Loading Whisper on Metal…' })
      )
    ).toMatchObject({
      ready: false,
      code: 'warming',
      reason: 'Loading Whisper on Metal…',
    });

    // 6. Server errored
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({ phase: 'error', error: 'Metal shader init failed' })
      )
    ).toMatchObject({
      ready: false,
      code: 'error',
      reason: 'Metal shader init failed',
    });

    // 7. Model downloaded, but server is stopped
    const downloadedModels = makeLocalState().models.map((m) =>
      m.id === 'large-v3-turbo' ? { ...m, downloaded: true } : m
    );
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({ phase: 'stopped', models: downloadedModels })
      )
    ).toMatchObject({
      ready: false,
      code: 'stopped',
    });

    // 8. Server claims running without port -> not ready
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({
          phase: 'running',
          activeModelId: 'large-v3-turbo',
          models: downloadedModels,
          port: undefined,
        })
      )
    ).toMatchObject({
      ready: false,
    });

    // 9. Server running with port, but active model file is missing
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({
          phase: 'running',
          activeModelId: 'large-v3-turbo',
          port: 49123,
        })
      )
    ).toMatchObject({
      ready: false,
      code: 'model_not_downloaded',
    });

    // 10. Server running + port + downloaded model -> READY
    expect(
      getDictationReadiness(
        localCfg,
        makeLocalState({
          phase: 'running',
          activeModelId: 'large-v3-turbo',
          port: 49123,
          models: downloadedModels,
        })
      )
    ).toEqual({
      ready: true,
      code: 'ready',
    });
  });

  it('surfaces rich warming/downloading/not-downloaded messages via checkDictationServer', async () => {
    const localCfg = { mode: 'local' as const, baseUrl: '', local: { modelId: 'large-v3-turbo' } };
    const warmingStatus = await checkDictationServer(
      localCfg,
      1000,
      makeLocalState({ phase: 'starting', statusMessage: 'Warming up model…' })
    );
    expect(warmingStatus).toMatchObject({
      ok: true,
      configured: true,
      healthy: false,
      error: 'Warming up model…',
    });

    const missingModelStatus = await checkDictationServer(localCfg, 1000, makeLocalState());
    expect(missingModelStatus).toMatchObject({
      ok: true,
      configured: true,
      healthy: false,
    });
    expect(missingModelStatus.error).toMatch(/Download a model/i);
  });
});

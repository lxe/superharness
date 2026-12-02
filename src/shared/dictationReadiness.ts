import type { DictationSettings, LocalDictationState } from './types';

export type DictationReadinessCode =
  | 'ready'
  | 'not_configured'
  | 'model_not_downloaded'
  | 'downloading'
  | 'installing'
  | 'warming'
  | 'stopped'
  | 'error';

export interface DictationReadiness {
  /** True ONLY when dictation is enabled, configured, downloaded, warmed, and ready to transcribe immediately. */
  ready: boolean;
  code: DictationReadinessCode;
  /** Human-readable explanation shown immediately when the user activates dictation while not ready. */
  reason?: string;
  /** True when the UI notice should offer a direct button to open Settings → Dictation. */
  openSettings?: boolean;
}

/**
 * Single source of truth for whether dictation is ready to accept recordings and keyboard shortcuts.
 *
 * Fails closed: shortcuts and push-to-talk MUST NOT run when dictation is disabled/not set up,
 * local server is stopped/errored, the selected model is not downloaded, or the server/model is
 * still downloading, installing, or warming up.
 */
export function getDictationReadiness(
  settings: DictationSettings | undefined,
  localState: LocalDictationState | null | undefined
): DictationReadiness {
  const trimmedUrl = settings?.baseUrl?.trim() ?? '';
  const explicitMode = settings?.mode;

  // Fresh install / dictation never configured in Settings: only ready if local server is
  // actively running (e.g. started manually), otherwise explicitly not enabled.
  if (!settings) {
    if (localState?.phase === 'running' && localState.port) {
      return evaluateLocalReadiness(undefined, localState);
    }
    return {
      ready: false,
      code: 'not_configured',
      reason: 'Dictation isn’t enabled yet. Enable built-in dictation or configure a server in Settings.',
      openSettings: true,
    };
  }

  const effectiveMode = explicitMode ?? (trimmedUrl ? 'external' : 'local');

  if (effectiveMode === 'external') {
    if (!trimmedUrl) {
      return {
        ready: false,
        code: 'not_configured',
        reason: 'Dictation isn’t enabled yet. Add a transcription server URL in Settings.',
        openSettings: true,
      };
    }
    return { ready: true, code: 'ready' };
  }

  return evaluateLocalReadiness(settings, localState);
}

function evaluateLocalReadiness(
  settings: DictationSettings | undefined,
  localState: LocalDictationState | null | undefined
): DictationReadiness {
  if (!localState) {
    return {
      ready: false,
      code: 'stopped',
      reason: 'Dictation server isn’t ready yet. Check Settings → Dictation.',
      openSettings: true,
    };
  }

  if (localState.download) {
    const pct = Math.max(0, Math.min(100, Math.round(localState.download.percent)));
    return {
      ready: false,
      code: 'downloading',
      reason: `Downloading dictation model (${pct}%)… Wait until it finishes.`,
      openSettings: true,
    };
  }

  if (localState.phase === 'installing') {
    return {
      ready: false,
      code: 'installing',
      reason: localState.statusMessage || 'Installing dictation runtime… Wait until it finishes.',
      openSettings: true,
    };
  }

  if (localState.phase === 'starting') {
    return {
      ready: false,
      code: 'warming',
      reason: localState.statusMessage || 'Dictation model is warming up… Try again once it’s ready.',
      openSettings: true,
    };
  }

  if (localState.phase === 'error') {
    return {
      ready: false,
      code: 'error',
      reason: localState.error || 'Dictation server failed to start. Check Settings → Dictation.',
      openSettings: true,
    };
  }

  const targetModelId =
    localState.activeModelId ||
    settings?.local?.modelId ||
    localState.hardware?.recommendedModelId;
  const models = localState.models ?? [];
  const targetModel = targetModelId ? models.find((m) => m.id === targetModelId) : undefined;
  const anyDownloaded = models.some((m) => m.downloaded);

  if (localState.phase === 'running' && localState.port) {
    if (models.length > 0 && targetModel && !targetModel.downloaded) {
      return {
        ready: false,
        code: 'model_not_downloaded',
        reason: 'Dictation model isn’t downloaded. Download a model in Settings → Dictation.',
        openSettings: true,
      };
    }
    return { ready: true, code: 'ready' };
  }

  // Server is stopped
  if (models.length > 0 && (!anyDownloaded || (targetModel && !targetModel.downloaded))) {
    return {
      ready: false,
      code: 'model_not_downloaded',
      reason: 'Dictation isn’t set up yet. Download a model and start the server in Settings → Dictation.',
      openSettings: true,
    };
  }

  return {
    ready: false,
    code: 'stopped',
    reason: 'Dictation server is stopped. Start it in Settings → Dictation.',
    openSettings: true,
  };
}

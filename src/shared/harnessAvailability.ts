import type { HarnessDetection, HarnessGroup } from './types';

/** Harnesses the Master Orchestrator can run on (see MasterEngine.runSegmentTurn). */
export const MASTER_ENGINE_HARNESSES: HarnessGroup[] = ['claude', 'codex', 'antigravity', 'muse'];

/** True unless explicitly disabled in Settings (`enabledHarnesses[id] === false`). */
export function isHarnessEnabled(
  id: HarnessGroup,
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): boolean {
  return enabledHarnesses?.[id] !== false;
}

/** An unavailable harness is off in the UI, without changing its discovery preference.
 * Explicitly disabled harnesses are not scanned, so their off switch stays clickable. */
export function getHarnessEnableSwitchState(
  detection: HarnessDetection,
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): { enabled: boolean; checked: boolean; disabled: boolean } {
  const enabled = isHarnessEnabled(detection.id, enabledHarnesses);
  return {
    enabled,
    checked: enabled && detection.installed,
    disabled: enabled && !detection.installed,
  };
}

/** Prefer the attachable Claude terminal when available; otherwise use the CLI directly. */
export function preferredClaudeStartHarness(detection?: HarnessDetection): 'claude-tmux' | 'claude-cli' {
  return detection?.capabilities.canTmuxMirror === false ? 'claude-cli' : 'claude-tmux';
}

/**
 * True when a harness is enabled, installed, capable of starting new threads,
 * and not flagged as logged out.
 */
export function isHarnessAvailableToStart(
  detection: HarnessDetection | undefined,
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): boolean {
  if (!detection) return false;
  if (!isHarnessEnabled(detection.id, enabledHarnesses)) return false;
  if (!detection.installed || !detection.capabilities?.canStartNew) return false;
  if (detection.auth?.loggedIn === false) return false;
  return true;
}

/**
 * True when a harness is enabled and installed locally, can start new threads,
 * and explicitly needs the user to sign in via terminal.
 */
export function isHarnessNeedsLogin(
  detection: HarnessDetection | undefined,
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): boolean {
  if (!detection) return false;
  if (!isHarnessEnabled(detection.id, enabledHarnesses)) return false;
  if (!detection.installed || !detection.capabilities?.canStartNew) return false;
  return detection.auth?.loggedIn === false;
}

/** Ordered list of harness groups that can start new threads right now. */
export function getStartableHarnessGroups(
  harnesses: HarnessDetection[],
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): HarnessGroup[] {
  return harnesses
    .filter((h) => isHarnessAvailableToStart(h, enabledHarnesses))
    .map((h) => h.id);
}

/** Installed & enabled harnesses that are currently logged out and need terminal sign-in. */
export function getNeedsLoginHarnesses(
  harnesses: HarnessDetection[],
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): HarnessDetection[] {
  return harnesses.filter((h) => isHarnessNeedsLogin(h, enabledHarnesses));
}

/** Ordered list of Master Orchestrator engines that are available, enabled, and logged in. */
export function getAvailableMasterHarnesses(
  harnesses: HarnessDetection[],
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): HarnessGroup[] {
  if (harnesses.length === 0) {
    return MASTER_ENGINE_HARNESSES.filter((id) => isHarnessEnabled(id, enabledHarnesses));
  }
  const byId = new Map<HarnessGroup, HarnessDetection>(harnesses.map((h) => [h.id, h]));
  return MASTER_ENGINE_HARNESSES.filter((id) =>
    isHarnessAvailableToStart(byId.get(id), enabledHarnesses)
  );
}

/**
 * Resolves the effective Master Orchestrator harness: keeps `configured` when it is
 * supported, enabled, installed, and logged in; otherwise falls back to the first
 * available orchestrator harness (or `null` when none are usable).
 */
export function resolveMasterHarness(
  configured: HarnessGroup,
  harnesses: HarnessDetection[],
  enabledHarnesses?: Partial<Record<HarnessGroup, boolean>>
): HarnessGroup | null {
  const available = getAvailableMasterHarnesses(harnesses, enabledHarnesses);
  if (available.includes(configured)) return configured;
  return available[0] ?? null;
}

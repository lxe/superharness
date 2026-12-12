import { spawn, type ChildProcess } from 'node:child_process';
import type {
  HarnessGroup,
  QueuedMessageItem,
  SessionConfigChange,
  SessionConfigFieldResult,
  SessionConfigResult,
  ImageAttachment,
  SendMessageResult,
  StartSessionRequest,
  StreamEvent,
  ForkSessionResult,
  UnifiedSession,
} from '../../shared/types';
import type { HarnessRegistry } from '../adapters/registry';
import { canForkSession } from '../../shared/forking';
import { isHarnessEnabled } from '../../shared/harnessAvailability';
import type { DaemonControlAction, DispatchContext } from '../adapters/types';
import { moveFileAttachmentsIntoPrompt } from '../adapters/types';
import type { ConfigStore } from '../store/configStore';
import { resetHarnessAuthCache } from './harnessAuth';
import { openHarnessLoginTerminal } from './systemLauncher';

/**
 * Which driver starts a new session. Exhaustive on purpose: a harness missing here is a type
 * error, not a silent fall-through that starts a Claude session instead.
 */
export function harnessGroupForStartRequest(harness: StartSessionRequest['harness']): HarnessGroup {
  switch (harness) {
    case 'codex':
    case 'antigravity':
    case 'muse':
    case 'pi':
    case 'opencode':
    case 'grok':
    case 'acp':
      return harness;
    case 'claude-tmux':
    case 'claude-cli':
      return 'claude';
    default: {
      const unknown: never = harness;
      return unknown;
    }
  }
}

function isQueuedDispatchVia(via?: string): boolean {
  return typeof via === 'string' && /\b(queued|queue|held|follow_up)\b/i.test(via);
}

/**
 * Harness-agnostic execution & process lifecycle coordinator.
 * Owns child-process streaming, abort/shutdown cleanup, and local archive
 * fallbacks while delegating all harness-specific protocols to HarnessDrivers.
 */
export class HarnessDispatcher {
  private activeRuns = new Map<string, ChildProcess>();
  /** Messages waiting for their session's running turn to end (a steer never stops a turn). */
  private held: Array<{
    id: string;
    sessionId: string;
    prompt: string;
    attachments?: ImageAttachment[];
    heldAt: number;
    idleChecks: number;
  }> = [];
  private heldSeq = 0;
  private holdTimer: ReturnType<typeof setInterval> | null = null;
  private flushingHeld = false;
  private isWorkingLookup?: (sessionId: string) => boolean;
  private onHeldChanged?: (sessionId: string) => void;
  private onHeldDispatched?: (sessionId: string) => void;
  /** How often held messages are checked, and how long one may wait. */
  static holdPollMs = 2000;
  static holdMaxMs = 45 * 60_000;

  constructor(
    private readonly registry: HarnessRegistry,
    private readonly store: ConfigStore,
    private readonly emitStream: (ev: StreamEvent) => void,
    private readonly triggerRefresh: () => void
  ) {}

  /** Optional live-working lookup (streaming / LiveSync) so busy checks don't lag behind discovery. */
  setIsWorkingLookup(fn: (sessionId: string) => boolean): void {
    this.isWorkingLookup = fn;
  }

  /** Called whenever a session's held queue grows or shrinks so transcripts & clients update immediately. */
  setOnHeldChanged(fn: (sessionId: string) => void): void {
    this.onHeldChanged = fn;
  }

  /** Called when a held message is dispatched to its driver so host live-working tracking activates immediately. */
  setOnHeldDispatched(fn: (sessionId: string) => void): void {
    this.onHeldDispatched = fn;
  }

  /** Held messages currently waiting for a session's active turn to end. */
  getHeldMessages(sessionId: string): QueuedMessageItem[] {
    return this.held
      .filter((item) => item.sessionId === sessionId)
      .map((item) => ({
        id: item.id,
        text: item.prompt,
        attachments: item.attachments,
        createdAt: item.heldAt,
        source: 'super-harness' as const,
      }));
  }

  private isSessionBusy(session: UnifiedSession): boolean {
    return (
      session.status === 'running' ||
      Boolean(this.isWorkingLookup?.(session.id)) ||
      this.held.some((h) => h.sessionId === session.id)
    );
  }

  private createContext(): DispatchContext {
    return {
      spawnStreaming: (opts) => this.spawnStreaming(opts),
      emitStream: this.emitStream,
      triggerRefresh: (delayMs) => {
        if (delayMs && delayMs > 0) {
          setTimeout(() => this.triggerRefresh(), delayMs);
        } else {
          this.triggerRefresh();
        }
      },
    };
  }

  shutdown(): void {
    if (this.holdTimer) {
      clearInterval(this.holdTimer);
      this.holdTimer = null;
    }
    for (const proc of this.activeRuns.values()) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.activeRuns.clear();
    for (const driver of this.registry.getDrivers()) {
      driver.shutdown?.();
    }
  }

  async abort(sessionId: string): Promise<import('../../shared/types').AbortRunResult> {
    const session = this.registry.getSession(sessionId);
    for (const driver of this.registry.getDrivers()) {
      if (!driver.abort) continue;
      const raw = await driver.abort(sessionId, this.emitStream, session);
      if (typeof raw === 'boolean') {
        if (raw) {
          setTimeout(() => this.triggerRefresh(), 350);
          setTimeout(() => this.triggerRefresh(), 1200);
          return { ok: true };
        }
        continue;
      }
      if (raw && typeof raw === 'object') {
        if (raw.ok) {
          setTimeout(() => this.triggerRefresh(), 350);
          setTimeout(() => this.triggerRefresh(), 1200);
        }
        return raw;
      }
    }

    const proc = this.activeRuns.get(sessionId);
    if (!proc) return { ok: false };
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    this.activeRuns.delete(sessionId);
    this.emitStream({
      sessionId,
      runId: 'abort',
      kind: 'done',
    });
    return { ok: true };
  }

  async sendToSession(
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[],
    opts?: { force?: boolean }
  ): Promise<SendMessageResult> {
    let session = this.registry.getSession(sessionId);
    if (!session) {
      await this.registry.discover({ force: true });
      session = this.registry.getSession(sessionId);
    }
    if (!session) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }
    if (session.harnessGroup === 'master') {
      return { ok: false, error: 'Master session is handled by MasterEngine' };
    }

    const driver = this.registry.getDriver(session.harnessGroup);
    if (!driver) {
      return { ok: false, error: `No driver registered for ${session.harnessGroup}` };
    }

    // Remote-host adapters copy every attachment to their host themselves; local ones get
    // non-image files as path references in the prompt.
    if (!session.tags?.includes('remote-host')) {
      ({ prompt, attachments } = moveFileAttachmentsIntoPrompt(prompt, attachments));
    }
    const res = await driver.sendMessage(session, prompt, attachments, this.createContext(), opts);
    if (!res.ok && res.holdUntilIdle) {
      const item = this.hold(sessionId, prompt, attachments);
      console.log(`[dispatcher] held session=${sessionId} id=${item.id} until its turn ends (${res.error || 'mid-turn'})`);
      return { ok: true, runId: item.id, queued: true, dispatchedVia: 'held until the current turn ends' };
    }
    if (!res.ok) {
      console.error(
        `[dispatcher] sendMessage failed session=${sessionId} harness=${session.harnessGroup} force=${Boolean(opts?.force)}: ${res.error || 'unknown error'}`
      );
    } else {
      console.log(
        `[dispatcher] sent session=${sessionId} via=${res.dispatchedVia || session.harnessGroup} force=${Boolean(opts?.force)}`
      );
    }
    return res;
  }

  /** Holds a message until its session is idle, then sends it as a normal message. */
  private hold(sessionId: string, prompt: string, attachments?: ImageAttachment[]) {
    const item = {
      id: `sh-held-${Date.now()}-${++this.heldSeq}`,
      sessionId,
      prompt,
      attachments,
      heldAt: Date.now(),
      idleChecks: 0,
    };
    this.held.push(item);
    this.ensureHoldTimer();
    this.onHeldChanged?.(sessionId);
    return item;
  }

  private ensureHoldTimer(): void {
    if (!this.holdTimer) {
      this.holdTimer = setInterval(() => {
        this.flushHeld().catch((err) => console.error('[dispatcher] flushHeld failed:', err));
      }, HarnessDispatcher.holdPollMs);
      this.holdTimer.unref?.();
    }
  }

  /** Sends held messages whose session has been idle for two checks in a row, oldest first. */
  async flushHeld(): Promise<void> {
    // The 2 s timer can fire while a slow send (tmux typing) is still awaiting; one pass at a time.
    if (this.flushingHeld) return;
    this.flushingHeld = true;
    try {
      await this.flushHeldOnce();
    } finally {
      this.flushingHeld = false;
    }
  }

  private async flushHeldOnce(): Promise<void> {
    const pending = this.held;
    this.held = [];
    const sentThisRound = new Set<string>();
    const changedSessions = new Set<string>();
    for (const item of pending) {
      if (Date.now() - item.heldAt > HarnessDispatcher.holdMaxMs) {
        console.error(`[dispatcher] dropped a held message for ${item.sessionId}: its turn never ended`);
        changedSessions.add(item.sessionId);
        continue;
      }
      const session = this.registry.getSession(item.sessionId);
      const busy =
        !session ||
        session.status === 'running' ||
        Boolean(this.isWorkingLookup?.(item.sessionId)) ||
        sentThisRound.has(item.sessionId);
      item.idleChecks = busy ? 0 : item.idleChecks + 1;
      if (item.idleChecks < 2) {
        this.held.push(item);
        continue;
      }
      const driver = this.registry.getDriver(session!.harnessGroup as HarnessGroup);
      if (!driver) {
        changedSessions.add(item.sessionId);
        continue;
      }
      let res: SendMessageResult;
      try {
        res = await driver.sendMessage(session!, item.prompt, item.attachments, this.createContext(), {
          force: false,
        });
      } catch (err) {
        // One driver throwing must not drop the rest of this round; retry this item next tick.
        console.error(`[dispatcher] held message send threw session=${item.sessionId}:`, err);
        item.idleChecks = 0;
        this.held.push(item);
        continue;
      }
      if (!res.ok && res.holdUntilIdle) {
        item.idleChecks = 0;
        this.held.push(item);
        continue;
      }
      sentThisRound.add(item.sessionId);
      changedSessions.add(item.sessionId);
      if (res.ok) {
        this.onHeldDispatched?.(item.sessionId);
        this.triggerRefresh();
      }
      console.log(`[dispatcher] sent held message session=${item.sessionId} ok=${res.ok}${res.error ? ` error=${res.error}` : ''}`);
    }
    if (this.held.length === 0 && this.holdTimer) {
      clearInterval(this.holdTimer);
      this.holdTimer = null;
    }
    for (const sid of changedSessions) {
      this.onHeldChanged?.(sid);
    }
  }

  async queueToSession(
    sessionId: string,
    prompt: string,
    attachments?: ImageAttachment[]
  ): Promise<SendMessageResult> {
    let session = this.registry.getSession(sessionId);
    if (!session) {
      await this.registry.discover({ force: true });
      session = this.registry.getSession(sessionId);
    }
    if (!session) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }
    if (session.harnessGroup === 'master') {
      return { ok: false, error: 'Master session does not support native queueing' };
    }

    const driver = this.registry.getDriver(session.harnessGroup);
    // Only drivers with a true end-of-turn native queue (Codex, Pi, Grok, OpenCode) accept
    // mid-turn queue calls directly. Antigravity, Claude, and Muse steer on non-forced sends,
    // so explicit Queue-for-Later holds them in Superharness until the running turn finishes.
    const hasTrueNativeQueue = Boolean(driver?.queueMessage) && session.harnessGroup !== 'claude';
    if (!hasTrueNativeQueue) {
      if (this.isSessionBusy(session)) {
        if (!session.tags?.includes('remote-host')) {
          ({ prompt, attachments } = moveFileAttachmentsIntoPrompt(prompt, attachments));
        }
        const item = this.hold(sessionId, prompt, attachments);
        console.log(`[dispatcher] queued session=${sessionId} id=${item.id} until current turn ends`);
        return {
          ok: true,
          runId: item.id,
          queued: true,
          dispatchedVia: 'queued until current turn ends',
        };
      }
      return this.sendToSession(sessionId, prompt, attachments, { force: false });
    }

    if (!session.tags?.includes('remote-host')) {
      ({ prompt, attachments } = moveFileAttachmentsIntoPrompt(prompt, attachments));
    }
    const res = await driver!.queueMessage!(session, prompt, attachments, this.createContext());
    if (!res || (!res.ok && res.holdUntilIdle)) {
      if (this.isSessionBusy(session) || res?.holdUntilIdle) {
        const item = this.hold(sessionId, prompt, attachments);
        console.log(`[dispatcher] queued session=${sessionId} id=${item.id} until current turn ends`);
        return {
          ok: true,
          runId: item.id,
          queued: true,
          dispatchedVia: 'queued until current turn ends',
        };
      }
      return this.sendToSession(sessionId, prompt, attachments, { force: false });
    }
    if (res.ok && !res.queued && isQueuedDispatchVia(res.dispatchedVia)) {
      return { ...res, queued: true };
    }
    return res;
  }

  async manageQueuedMessage(sessionId: string, id: string, action: 'send' | 'remove'): Promise<SendMessageResult> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.harnessGroup === 'master') return { ok: false, error: 'Session is unavailable.' };

    // Dispatcher-managed messages are not held in the renderer's persistent queue.
    if (id.startsWith('sh-held-')) {
      const index = this.held.findIndex((item) => item.sessionId === sessionId && item.id === id);
      if (index === -1) return { ok: false, error: 'This message is no longer queued.' };
      const [item] = this.held.splice(index, 1);
      this.onHeldChanged?.(sessionId);
      if (action === 'remove') return { ok: true };
      const driver = this.registry.getDriver(session.harnessGroup);
      if (!driver) {
        this.held.splice(Math.min(index, this.held.length), 0, item);
        this.ensureHoldTimer();
        this.onHeldChanged?.(sessionId);
        return { ok: false, error: `No driver registered for ${session.harnessGroup}` };
      }
      try {
        const result = await driver.sendMessage(
          session,
          item.prompt,
          item.attachments,
          this.createContext(),
          { force: true }
        );
        if (result.ok && !result.queued) {
          this.onHeldDispatched?.(sessionId);
          this.triggerRefresh();
          return result;
        }
        // Harness still cannot accept a mid-turn send (e.g. holdUntilIdle): restore at its
        // original queue position instead of silently appending to the bottom of the queue.
        this.held.splice(Math.min(index, this.held.length), 0, item);
        this.ensureHoldTimer();
        this.onHeldChanged?.(sessionId);
        return {
          ok: false,
          error: result.error || 'Wait for the current turn to finish before sending.',
        };
      } catch (err) {
        this.held.splice(Math.min(index, this.held.length), 0, item);
        this.ensureHoldTimer();
        this.onHeldChanged?.(sessionId);
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const driver = this.registry.getDriver(session.harnessGroup);
    if (!driver?.manageQueuedMessage) return { ok: false, error: 'This harness does not support native queue actions.' };
    return driver.manageQueuedMessage(session, id, action, this.createContext());
  }

  async startNewSession(req: StartSessionRequest): Promise<{
    ok: boolean;
    sessionId?: string;
    error?: string;
  }> {
    const group = harnessGroupForStartRequest(req.harness);
    const driver = this.registry.getDriver(group);
    if (!driver) {
      return { ok: false, error: `Unknown harness: ${req.harness}` };
    }
    const settings = this.store.getState().settings;
    if (!isHarnessEnabled(group, settings.enabledHarnesses)) {
      return { ok: false, error: `${driver.displayName} is disabled in Settings.` };
    }
    const detection = this.registry.getCached().harnesses.find((h) => h.id === group);
    if (detection && (!detection.installed || !detection.capabilities.canStartNew)) {
      return { ok: false, error: `${driver.displayName} is not installed or unavailable on this machine.` };
    }
    if (detection?.auth?.loggedIn === false) {
      return {
        ok: false,
        error:
          detection.auth.message ||
          `${driver.displayName} is not signed in. Open your terminal and run \`${detection.auth.loginCommand || group}\` to sign in.`,
      };
    }
    const moved = moveFileAttachmentsIntoPrompt(req.prompt ?? '', req.attachments);
    return driver.startSession(
      { ...req, prompt: moved.prompt, attachments: moved.attachments },
      this.createContext()
    );
  }

  /**
   * Change a session's model / reasoning effort / permission mode through its driver.
   * Fields the driver accepts (applied now or on the next message) are persisted as
   * Superharness overrides so every later dispatch, on any client, uses them.
   */
  async updateSessionConfig(sessionId: string, change: SessionConfigChange): Promise<SessionConfigResult> {
    const session = this.registry.getSession(sessionId);
    if (!session) return { ok: false, sessionId, results: [], error: `Unknown session: ${sessionId}` };
    const driver = this.registry.getDriver(session.harnessGroup as HarnessGroup);
    const requested = (['model', 'reasoningEffort', 'permissionMode'] as const).filter(
      (f) => change[f] !== undefined
    );
    if (requested.length === 0) {
      return { ok: false, sessionId, harness: session.harness, results: [], error: 'Nothing to change: pass model, reasoningEffort and/or permissionMode.' };
    }
    const results: SessionConfigFieldResult[] = driver?.applySessionConfig
      ? await driver.applySessionConfig(session, change, this.createContext())
      : requested.map((field) => ({
          field,
          requested: String(change[field]),
          status: 'unsupported' as const,
          detail: `${session.harness} sessions don't support changing this from Superharness.`,
        }));
    const keep = results.filter((r) => r.status === 'applied' || r.status === 'next_message');
    if (keep.length > 0) {
      const action: Record<string, unknown> = { type: 'set_model', sessionId };
      for (const r of keep) action[r.field] = r.value ?? '';
      this.store.applyOrganize([action as never]);
    }
    return { ok: results.every((r) => r.status === 'applied' || r.status === 'next_message'), sessionId, harness: session.harness, results };
  }

  async controlHarness(
    harness: HarnessGroup,
    action: DaemonControlAction
  ): Promise<{ ok: boolean; output?: string; error?: string }> {
    const driver = this.registry.getDriver(harness);
    if (!driver) {
      return { ok: false, error: `Unknown harness: ${harness}` };
    }
    if (action === 'open_login_terminal') {
      resetHarnessAuthCache();
      const settings = this.store.getState().settings;
      return openHarnessLoginTerminal(harness, settings.apps, settings.defaultNewSessionCwd);
    }
    try {
      return await driver.controlDaemon(action, this.createContext());
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Archives a session using the owning HarnessDriver's native archive method
   * when available, falling back to hiding it in Superharness state.
   */
  async archiveSession(
    sessionId: string,
    opts?: { killTmux?: boolean }
  ): Promise<{ ok: boolean; method?: string; error?: string }> {
    const trimmedId = sessionId.trim();
    if (!trimmedId) return { ok: false, error: 'sessionId required' };
    let session = this.registry.getSession(trimmedId);
    if (!session) {
      await this.registry.discover({ force: true });
      session = this.registry.getSession(trimmedId);
    }
    if (!session) {
      // Even if discovery temporarily missed the session (e.g. remote host hiccup or
      // already filtered out), persist the local hide so it never reappears on later polls.
      this.store.applyOrganize([{ type: 'hide_session', sessionId: trimmedId }]);
      this.registry.invalidateTranscriptCache(trimmedId);
      this.triggerRefresh();
      return { ok: true, method: 'Superharness archive' };
    }

    try {
      const driver =
        session.harnessGroup !== 'master'
          ? this.registry.getDriver(session.harnessGroup)
          : undefined;
      const nativeRes = driver ? await driver.archiveSession(session, opts) : null;

      if (nativeRes && nativeRes.ok) {
        if (nativeRes.hideLocally) {
          this.store.applyOrganize([{ type: 'hide_session', sessionId: trimmedId }]);
        }
        this.registry.invalidateTranscriptCache(trimmedId);
        this.triggerRefresh();
        return { ok: true, method: nativeRes.method, error: nativeRes.error };
      }

      this.store.applyOrganize([{ type: 'hide_session', sessionId: trimmedId }]);
      this.registry.invalidateTranscriptCache(trimmedId);
      this.triggerRefresh();
      return { ok: true, method: 'Superharness archive' };
    } catch (err) {
      // Never leave an archive request half-applied when native archive throws: fall back to local hide.
      this.store.applyOrganize([{ type: 'hide_session', sessionId: trimmedId }]);
      this.registry.invalidateTranscriptCache(trimmedId);
      this.triggerRefresh();
      return {
        ok: true,
        method: 'Superharness archive',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Forks a session with its harness's native fork and records where it came from, so the
   * new thread shows a "Forked from" marker. The new session's id comes back for opening.
   */
  async forkSession(sessionId: string): Promise<ForkSessionResult> {
    const trimmedId = sessionId.trim();
    let session = this.registry.getSession(trimmedId);
    if (!session) {
      await this.registry.discover({ force: true });
      session = this.registry.getSession(trimmedId);
    }
    if (!session) return { ok: false, error: 'Session not found' };
    const driver =
      session.harnessGroup !== 'master' ? this.registry.getDriver(session.harnessGroup) : undefined;
    if (!driver?.forkSession || !canForkSession(session)) {
      return { ok: false, error: `${session.harnessGroup} has no native fork for this session` };
    }
    try {
      const res = await driver.forkSession(session, this.createContext());
      if (!res.ok || !res.sessionId) return { ok: false, error: res.error || 'Fork failed' };
      this.store.setForkOrigin(res.sessionId, { sessionId: session.id, title: session.title, at: Date.now() });
      // Codex and Muse give a fork a generic or copied title; name it after its source.
      this.store.applyOrganize([
        { type: 'rename_session', sessionId: res.sessionId, title: `${session.title} (fork)`.slice(0, 120) },
      ]);
      this.triggerRefresh();
      return { ok: true, sessionId: res.sessionId, method: res.method };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

    async promoteToTmux(
    sessionId: string
  ): Promise<{ ok: boolean; tmuxSession?: string; error?: string }> {
    let session = this.registry.getSession(sessionId);
    if (!session) {
      await this.registry.discover({ force: true });
      session = this.registry.getSession(sessionId);
    }
    if (!session) return { ok: false, error: 'Session not found' };
    if (session.harnessGroup === 'master') {
      return { ok: false, error: 'Master session cannot be moved to tmux' };
    }
    const driver = this.registry.getDriver(session.harnessGroup);
    if (!driver?.promoteToTmux) {
      return { ok: false, error: `tmux handoff not supported for ${session.harnessGroup}` };
    }
    return driver.promoteToTmux(session, this.createContext());
  }

  private spawnStreaming(opts: {
    sessionId: string;
    runId: string;
    bin: string;
    args: string[];
    cwd: string;
    parseLine: (line: string, gotAnyDelta: boolean) => boolean;
  }): void {
    const { sessionId, runId, bin, args, cwd, parseLine } = opts;
    // Replace any earlier run for this chat right now. (abort() is async and checks the
    // drivers first; called here unawaited it used to reach activeRuns after the new child
    // was registered and killed the run it was starting.)
    const previous = this.activeRuns.get(sessionId);
    if (previous) {
      try {
        previous.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.activeRuns.delete(sessionId);
    }

    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activeRuns.set(sessionId, child);
    this.emitStream({ sessionId, runId, kind: 'start' });

    let stdoutBuf = '';
    let stderrBuf = '';
    let gotAnyDelta = false;

    const handleLine = (line: string) => {
      if (parseLine(line, gotAnyDelta)) {
        gotAnyDelta = true;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    // An earlier run's exit must not drop a newer run's entry.
    const releaseRun = () => {
      if (this.activeRuns.get(sessionId) === child) this.activeRuns.delete(sessionId);
    };

    child.on('error', (err) => {
      releaseRun();
      this.emitStream({
        sessionId,
        runId,
        kind: 'error',
        error: err.message,
      });
      this.emitStream({ sessionId, runId, kind: 'done' });
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      releaseRun();
      if (code && code !== 0) {
        const errText = stderrBuf.trim() || `Harness exited with code ${code}`;
        this.emitStream({
          sessionId,
          runId,
          kind: 'error',
          error: errText.slice(0, 1500),
        });
      }
      this.emitStream({ sessionId, runId, kind: 'done' });
      setTimeout(() => this.triggerRefresh(), 800);
      setTimeout(() => this.triggerRefresh(), 2500);
    });
  }
}

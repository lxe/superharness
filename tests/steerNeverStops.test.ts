import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { HarnessDispatcher } from '../src/main/services/dispatcher';
import type { SendMessageResult, UnifiedSession } from '../src/shared/types';

function session(status: UnifiedSession['status']): UnifiedSession {
  return {
    id: 'muse:a', nativeId: 'a', harness: 'muse', harnessGroup: 'muse', title: 't', preview: '',
    cwd: '/tmp', projectName: 'tmp', status, isLive: true, isRemote: false, createdAt: 1, updatedAt: 2,
    pinned: false, folderId: null, tags: [], hidden: false, dispatchMode: 'muse-msp',
  } as UnifiedSession;
}

describe('a steer never stops a running turn', () => {
  it('can remove a dispatcher-held message without dispatching it', async () => {
    const state = { s: session('running') };
    const driver = { sendMessage: vi.fn(async () => ({ ok: false, holdUntilIdle: true })) };
    const d = new HarnessDispatcher({ getSession: () => state.s, getDriver: () => driver } as never, {} as never, () => {}, () => {});
    const queued = await d.sendToSession('muse:a', 'held prompt', undefined, { force: true });
    expect(d.getHeldMessages('muse:a')).toHaveLength(1);
    expect(await d.manageQueuedMessage('muse:a', queued.runId!, 'remove')).toEqual({ ok: true });
    expect(d.getHeldMessages('muse:a')).toEqual([]);
    state.s = session('idle');
    await d.flushHeld();
    await d.flushHeld();
    expect(driver.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('manageQueuedMessage send restores original queue order and returns an error instead of silently re-queuing at the bottom when harness still holds', async () => {
    const state = { s: session('running') };
    const driver = {
      sendMessage: vi.fn(async () => ({
        ok: false,
        holdUntilIdle: true,
        error: 'mid-turn cannot accept yet',
      })),
    };
    const d = new HarnessDispatcher({ getSession: () => state.s, getDriver: () => driver } as never, {} as never, () => {}, () => {});
    const q1 = await d.sendToSession('muse:a', 'first held', undefined, { force: true });
    const q2 = await d.sendToSession('muse:a', 'second held', undefined, { force: true });
    expect(d.getHeldMessages('muse:a').map((m) => m.id)).toEqual([q1.runId, q2.runId]);

    const res = await d.manageQueuedMessage('muse:a', q1.runId!, 'send');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('mid-turn');
    // Original queue order preserved (q1 stays FIRST, not appended after q2!)
    expect(d.getHeldMessages('muse:a').map((m) => m.id)).toEqual([q1.runId, q2.runId]);
  });

  it('holds a message the harness cannot take mid-turn and sends it once the turn ends', async () => {
    const state = { s: session('running') };
    const calls: Array<{ force?: boolean }> = [];
    const driver = {
      sendMessage: vi.fn(async (_s: UnifiedSession, _p: string, _a: unknown, _c: unknown, opts?: { force?: boolean }) => {
        calls.push({ force: opts?.force });
        const r: SendMessageResult = state.s.status === 'running'
          ? { ok: false, holdUntilIdle: true, error: 'mid-turn' }
          : { ok: true };
        return r;
      }),
    };
    const registry = {
      getSession: () => state.s,
      getDriver: () => driver,
      discover: async () => ({}),
    } as never;
    const d = new HarnessDispatcher(registry, {} as never, () => {}, () => {});

    const res = await d.sendToSession('muse:a', 'go left', undefined, { force: true });
    expect(res.ok).toBe(true);
    expect(res.dispatchedVia).toMatch(/held/);

    await d.flushHeld(); // still running: nothing sent
    expect(calls).toHaveLength(1);

    state.s = session('idle');
    await d.flushHeld(); // first idle check
    expect(calls).toHaveLength(1);
    await d.flushHeld(); // second idle check: sent as a normal message
    expect(calls).toHaveLength(2);
    expect(calls[1].force).toBe(false);
  });

  it('keeps a held message queued when session.status is idle (e.g. background task) while an external owner still blocks', async () => {
    const state = { s: session('idle') };
    let externalBusy = true;
    const delivered: string[] = [];
    const driver = {
      sendMessage: vi.fn(async (_s: UnifiedSession, prompt: string) => {
        if (externalBusy) {
          return { ok: false, holdUntilIdle: true, error: 'external process busy' } as SendMessageResult;
        }
        delivered.push(prompt);
        return { ok: true } as SendMessageResult;
      }),
    };
    const registry = {
      getSession: () => state.s,
      getDriver: () => driver,
      discover: async () => ({}),
    } as never;
    const d = new HarnessDispatcher(registry, {} as never, () => {}, () => {});

    const res = await d.sendToSession('muse:a', 'any findings?', undefined, { force: true });
    expect(res.ok).toBe(true);
    expect(res.queued).toBe(true);
    expect(d.getHeldMessages('muse:a')).toHaveLength(1);

    // Even after multiple idle flush checks while external owner is still busy, the message must NOT disappear.
    await d.flushHeld();
    await d.flushHeld();
    await d.flushHeld();
    await d.flushHeld();
    expect(delivered).toEqual([]);
    expect(d.getHeldMessages('muse:a').map((m) => m.text)).toEqual(['any findings?']);

    // Once the external owner finishes, the next two idle checks deliver the held message cleanly.
    externalBusy = false;
    await d.flushHeld();
    await d.flushHeld();
    expect(delivered).toEqual(['any findings?']);
    expect(d.getHeldMessages('muse:a')).toEqual([]);
  });

  it('no adapter interrupts a turn to deliver a steer', () => {
    const src = (f: string) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');
    expect(src('adapters/claudeAdapter.ts')).not.toContain('opts?.force && streamPool.hasActiveTurn(session.id)');
    // Claude dispatch block must always return holdUntilIdle: true (even on force: false flush retries).
    expect(src('adapters/claudeAdapter.ts')).toMatch(
      /if \(decision\.action === 'block'\) \{[\s\S]{0,400}return \{ ok: false, holdUntilIdle: true, error: decision\.reason \};/
    );
    // Claude stream-json mid-turn steer writes directly to stdin instead of buffering in queuedTurns.
    expect(src('services/claudeStreamClient.ts')).toMatch(
      /if \(worker\.activeTurn\) \{[\s\S]{0,400}if \(opts\.steer !== false\) \{[\s\S]{0,400}worker\.proc\.stdin!\.write/
    );
    expect(src('adapters/codexAdapter.ts')).not.toMatch(/steerTurn[\s\S]{0,200}interruptTurn/);
    expect(src('adapters/museAdapter.ts')).not.toMatch(/steerTurn[\s\S]{0,300}interruptSession/);
    // A steer Muse accepts but drops because the turn already ended is resent as a new turn.
    expect(src('adapters/museAdapter.ts')).toMatch(/steerLanded\([\s\S]{0,400}sendTurn/);
    expect(src('services/agyAcpClient.ts')).not.toMatch(/if \(force\) \{\s*await this\.cancel/);
    // Sending a steer into Antigravity Desktop via SendUserCascadeMessage must never emit a
    // synthetic `kind: 'done'` (which makes clients flash a running turn as stopped/interrupted)
    // and may only call `cancelInvocation` when genuinely blocked inside `awaitingQuestion`.
    const agySrc = src('adapters/antigravityAdapter.ts');
    expect(agySrc).not.toMatch(/lsClient\.sendUserMessage\([\s\S]{0,220}kind:\s*'done'/);
    expect(agySrc).toMatch(/if \(isWaitingQuestion\) \{[\s\S]{0,450}await lsClient\.cancelInvocation[\s\S]{0,160}waitForCascadeIdle/);
  });
});

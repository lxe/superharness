import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('unread bookkeeping', () => {
  it('baseline hides old activity; read marks advance; mark unread forces the dot', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-unread-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.resetModules();
    const { ConfigStore } = await import('../src/main/store/configStore');
    const store = new (ConfigStore as unknown as new () => InstanceType<typeof ConfigStore>)();
    const base = store.getReadMark('claude:a');
    expect(base).toBeGreaterThan(Date.now() - 60_000); // fresh install: baseline is now
    expect(store.markRead([{ sessionId: 'claude:a', updatedAt: base + 5000 }])).toBe(true);
    expect(store.getReadMark('claude:a')).toBe(base + 5000);
    expect(store.markRead([{ sessionId: 'claude:a', updatedAt: base + 10 }])).toBe(false); // never goes back
    store.markUnread('claude:a');
    expect(store.getReadMark('claude:a')).toBe(-1);
    expect(store.markRead([{ sessionId: 'claude:a', updatedAt: base + 1 }])).toBe(true); // opening clears it
    vi.restoreAllMocks();
  });

  it('readLastClaudeMessageMs ignores trailing idle metadata flushes so old Claude threads do not re-trigger unread', async () => {
    const { readLastClaudeMessageMs } = await import('../src/main/adapters/claudeAdapter');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-ts-'));
    const file = path.join(dir, 'sess.jsonl');
    const realIso = '2026-11-26T14:58:55.286Z';
    const expectedMs = Date.parse(realIso);
    const lines = [
      JSON.stringify({ type: 'user', timestamp: '2026-11-26T14:58:00.000Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', timestamp: realIso, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
      JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' }),
      JSON.stringify({ type: 'session-owner', pid: 1234 }),
      JSON.stringify({ type: 'atis-latch' }),
      JSON.stringify({ type: 'bridge-session', bridgeSessionId: 'b1' }),
      JSON.stringify({ type: 'cost-state', totalCostUsd: 1.23 }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    expect(readLastClaudeMessageMs(file)).toBe(expectedMs);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('readLastClaudeMessageMs and inspectClaudeTranscriptActivity ignore synthetic assistant, local CLI commands, and task-notifications', async () => {
    const { readLastClaudeMessageMs, inspectClaudeTranscriptActivity } = await import(
      '../src/main/adapters/claudeAdapter'
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-claude-synth-'));
    const file = path.join(dir, 'sess.jsonl');
    const realIso = '2026-11-26T14:58:55.286Z';
    const expectedMs = Date.parse(realIso);
    const nowIso = new Date().toISOString();
    const lines = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-11-26T14:58:00.000Z',
        message: { role: 'user', content: 'check status' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: realIso,
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'All good.' }],
        },
      }),
      // Local CLI slash command (/exit)
      JSON.stringify({
        type: 'user',
        timestamp: nowIso,
        message: { role: 'user', content: '<command-name>/exit</command-name>' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: nowIso,
        message: { role: 'user', content: '<local-command-stdout>Goodbye!</local-command-stdout>' },
      }),
      // Background task stopped notification with no assistant follow-up
      JSON.stringify({
        type: 'user',
        timestamp: nowIso,
        origin: { kind: 'task-notification' },
        message: { role: 'user', content: '<task-notification><status>stopped</status></task-notification>' },
      }),
      // Synthetic assistant placeholder emitted on idle tmux restore (stop_reason: null)
      JSON.stringify({
        type: 'assistant',
        timestamp: nowIso,
        madeBy: 'other',
        message: {
          role: 'assistant',
          model: '<synthetic>',
          stop_reason: null,
          content: [{ type: 'text', text: 'No response requested.' }],
        },
      }),
      JSON.stringify({ type: 'system', subtype: 'bridge_status', timestamp: nowIso }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    expect(readLastClaudeMessageMs(file)).toBe(expectedMs);
    const activity = inspectClaudeTranscriptActivity(file, true);
    expect(activity.lastMessageMs).toBe(expectedMs);
    expect(activity.working).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('readLastCodexMessageMs + resolveCodexUpdatedAt ignore rollout mtime touches and metadata-only updates', async () => {
    const { readLastCodexMessageMs, resolveCodexUpdatedAt, inspectCodexRolloutActivity } = await import(
      '../src/main/adapters/codexAdapter'
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-codex-ts-'));
    const rollout = path.join(dir, 'rollout.jsonl');
    const realIso = '2026-11-22T03:11:31.639Z';
    const expectedMs = Date.parse(realIso);
    const nowMs = Date.now();
    const lines = [
      JSON.stringify({
        timestamp: '2026-11-22T03:10:00.000Z',
        type: 'session_meta',
        payload: { id: 't1' },
      }),
      JSON.stringify({
        timestamp: '2026-11-22T03:11:29.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Finished.' }] },
      }),
      JSON.stringify({
        timestamp: realIso,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1' },
      }),
      // Trailing metadata written days later without any real chat activity
      JSON.stringify({
        timestamp: new Date(nowMs).toISOString(),
        type: 'event_msg',
        payload: { type: 'thread_settings_applied' },
      }),
    ];
    fs.writeFileSync(rollout, lines.join('\n') + '\n', 'utf8');
    expect(readLastCodexMessageMs(rollout)).toBe(expectedMs);

    const activity = inspectCodexRolloutActivity(rollout, true, nowMs + 100);
    expect(activity.working).toBe(false);
    expect(activity.lastMessageMs).toBe(expectedMs);
    // Even if rollout mtime or DB updated_at is "now", resolved updatedAt stays at the real last message
    expect(resolveCodexUpdatedAt(nowMs, activity.lastMessageMs ?? 0)).toBe(expectedMs);
    // For brand-new draft threads without any rollout messages yet, fall back to DB updated_at
    expect(resolveCodexUpdatedAt(nowMs, 0)).toBe(nowMs);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

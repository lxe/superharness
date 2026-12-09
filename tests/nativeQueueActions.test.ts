import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerClient } from '../src/main/services/codexAppServerClient';
import { QueuedMessagesTray } from '../src/renderer/components/QueuedMessagesTray';

function mockClient() {
  const client = new CodexAppServerClient('/tmp/test-only.sock');
  vi.spyOn(client, 'ensureConnected').mockResolvedValue(undefined);
  const rpc = vi.spyOn(client as unknown as { request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> }, 'request');
  const activeTurn = vi.spyOn(client as unknown as { findActiveTurnId: (id: string) => Promise<string | undefined> }, 'findActiveTurnId');
  return { client, rpc, activeTurn };
}

describe('Codex queue actions', () => {
  it('submits and deletes the original queue entry by ID', async () => {
    const { client, rpc } = mockClient();
    rpc.mockResolvedValueOnce({ turn: { id: 'turn' } }).mockResolvedValueOnce({ deleted: true });
    await client.queueSendNow('thread', 'submission');
    expect(await client.queueDelete('thread', 'submission')).toBe(true);
    expect(rpc.mock.calls).toEqual([
      ['thread/queue/start', { threadId: 'thread', queuedSubmissionId: 'submission' }],
      ['thread/queue/delete', { threadId: 'thread', queuedSubmissionId: 'submission' }],
    ]);
  });

  it('preserves native input and metadata when steering a queued message during an active turn', async () => {
    const { client, rpc, activeTurn } = mockClient();
    const input = [{ type: 'text', text: 'follow up', text_elements: [] }, { type: 'localImage', path: '/tmp/example.png' }];
    const metadata = { custom: 'value' };
    activeTurn.mockResolvedValue('turn');
    rpc.mockRejectedValueOnce(new Error('active turn'))
      .mockResolvedValueOnce({ data: [{ id: 'submission', input, clientUserMessageId: 'original', responsesapiClientMetadata: metadata }] })
      .mockResolvedValueOnce({ deleted: true })
      .mockResolvedValueOnce({ turnId: 'turn' });
    await client.queueSendNow('thread', 'submission');
    expect(rpc.mock.calls[2]).toEqual(['thread/queue/delete', { threadId: 'thread', queuedSubmissionId: 'submission' }]);
    expect(rpc.mock.calls[3]).toEqual(['turn/steer', { threadId: 'thread', expectedTurnId: 'turn', input, clientUserMessageId: 'original', responsesapiClientMetadata: metadata }]);
  });

  it('restores the queued input if the active turn changes before steering', async () => {
    const { client, rpc, activeTurn } = mockClient();
    const input = [{ type: 'text', text: 'follow up' }];
    activeTurn.mockResolvedValue('turn');
    rpc.mockRejectedValueOnce(new Error('active turn'))
      .mockResolvedValueOnce({ data: [{ id: 'submission', input, clientUserMessageId: 'original' }] })
      .mockResolvedValueOnce({ deleted: true })
      .mockRejectedValueOnce(new Error('turn changed'))
      .mockResolvedValueOnce({});
    await expect(client.queueSendNow('thread', 'submission')).rejects.toThrow('restored to the queue');
    expect(rpc.mock.calls[4]).toEqual(['thread/queue/add', { threadId: 'thread', input, clientUserMessageId: 'original' }]);
  });

  it('does not steer a message already consumed by another client', async () => {
    const { client, rpc, activeTurn } = mockClient();
    activeTurn.mockResolvedValue('turn');
    rpc.mockRejectedValueOnce(new Error('active turn'))
      .mockResolvedValueOnce({ data: [{ id: 'submission', input: [{ type: 'text', text: 'hello' }], clientUserMessageId: 'original' }] })
      .mockResolvedValueOnce({ deleted: false });
    await expect(client.queueSendNow('thread', 'submission')).rejects.toThrow('no longer in the Codex queue');
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/queue/start', 'thread/queue/list', 'thread/queue/delete']);
  });

  it('never retries an ambiguous native submission timeout', async () => {
    const { client, rpc, activeTurn } = mockClient();
    rpc.mockRejectedValueOnce(new Error('Codex app-server RPC timeout (thread/queue/start)'));
    await expect(client.queueSendNow('thread', 'submission')).rejects.toThrow('timeout');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(activeTurn).not.toHaveBeenCalled();
  });
});

describe('native queue tray', () => {
  it('offers steer, edit and delete for Codex native entries', () => {
    const props = {
      items: [{ id: 'codex-q-submission', text: 'Follow up', source: 'native' as const, createdAt: 10 }],
      onSendNow: () => {}, onEdit: () => {}, onRemove: () => {},
    };
    const codex = renderToStaticMarkup(React.createElement(QueuedMessagesTray, { ...props, canManageNative: true }));
    expect(codex).toContain('aria-label="Steer now"');
    expect(codex).toContain('aria-label="Delete queued message"');
    expect(codex).toContain('aria-label="Edit queued message"');
    const unsupported = renderToStaticMarkup(React.createElement(QueuedMessagesTray, props));
    expect(unsupported).not.toContain('aria-label="Steer now"');
    expect(unsupported).not.toContain('aria-label="Delete queued message"');
    expect(unsupported).not.toContain('aria-label="Edit queued message"');
  });
});

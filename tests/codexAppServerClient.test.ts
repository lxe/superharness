import { describe, expect, it, vi } from 'vitest';
import {
  buildCodexServerRequestResponse,
  buildCodexUserInputAnswers,
  CodexAppServerClient,
  encodeWsClientFrame,
  mapCodexQueuedSubmission,
  parseCodexUserInputRequest,
  WsFrameDecoder,
} from '../src/main/services/codexAppServerClient';

it('reads live remote-control status instead of relying on enrollment metadata', async () => {
  const client = new CodexAppServerClient('/tmp/nonexistent.sock');
  vi.spyOn(client, 'ensureConnected').mockResolvedValue(undefined);
  const rpc = vi.spyOn(client as unknown as { request: () => Promise<unknown> }, 'request');
  for (const status of ['disabled', 'connecting', 'connected', 'errored']) {
    rpc.mockResolvedValue({ status });
    expect(await client.readRemoteControlStatus()).toBe(status);
  }
  expect(rpc).toHaveBeenCalledWith('remoteControl/status/read', undefined, 3000);
});

describe('WsFrameDecoder', () => {
  it('decodes fragmented and coalesced frames', () => {
    const dec = new WsFrameDecoder();
    // Server frames are unmasked; build one manually (FIN=0 then continuation).
    const part1 = Buffer.from([0x01, 0x03, 0x61, 0x62, 0x63]); // "abc", not final
    const part2 = Buffer.from([0x80, 0x02, 0x64, 0x65]); // continuation "de", final
    const whole = Buffer.from([0x81, 0x02, 0x68, 0x69]); // "hi"
    expect(dec.push(part1)).toEqual([]);
    const frames = dec.push(Buffer.concat([part2, whole]));
    expect(frames.map((f) => f.payload.toString())).toEqual(['abcde', 'hi']);
  });

  it('encodeWsClientFrame masks client frames', () => {
    const frame = encodeWsClientFrame(Buffer.from('x'));
    expect(frame[0]).toBe(0x81);
    expect(frame[1] & 0x80).toBe(0x80);
    expect(frame[1] & 0x7f).toBe(1);
  });
});

describe('buildUserInputs (native Desktop order, no synthesized text)', () => {
  it('puts text before localImage parts', () => {
    expect(
      CodexAppServerClient.buildUserInputs('look', [
        { id: 'a', name: 'x.png', path: '/tmp/x.png', mimeType: 'image/png' },
      ])
    ).toEqual([
      { type: 'text', text: 'look', text_elements: [] },
      { type: 'localImage', path: '/tmp/x.png' },
    ]);
  });

  it('never synthesizes an Inspect prompt for image-only turns', () => {
    expect(
      CodexAppServerClient.buildUserInputs('', [
        { id: 'a', name: 'x.png', path: '/tmp/x.png', mimeType: 'image/png' },
      ])
    ).toEqual([{ type: 'localImage', path: '/tmp/x.png' }]);
    expect(CodexAppServerClient.buildUserInputs('  ')).toEqual([]);
  });
});

describe('buildCodexServerRequestResponse (native ServerRequest replies)', () => {
  it('accepts command/file approvals with native decision shapes', () => {
    expect(buildCodexServerRequestResponse('item/commandExecution/requestApproval', {})).toEqual({
      result: { decision: 'accept' },
    });
    expect(buildCodexServerRequestResponse('item/fileChange/requestApproval', {})).toEqual({
      result: { decision: 'accept' },
    });
    expect(buildCodexServerRequestResponse('applyPatchApproval', {})).toEqual({
      result: { decision: 'approved' },
    });
    expect(buildCodexServerRequestResponse('execCommandApproval', {})).toEqual({
      result: { decision: 'approved' },
    });
  });

  it('grants no extra permissions, declines elicitation, answers no user-input', () => {
    expect(buildCodexServerRequestResponse('item/permissions/requestApproval', {})).toEqual({
      result: { permissions: {}, scope: 'session' },
    });
    expect(buildCodexServerRequestResponse('mcpServer/elicitation/request', {})).toEqual({
      result: { action: 'decline', content: null, _meta: null },
    });
    expect(buildCodexServerRequestResponse('item/tool/requestUserInput', {})).toEqual({
      result: { answers: {} },
    });
  });

  it('errors on dynamic tool calls and unknown methods instead of stalling', () => {
    const tool = buildCodexServerRequestResponse('item/tool/call', {});
    expect(tool.error?.code).toBe(-32601);
    const unknown = buildCodexServerRequestResponse('account/chatgptAuthTokens/refresh', {});
    expect(unknown.error?.code).toBe(-32601);
  });
});

describe('mapCodexQueuedSubmission (thread/queue/list -> queue tray)', () => {
  it('extracts text + localImage attachments from native UserInput parts', () => {
    const mapped = mapCodexQueuedSubmission({
      id: 'q1',
      clientUserMessageId: 'cum-1',
      input: [
        { type: 'text', text: 'follow up', text_elements: [] },
        { type: 'localImage', path: '/tmp/shot.png' },
      ],
    });
    expect(mapped).toMatchObject({ id: 'codex-q-q1', text: 'follow up', source: 'native' });
    expect(mapped?.attachments).toEqual([
      { id: 'codex-q-att-1', name: 'shot.png', path: '/tmp/shot.png', mimeType: 'image/png' },
    ]);
  });

  it('extracts inline data:image parts returned by Codex thread/queue/list into snapshot blobs', async () => {
    const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const mapped = mapCodexQueuedSubmission({
      id: 'q-img',
      input: [
        { type: 'text', text: 'thumbstick bug', text_elements: [] },
        { type: 'image', url: `data:image/jpeg;base64,${tinyJpeg}` },
      ],
    });
    expect(mapped).toMatchObject({ id: 'codex-q-q-img', text: 'thumbstick bug', source: 'native' });
    expect(mapped?.attachments).toHaveLength(1);
    expect(mapped?.attachments?.[0].mimeType).toBe('image/jpeg');
    expect(mapped?.attachments?.[0].path).toMatch(/\.jpg$/);
    expect(mapped?.attachments?.[0].previewDataUrl).toBeUndefined();

    const { parseCodexQueuedPayload } = await import('../src/main/adapters/codexAdapter');
    const sqliteParsed = parseCodexQueuedPayload(
      JSON.stringify({
        UserInput: {
          items: [
            { type: 'text', text: 'thumbstick bug' },
            { type: 'image', image_url: `data:image/jpeg;base64,${tinyJpeg}` },
          ],
        },
      })
    );
    expect(sqliteParsed.text).toBe('thumbstick bug');
    expect(sqliteParsed.attachments).toHaveLength(1);
    expect(sqliteParsed.attachments?.[0].path).toBe(mapped?.attachments?.[0].path);
  });

  it('returns null for empty submissions', () => {
    expect(mapCodexQueuedSubmission({ id: 'q2', input: [] })).toBeNull();
    expect(mapCodexQueuedSubmission(null)).toBeNull();
  });
});

describe('Codex item/tool/requestUserInput interactive picker', () => {
  it('parses ToolRequestUserInputParams and maps <Question>: <Answer> replies back by question id', () => {
    const pending = parseCodexUserInputRequest(42, {
      threadId: 'thr-1',
      turnId: 'turn-1',
      itemId: 'item-1',
      questions: [
        {
          id: 'scope',
          header: 'Scope',
          question: 'Which platforms should we release?',
          isOther: true,
          isSecret: false,
          options: [
            { label: 'Desktop + iOS', description: 'Both platforms' },
            { label: 'Desktop only', description: 'Skip iOS' },
          ],
        },
        {
          id: 'tag',
          header: 'Version',
          question: 'Should we bump the minor version?',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'Yes', description: 'Bump minor' },
            { label: 'No', description: 'Patch only' },
          ],
        },
      ],
    });
    expect(pending).not.toBeNull();
    expect(pending!.questionIds).toEqual(['scope', 'tag']);
    expect(pending!.block.questions).toEqual([
      { question: 'Which platforms should we release?', options: ['Desktop + iOS', 'Desktop only'] },
      { question: 'Should we bump the minor version?', options: ['Yes', 'No'] },
    ]);

    const answers = buildCodexUserInputAnswers(
      pending!,
      'Which platforms should we release?: Desktop + iOS\nShould we bump the minor version?: No'
    );
    expect(answers).toEqual({
      scope: { answers: ['Desktop + iOS'] },
      tag: { answers: ['No'] },
    });
  });

  it('holds live item/tool/requestUserInput open, exposes waiting status, and resolves on user reply or serverRequest/resolved', () => {
    const activity = vi.fn();
    const client = new CodexAppServerClient('/tmp/nonexistent.sock', undefined, activity);
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(
      client as unknown as { sendJson: (obj: Record<string, unknown>) => void },
      'sendJson'
    ).mockImplementation((obj) => {
      sent.push(obj);
    });

    const handleMessage = (
      client as unknown as { handleMessage: (msg: Record<string, unknown>) => void }
    ).handleMessage.bind(client);

    handleMessage({
      jsonrpc: '2.0',
      id: 77,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr-live',
        turnId: 'turn-9',
        itemId: 'item-9',
        questions: [
          {
            id: 'q1',
            header: 'Deploy',
            question: 'Deploy to production?',
            options: [{ label: 'Yes', description: 'Deploy now' }, { label: 'No', description: 'Wait' }],
          },
        ],
      },
    });

    // Held open (not auto-answered with empty answers)
    expect(sent).toEqual([]);
    expect(client.isWaitingForUserInput('thr-live')).toBe(true);
    expect(client.getPendingQuestion('thr-live')?.block.questions[0]?.question).toBe(
      'Deploy to production?'
    );

    // Answering resolves the RPC with the exact Codex response shape and clears pending state
    expect(client.answerPendingQuestion('thr-live', 'Deploy to production?: Yes')).toBe(true);
    expect(sent).toEqual([
      {
        jsonrpc: '2.0',
        id: 77,
        result: { answers: { q1: { answers: ['Yes'] } } },
      },
    ]);
    expect(client.isWaitingForUserInput('thr-live')).toBe(false);
    expect(client.getPendingQuestion('thr-live')).toBeUndefined();

    // If another client (Codex Desktop) resolves a second prompt, serverRequest/resolved clears it cleanly
    handleMessage({
      jsonrpc: '2.0',
      id: 78,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr-live',
        turnId: 'turn-10',
        itemId: 'item-10',
        questions: [{ id: 'q2', header: 'Confirm', question: 'Continue?', options: [{ label: 'Yes', description: '' }] }],
      },
    });
    expect(client.isWaitingForUserInput('thr-live')).toBe(true);
    handleMessage({
      jsonrpc: '2.0',
      method: 'serverRequest/resolved',
      params: { threadId: 'thr-live', requestId: 78 },
    });
    expect(client.isWaitingForUserInput('thr-live')).toBe(false);
    expect(client.getPendingQuestion('thr-live')).toBeUndefined();
  });
});

describe('CodexAppServerClient.handleMessage routing', () => {
  it('answers server requests and reports foreign-thread activity', () => {
    const activity: string[] = [];
    const client = new CodexAppServerClient('/tmp/nonexistent.sock', undefined, (tid) =>
      activity.push(tid)
    );
    const sent: Array<Record<string, unknown>> = [];
    // Capture outbound JSON without a live socket.
    (client as unknown as { sendJson: (o: Record<string, unknown>) => void }).sendJson = (o) =>
      sent.push(o);
    const handle = (
      client as unknown as { handleMessage: (m: Record<string, unknown>) => void }
    ).handleMessage.bind(client);

    handle({
      jsonrpc: '2.0',
      id: 99,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't-foreign' },
    });
    expect(sent).toEqual([{ jsonrpc: '2.0', id: 99, result: { decision: 'accept' } }]);

    // A turn started by Codex Desktop (no own run) must surface as activity,
    // and its turn id is tracked for steer/interrupt discovery.
    handle({
      method: 'turn/started',
      params: { threadId: 't-foreign', turn: { id: 'turn-7', status: 'inProgress' } },
    });
    handle({
      method: 'thread/status/changed',
      params: { threadId: 't-foreign', status: 'running' },
    });
    expect(activity).toContain('t-foreign');
    expect(
      (client as unknown as { foreignTurnIds: Map<string, string> }).foreignTurnIds.get('t-foreign')
    ).toBe('turn-7');

    handle({ method: 'turn/completed', params: { threadId: 't-foreign', turn: { id: 'turn-7' } } });
    expect(
      (client as unknown as { foreignTurnIds: Map<string, string> }).foreignTurnIds.has('t-foreign')
    ).toBe(false);
  });
});

describe('WsFrameDecoder chunked large frames', () => {
  it('reassembles a 3 MB frame split into 64 KB chunks and a following small frame', async () => {
    const { WsFrameDecoder } = await import('../src/main/services/codexAppServerClient');
    const payload = Buffer.alloc(3 * 1024 * 1024, 0x61);
    const header = Buffer.alloc(10);
    header[0] = 0x81; // FIN + text
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    const small = Buffer.from([0x81, 0x02, 0x68, 0x69]); // "hi"
    const wire = Buffer.concat([header, payload, small]);
    const dec = new WsFrameDecoder();
    const frames = [];
    for (let i = 0; i < wire.length; i += 65536) frames.push(...dec.push(wire.subarray(i, i + 65536)));
    expect(frames).toHaveLength(2);
    expect(frames[0].payload.length).toBe(payload.length);
    expect(frames[0].payload.equals(payload)).toBe(true);
    expect(frames[1].payload.toString()).toBe('hi');
  });

  it('handles a header split across chunks one byte at a time', async () => {
    const { WsFrameDecoder } = await import('../src/main/services/codexAppServerClient');
    const body = Buffer.alloc(300, 0x62);
    const wire = Buffer.concat([Buffer.from([0x81, 126, 0x01, 0x2c]), body]);
    const dec = new WsFrameDecoder();
    const frames = [];
    for (const byte of wire) frames.push(...dec.push(Buffer.from([byte])));
    expect(frames).toHaveLength(1);
    expect(frames[0].payload.equals(body)).toBe(true);
  });
});

describe('isSocketAlive', () => {
  it('is false for a missing socket, false for a leftover file, true while something listens', async () => {
    const fs = await import('node:fs');
    const net = await import('node:net');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-sock-'));
    try {
      const missing = new CodexAppServerClient(path.join(dir, 'missing.sock'));
      expect(await missing.isSocketAlive()).toBe(false);

      // A daemon that died leaves its socket path behind; nothing answers there.
      const stalePath = path.join(dir, 'stale.sock');
      fs.writeFileSync(stalePath, '');
      const stale = new CodexAppServerClient(stalePath);
      expect(stale.isSocketAvailable()).toBe(true);
      expect(await stale.isSocketAlive()).toBe(false);

      const livePath = path.join(dir, 'live.sock');
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(livePath, resolve));
      try {
        expect(await new CodexAppServerClient(livePath).isSocketAlive()).toBe(true);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

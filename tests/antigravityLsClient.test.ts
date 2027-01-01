import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentStateSignalGate,
  buildSendUserCascadeMessageRequest,
  buildStartCascadeRequest,
  ConnectEnvelopeDecoder,
  extractAgentStateSignalsFromBuffer,
  encodeConnectEnvelope,
  extractAgentStateSignals,
  isAntigravityExecutorBusyError,
  parseAntigravityHubFile,
  pickPlanModelEnum,
  retryOnAntigravityExecutorBusy,
} from '../src/main/services/antigravityLsClient';
import {
  DEFAULT_AGY_EXPLICIT_MODEL,
  resolveAgyExplicitModel,
} from '../src/main/services/agyAcpClient';

describe('parseAntigravityHubFile', () => {
  it('parses live hub coordinates and rejects malformed files', () => {
    expect(
      parseAntigravityHubFile(
        JSON.stringify({ pid: 123, httpsPort: 46545, httpPort: 37871, lsVersion: '2.34.0', csrfToken: 'tok' })
      )
    ).toEqual({ pid: 123, httpsPort: 46545, httpPort: 37871, lsVersion: '2.34.0', csrfToken: 'tok' });
    expect(parseAntigravityHubFile('not json')).toBeNull();
    expect(parseAntigravityHubFile(JSON.stringify({ pid: 1 }))).toBeNull();
  });
});

describe('Connect streaming envelopes (5-byte framing)', () => {
  it('round-trips split/coalesced envelopes and end-stream trailers', () => {
    const a = encodeConnectEnvelope({ hello: 'world' });
    const b = encodeConnectEnvelope({ error: { code: 'unknown' } }, true);
    const dec = new ConnectEnvelopeDecoder();
    const joined = Buffer.concat([a, b]);
    const frames = [...dec.push(joined.subarray(0, 7)), ...dec.push(joined.subarray(7))];
    expect(frames).toEqual([
      { endStream: false, body: '{"hello":"world"}' },
      { endStream: true, body: '{"error":{"code":"unknown"}}' },
    ]);
  });
});

describe('Connect envelope decoder on large chunked frames', () => {
  it('decodes a multi-MB frame split into small socket chunks in linear time', () => {
    const big = { payload: 'x'.repeat(16 * 1024 * 1024), status: 'CASCADE_RUN_STATUS_IDLE' };
    const wire = Buffer.concat([encodeConnectEnvelope(big), encodeConnectEnvelope({ tail: 1 }, true)]);
    const dec = new ConnectEnvelopeDecoder();
    const frames = [];
    const t0 = performance.now();
    for (let i = 0; i < wire.length; i += 16 * 1024) frames.push(...dec.push(wire.subarray(i, i + 16 * 1024)));
    const ms = performance.now() - t0;
    expect(frames.map((f) => f.endStream)).toEqual([false, true]);
    expect(frames[0].body.length).toBe(JSON.stringify(big).length);
    expect(frames[1].body).toBe('{"tail":1}');
    // The old re-concat-per-chunk decoder took several seconds here.
    expect(ms).toBeLessThan(1500);
  });

  it('reads agent-state signals from raw bytes exactly like the string regexes', () => {
    const samples = [
      '{"status":"CASCADE_RUN_STATUS_RUNNING","x":{"lastStepIdx": 42}}',
      '{"lastStepIdx":7,"status":"CASCADE_RUN_STATUS_IDLE"}',
      '{"status":"CASCADE_RUN_STATUS_","status":"CASCADE_RUN_STATUS_DONE_OK"}',
      '{"status":"CASCADE_RUN_STATUS_abc","lastStepIdx":"x","lastStepIdx":\n 3}',
      '{"t":"héllo ✓","status":"CASCADE_RUN_STATUS_WAITING"}',
      '{"nothing":true}',
      '',
    ];
    for (const s of samples) {
      expect(extractAgentStateSignalsFromBuffer(Buffer.from(s))).toEqual(extractAgentStateSignals(s));
    }
  });

  it('handles a header split across chunks', () => {
    const wire = encodeConnectEnvelope({ a: 1 });
    const dec = new ConnectEnvelopeDecoder();
    const out = [];
    for (let i = 0; i < wire.length; i++) out.push(...dec.push(wire.subarray(i, i + 1)));
    expect(out).toEqual([{ endStream: false, body: '{"a":1}' }]);
  });
});

describe('LS request builders (shapes verified against the live hub LS)', () => {
  it('StartCascade needs only cascadeId + CASCADE_CLIENT source', () => {
    expect(buildStartCascadeRequest('cid-1')).toEqual({ cascadeId: 'cid-1', source: 1 });
  });

  it('SendUserCascadeMessage carries text items, media, and plan model', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-media-'));
    const img = path.join(dir, 'x.png');
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e]));
    const req = buildSendUserCascadeMessageRequest({
      cascadeId: 'cid-1',
      text: 'look',
      planModel: 'MODEL_PLACEHOLDER_M527',
      attachments: [{ id: 'a', name: 'x.png', path: img, mimeType: 'image/png' }],
    });
    expect(req.items).toEqual([{ text: 'look' }]);
    expect(req.cascadeConfig).toEqual({ plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M527' } });
    expect(req.media).toEqual([
      { mediaId: 'x.png', mimeType: 'image/png', inlineData: Buffer.from([0x89, 0x50, 0x4e]).toString('base64') },
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('AgentStateSignalGate (CPU-safe stream gating)', () => {
  const frame = (status: string, step: number) =>
    `{"update":{"status":"${status}","executorMetadata":{"lastStepIdx":${step}},"big":"${'x'.repeat(5000)}"}}`;

  it('extracts status + lastStepIdx without a full JSON parse', () => {
    expect(extractAgentStateSignals(frame('CASCADE_RUN_STATUS_RUNNING', 7))).toEqual({
      status: 'CASCADE_RUN_STATUS_RUNNING',
      lastStepIdx: 7,
    });
    expect(extractAgentStateSignals('not json')).toEqual({ status: null, lastStepIdx: null });
  });

  it('notifies only on signal change and never faster than the interval', () => {
    const gate = new AgentStateSignalGate(1000);
    expect(gate.offer(frame('CASCADE_RUN_STATUS_IDLE', 3), 0)).toBe(true); // first
    expect(gate.offer(frame('CASCADE_RUN_STATUS_IDLE', 3), 100)).toBe(false); // unchanged
    expect(gate.offer(frame('CASCADE_RUN_STATUS_RUNNING', 4), 200)).toBe(false); // changed but throttled
    expect(gate.hasPending()).toBe(true);
    expect(gate.offer(frame('CASCADE_RUN_STATUS_RUNNING', 4), 1100)).toBe(true); // trailing window opens
    expect(gate.hasPending()).toBe(false);
    // A 270KB snapshot flood at 10ms intervals yields at most 1 notify/sec.
    let notifies = 0;
    for (let t = 1200; t < 1200 + 5000; t += 10) {
      if (gate.offer(frame('CASCADE_RUN_STATUS_RUNNING', 4 + Math.floor(t / 100)), t)) notifies++;
    }
    expect(notifies).toBeLessThanOrEqual(6);
  });
});

describe('pickPlanModelEnum (GetAvailableModels slug -> enum)', () => {
  const models = {
    response: {
      models: {
        'gemini-4-hydrogen-low': { model: 'MODEL_PLACEHOLDER_M527', recommended: true },
        'gemini-4-neon-high': { model: 'MODEL_PLACEHOLDER_M900', recommended: true },
        'claude-opus-5-5-high': { model: 'MODEL_PLACEHOLDER_M402', recommended: true },
      },
    },
  };
  it('honors explicit model slugs strictly without silently switching model families', () => {
    expect(pickPlanModelEnum(models, 'claude-opus-5-5-high')).toBe('MODEL_PLACEHOLDER_M402');
    expect(pickPlanModelEnum(models, 'gemini-4-neon-high')).toBe('MODEL_PLACEHOLDER_M900');
    // Bare family stem matches its own family's default effort variant
    expect(pickPlanModelEnum(models, 'gemini-4-neon')).toBe('MODEL_PLACEHOLDER_M900');
    // Unknown explicit slug MUST return null rather than silently running Claude
    expect(pickPlanModelEnum(models, 'nonexistent-model')).toBeNull();
    // Omitted slug prefers native Gemini over third-party models
    expect(pickPlanModelEnum(models, undefined)).toBe('MODEL_PLACEHOLDER_M900');
    expect(pickPlanModelEnum({}, 'x')).toBeNull();
  });
});

describe('retryOnAntigravityExecutorBusy', () => {
  it('retries transient "executor has not processed the previous input yet" errors and resolves once ready', async () => {
    const busyErr = new Error(
      'Antigravity LS SendUserCascadeMessage failed: executor has not processed the previous input yet (error ID: abc)'
    );
    expect(isAntigravityExecutorBusyError(busyErr)).toBe(true);
    expect(isAntigravityExecutorBusyError(new Error('network timeout'))).toBe(false);

    let attempts = 0;
    const sleeps: number[] = [];
    const result = await retryOnAntigravityExecutorBusy(
      async () => {
        attempts += 1;
        if (attempts < 3) throw busyErr;
        return 'ok';
      },
      [10, 20, 30],
      async (ms) => {
        sleeps.push(ms);
      }
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it('does not retry unrelated errors', async () => {
    let attempts = 0;
    await expect(
      retryOnAntigravityExecutorBusy(
        async () => {
          attempts += 1;
          throw new Error('permission denied');
        },
        [10, 20],
        async () => {}
      )
    ).rejects.toThrow('permission denied');
    expect(attempts).toBe(1);
  });
});

describe('Antigravity explicit model routing guard', () => {
  it('rewrites "pro" alias and omitted createSession models to explicit gemini-4-neon-high', () => {
    expect(resolveAgyExplicitModel('pro')).toBe(DEFAULT_AGY_EXPLICIT_MODEL);
    expect(resolveAgyExplicitModel('  PRO ')).toBe(DEFAULT_AGY_EXPLICIT_MODEL);
    expect(resolveAgyExplicitModel(undefined, { requireExplicit: true })).toBe(DEFAULT_AGY_EXPLICIT_MODEL);
    expect(resolveAgyExplicitModel('   ', { requireExplicit: true })).toBe(DEFAULT_AGY_EXPLICIT_MODEL);
    expect(resolveAgyExplicitModel(undefined)).toBeUndefined();
    expect(resolveAgyExplicitModel('gemini-4-neon-medium')).toBe('gemini-4-neon-medium');
    expect(resolveAgyExplicitModel('claude-opus-5-5-high')).toBe('claude-opus-5-5-high');
  });

  it('maps "pro" slug in hub LS pickPlanModelEnum directly to gemini-4-neon-high', () => {
    const resp = {
      response: {
        models: {
          'gemini-helium-xhigh': { model: 'MODEL_HELIUM_XHIGH', recommended: true },
          'gemini-4-neon-high': { model: 'MODEL_PLACEHOLDER_M532', recommended: true },
        },
      },
    };
    expect(pickPlanModelEnum(resp, 'pro')).toBe('MODEL_PLACEHOLDER_M532');
    expect(pickPlanModelEnum(resp, 'PRO')).toBe('MODEL_PLACEHOLDER_M532');
  });
});

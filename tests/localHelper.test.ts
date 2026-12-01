import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_HELPER_MODEL_ID,
  LOCAL_HELPER_MODEL_CATALOG,
  LocalHelperService,
  clipHelperPrompt,
} from '../src/main/services/localHelper';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shhelper-'));

describe('LOCAL_HELPER_MODEL_CATALOG', () => {
  it('exposes the verified LFM2.5-350M-SH-v11-Q8_0 GGUF metadata', () => {
    const entry = LOCAL_HELPER_MODEL_CATALOG.find((m) => m.id === DEFAULT_LOCAL_HELPER_MODEL_ID);
    expect(entry).toBeDefined();
    expect(entry?.id).toBe('lfm2.5-350m-sh-v11-q8_0');
    expect(entry?.filename).toBe('lfm2.5-350m-superharness-Q8_0.gguf');
    expect(entry?.downloadUrl).toBe(
      'https://huggingface.co/thelaggingway/superharness-lfm2.5-350m-gguf/resolve/main/lfm2.5-350m-superharness-Q8_0.gguf'
    );
    expect(entry?.sizeBytes).toBe(379_220_000);
    expect(entry?.sha256).toBe('15f9247003033f54a7e562e9d075a80d41b7aeb0f0d4b3571cadaa4b5278274d');
  });
});

describe('clipHelperPrompt', () => {
  it('leaves prompts within the budget untouched', () => {
    const prompt = 'short prompt content';
    expect(clipHelperPrompt(prompt, 100)).toBe(prompt);
  });

  it('truncates long prompts to <= maxChars while keeping the newest tail', () => {
    const prefix = 'OLD_'.repeat(4000);
    const tail = 'NEWEST_TAIL_MARKER';
    const clipped = clipHelperPrompt(prefix + tail, 12_000);
    expect(clipped.length).toBeLessThanOrEqual(12_000);
    expect(clipped.startsWith('…')).toBe(true);
    expect(clipped.endsWith(tail)).toBe(true);
  });
});

describe('LocalHelperService', () => {
  it('starts in stopped state with undownloaded catalog model', async () => {
    const svc = new LocalHelperService(tmpDir());
    const state = await svc.getState();
    expect(state.phase).toBe('stopped');
    expect(state.models).toHaveLength(1);
    expect(state.models[0].id).toBe('lfm2.5-350m-sh-v11-q8_0');
    expect(state.models[0].downloaded).toBe(false);
  });

  it('returns an error when start() is called without the model downloaded', async () => {
    const svc = new LocalHelperService(tmpDir());
    const res = await svc.start();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not downloaded/i);
    const state = await svc.getState();
    expect(state.phase).toBe('error');
  });

  it('fails safe to CONFIRM from evaluateSafety() when the sidecar cannot run', async () => {
    const svc = new LocalHelperService(tmpDir());
    const verdict = await svc.evaluateSafety('rm -rf /tmp/example');
    expect(verdict.decision).toBe('CONFIRM');
    expect(verdict.reason.length).toBeGreaterThan(0);
  });
});

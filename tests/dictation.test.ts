import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  audioExtensionFor,
  checkDictationServer,
  DictationError,
  mergeDictationSettings,
  normalizeDictationBaseUrl,
  readYapYapConfig,
  transcribeAudio,
} from '../src/main/services/dictation';
import { redactStateForClients } from '../src/main/services/controlServer';
import {
  buildHardwareProfile,
  LocalDictationService,
  recommendedModelForHardware,
  resolveBackend,
} from '../src/main/services/localDictation';
import {
  formatModelBytes,
  parseModelDisplay,
} from '../src/renderer/components/DictationSettingsPane';
import type { SuperHarnessState } from '../src/shared/types';

interface Captured {
  method?: string;
  url?: string;
  auth?: string;
  body: string;
}

let server: http.Server | null = null;

async function fakeServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ base: string; captured: Captured[] }> {
  const captured: Captured[] = [];
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('latin1');
    captured.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    handler(req, body, res);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return { base: `http://127.0.0.1:${addr.port}`, captured };
}

afterEach(() => {
  server?.close();
  server = null;
});

describe('dictation settings helpers', () => {
  it('normalizes pasted base URLs', () => {
    expect(normalizeDictationBaseUrl(' http://h:8122/ ')).toBe('http://h:8122');
    expect(normalizeDictationBaseUrl('http://h:8122/v1')).toBe('http://h:8122');
    expect(normalizeDictationBaseUrl('http://h:8122/v1/audio/transcriptions')).toBe('http://h:8122');
    expect(normalizeDictationBaseUrl(undefined)).toBe('');
  });

  it('maps content types to upload extensions', () => {
    expect(audioExtensionFor('audio/webm;codecs=opus')).toBe('webm');
    expect(audioExtensionFor('audio/aac')).toBe('aac');
    expect(audioExtensionFor('audio/mp4')).toBe('m4a');
    expect(audioExtensionFor('audio/ogg')).toBe('ogg');
    expect(audioExtensionFor('audio/wav')).toBe('wav');
    expect(audioExtensionFor('')).toBe('wav');
  });

  it('reads the [server] section of a YapYap config for the one-time prefill', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-yap-'));
    fs.mkdirSync(path.join(home, '.config', 'yapyap'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.config', 'yapyap', 'config.toml'),
      '[client]\nurl = "http://wrong"\n\n[server]\n# comment\nurl = "http://10.0.0.2:8122/"\ntoken = "abc"\n'
    );
    expect(readYapYapConfig(home)).toEqual({ baseUrl: 'http://10.0.0.2:8122', apiKey: 'abc' });
    expect(readYapYapConfig(path.join(home, 'missing'))).toBeNull();
  });
});

describe('checkDictationServer', () => {
  it('reports not configured without a base URL', async () => {
    expect(await checkDictationServer({ baseUrl: '' })).toEqual({ ok: true, configured: false, healthy: false });
    expect(await checkDictationServer(undefined)).toMatchObject({ configured: false });
  });

  it('is healthy when /v1/models answers with the key, and reports the first model', async () => {
    const { base, captured } = await fakeServer((_req, _b, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'whisper-1' }] }));
    });
    const st = await checkDictationServer({ baseUrl: base, apiKey: 'k1' });
    expect(st).toEqual({ ok: true, configured: true, healthy: true, model: 'whisper-1' });
    expect(captured[0]).toMatchObject({ url: '/v1/models', auth: 'Bearer k1' });
  });

  it('reports a rejected key', async () => {
    const { base } = await fakeServer((_req, _b, res) => {
      res.statusCode = 401;
      res.end('{}');
    });
    const st = await checkDictationServer({ baseUrl: base, apiKey: 'bad' });
    expect(st.healthy).toBe(false);
    expect(st.error).toMatch(/401/);
  });

  it('falls back to /health for servers without a models endpoint', async () => {
    const { base } = await fakeServer((req, _b, res) => {
      if (req.url === '/health') {
        res.end(JSON.stringify({ status: 'ok', model: 'tiny' }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    expect(await checkDictationServer({ baseUrl: base })).toMatchObject({ healthy: true, model: 'tiny' });
  });

  it('reports an unreachable server', async () => {
    const st = await checkDictationServer({ baseUrl: 'http://127.0.0.1:1' }, 1500);
    expect(st).toMatchObject({ configured: true, healthy: false });
    expect(st.error).toBeTruthy();
  });
});

describe('transcribeAudio', () => {
  it('posts multipart audio with model, language and Bearer key and returns the text', async () => {
    const { base, captured } = await fakeServer((_req, _b, res) => {
      res.end(JSON.stringify({ text: '  hello world ' }));
    });
    const res = await transcribeAudio(
      { baseUrl: base, apiKey: 'k2', model: 'm1', language: 'en' },
      Buffer.from('RIFFxxxx'),
      'audio/webm;codecs=opus'
    );
    expect(res.text).toBe('hello world');
    expect(captured[0].url).toBe('/v1/audio/transcriptions');
    expect(captured[0].auth).toBe('Bearer k2');
    expect(captured[0].body).toContain('filename="dictation.webm"');
    expect(captured[0].body).toMatch(/name="model"\r\n\r\nm1/);
    expect(captured[0].body).toMatch(/name="language"\r\n\r\nen/);
    expect(captured[0].body).toMatch(/name="response_format"\r\n\r\njson/);
  });

  it('throws 503 when not configured and 502 on upstream errors', async () => {
    await expect(transcribeAudio({ baseUrl: '' }, Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({
      statusCode: 503,
    });
    const { base } = await fakeServer((_req, _b, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    const err = await transcribeAudio({ baseUrl: base }, Buffer.from('x'), 'audio/wav').catch((e) => e);
    expect(err).toBeInstanceOf(DictationError);
    expect(err.statusCode).toBe(502);
  });
});

describe('redactStateForClients', () => {
  it('drops the legacy mobile token and the dictation API key', () => {
    const state = {
      settings: {
        mobileApi: { enabled: true, bindHost: '0.0.0.0', port: 47890, token: 'secret' },
        dictation: { baseUrl: 'http://h', apiKey: 'key' },
      },
    } as unknown as SuperHarnessState;
    const out = redactStateForClients(state);
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(JSON.stringify(out)).not.toContain('"key"');
    expect(out.settings.dictation).toEqual({ baseUrl: 'http://h', hasApiKey: true });
    // The original object is untouched (the main process still needs the full state).
    expect(state.settings.mobileApi?.token).toBe('secret');
  });

  it('drops paired-device token hashes and never echoes a stale hasApiKey', () => {
    const state = {
      settings: {
        mobileApi: {
          enabled: true,
          bindHost: '0.0.0.0',
          port: 47890,
          token: 'legacy-secret',
          pairedDevices: [{ id: 'd1', name: 'Phone', tokenHash: 'abc123hash', createdAt: 1 }],
        },
        dictation: { baseUrl: 'http://h', hasApiKey: true },
      },
    } as unknown as SuperHarnessState;
    const out = redactStateForClients(state);
    expect(JSON.stringify(out)).not.toContain('abc123hash');
    expect(JSON.stringify(out)).not.toContain('legacy-secret');
    expect(out.settings.mobileApi?.pairedDevices).toEqual([{ id: 'd1', name: 'Phone', createdAt: 1 }]);
    // No apiKey saved: hasApiKey must not survive from the input.
    expect(out.settings.dictation).toEqual({ baseUrl: 'http://h' });
  });

  it('is applied to every state the desktop renderer and web mode receive', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    expect(main).toContain(`broadcastToRenderer('sh:state-changed', redactStateForClients(state))`);
    expect(main).toContain('state: redactStateForClients(store.getState())');
    expect(main).toContain('return redactStateForClients(store.clearMasterMessages())');
    // sh:organize and sh:update-settings both return the redacted next state.
    expect(main.match(/return redactStateForClients\(next\)/g)?.length).toBe(2);
    expect(main).not.toMatch(/broadcastToRenderer\('sh:state-changed', state\)/);
  });
});

describe('ConfigStore dictation API key without renderer access', () => {
  it('limits the key used for a draft test to the saved server', () => {
    const saved = { baseUrl: 'https://a.example', apiKey: 'k1' };
    expect(mergeDictationSettings(saved, { baseUrl: 'https://a.example/v1/' }).apiKey).toBe('k1');
    expect(mergeDictationSettings(saved, { baseUrl: 'http://a.example' }).apiKey).toBeUndefined();
    expect(mergeDictationSettings(saved, { baseUrl: 'https://b.example', apiKey: 'new' }).apiKey).toBe('new');
  });

  it('keeps the saved key on patches that omit it, ignores hasApiKey, and clears on empty string', async () => {
    const { vi } = await import('vitest');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-home-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      vi.resetModules();
      const { ConfigStore } = await import('../src/main/store/configStore');
      const store = new ConfigStore();
      store.updateSettings({ dictation: { baseUrl: 'http://a', apiKey: 'k1' } });
      // A renderer can edit other fields without the key.
      const seen = redactStateForClients(store.getState()).settings.dictation!;
      expect(seen).toEqual({ baseUrl: 'http://a', hasApiKey: true });
      store.updateSettings({ dictation: { ...seen, language: 'en' } });
      expect(store.getState().settings.dictation).toEqual({ baseUrl: 'http://a', language: 'en', apiKey: 'k1' });
      store.updateSettings({ dictation: { ...seen, baseUrl: 'http://b' } });
      expect(store.getState().settings.dictation?.apiKey).toBeUndefined();
      store.updateSettings({ dictation: { ...seen, apiKey: 'replacement' } });
      const saved = JSON.parse(fs.readFileSync(path.join(home, '.config', 'super-harness', 'state.json'), 'utf8'));
      expect(saved.settings.dictation.hasApiKey).toBeUndefined();
      store.updateSettings({ dictation: { ...seen, apiKey: '' } });
      expect(store.getState().settings.dictation?.apiKey).toBe('');
      expect(redactStateForClients(store.getState()).settings.dictation?.hasApiKey).toBeUndefined();
    } finally {
      process.env.HOME = prevHome;
      vi.resetModules();
    }
  });
});

describe('ConfigStore dictation prefill', () => {
  it('copies the YapYap server into settings.dictation once and keeps an emptied setting', async () => {
    const { vi } = await import('vitest');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-home-'));
    fs.mkdirSync(path.join(home, '.config', 'yapyap'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.config', 'yapyap', 'config.toml'),
      '[server]\nurl = "http://10.0.0.3:8122"\ntoken = "tok"\n'
    );
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      vi.resetModules();
      const { ConfigStore } = await import('../src/main/store/configStore');
      const store = new ConfigStore();
      expect(store.getState().settings.dictation).toEqual({ baseUrl: 'http://10.0.0.3:8122', apiKey: 'tok' });
      const saved = JSON.parse(fs.readFileSync(path.join(home, '.config', 'super-harness', 'state.json'), 'utf8'));
      expect(saved.settings.dictation.baseUrl).toBe('http://10.0.0.3:8122');

      store.updateSettings({ dictation: { baseUrl: '' } });
      expect(store.getState().settings.dictation?.apiKey).toBeUndefined();
      vi.resetModules();
      const again = new (await import('../src/main/store/configStore')).ConfigStore();
      expect(again.getState().settings.dictation?.baseUrl).toBe('');
    } finally {
      process.env.HOME = prevHome;
      vi.resetModules();
    }
  });
});

describe('local built-in dictation service', () => {
  it('recommends GPU vs CPU backends and models accurately across hardware profiles', () => {
    const nvidia = buildHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      cpuCores: 24,
      nvidiaGpu: { name: 'NVIDIA GeForce RTX 5090', vramMb: 32607 },
      hasVulkan: true,
      hasFfmpeg: true,
    });
    expect(nvidia.hasGpu).toBe(true);
    expect(nvidia.recommendedBackend).toBe('cuda');
    expect(nvidia.availableBackends).toEqual(['cuda', 'vulkan', 'cpu']);
    expect(nvidia.recommendedModelId).toBe('large-v3-turbo');
    expect(resolveBackend('auto', nvidia)).toBe('cuda');
    expect(resolveBackend('vulkan', nvidia)).toBe('vulkan');
    expect(resolveBackend('cpu', nvidia)).toBe('cpu');

    const apple = buildHardwareProfile({
      platform: 'darwin',
      arch: 'arm64',
      cpuCores: 10,
      appleChipName: 'Apple M1 Max',
      hasVulkan: false,
      hasFfmpeg: true,
    });
    expect(apple.hasGpu).toBe(true);
    expect(apple.recommendedBackend).toBe('metal');
    expect(apple.recommendedModelId).toBe('large-v3-turbo');

    const intelOrAmd = buildHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      cpuCores: 16,
      gpuName: 'Intel Arc Graphics',
      hasVulkan: true,
      hasFfmpeg: true,
    });
    expect(intelOrAmd.hasGpu).toBe(true);
    expect(intelOrAmd.recommendedBackend).toBe('vulkan');
    expect(intelOrAmd.recommendedModelId).toBe('large-v3-turbo-q8_0');

    const winNvidia = buildHardwareProfile({
      platform: 'win32',
      arch: 'x64',
      cpuCores: 16,
      nvidiaGpu: { name: 'NVIDIA GeForce RTX 4080', vramMb: 16384 },
      hasVulkan: true,
      hasFfmpeg: false,
    });
    expect(winNvidia.recommendedBackend).toBe('vulkan');
    expect(winNvidia.recommendedModelId).toBe('large-v3-turbo');

    const cpuOnly = buildHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      cpuCores: 8,
      hasVulkan: false,
      hasFfmpeg: false,
    });
    expect(cpuOnly.hasGpu).toBe(false);
    expect(cpuOnly.recommendedBackend).toBe('cpu');
    expect(cpuOnly.recommendedModelId).toBe('small-q8_0');
    expect(resolveBackend('cuda', cpuOnly)).toBe('cpu');
    expect(recommendedModelForHardware('cpu', false)).toBe('small-q8_0');
  });

  it('reports clear local-mode errors when stopped and resolves external settings untouched', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-local-dict-'));
    try {
      const svc = new LocalDictationService(dir);
      const ext = { mode: 'external' as const, baseUrl: 'http://10.0.0.5:8122', apiKey: 'secret' };
      expect(svc.resolveEffectiveSettings(ext)).toEqual(ext);

      const stoppedLocal = svc.resolveEffectiveSettings({ mode: 'local', baseUrl: 'http://ignored' });
      expect(stoppedLocal?.baseUrl).toBe('');
      const status = await checkDictationServer(stoppedLocal);
      expect(status.configured).toBe(true);
      expect(status.healthy).toBe(false);
      expect(status.error).toMatch(/Built-in dictation server is stopped/i);

      await expect(transcribeAudio(stoppedLocal, Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({
        statusCode: 503,
      });

      const state = await svc.getState();
      expect(state.phase).toBe('stopped');
      expect(state.models.length).toBeGreaterThanOrEqual(4);
      expect(state.models.every((m) => !m.downloaded)).toBe(true);

      // Simulate a downloaded model file (>1MB) and verify detection + delete
      const small = state.models.find((m) => m.id === 'base-q8_0')!;
      fs.mkdirSync(svc.modelsDir, { recursive: true });
      fs.writeFileSync(path.join(svc.modelsDir, 'ggml-base-q8_0.bin'), Buffer.alloc(1_100_000));
      const afterDl = await svc.getState();
      expect(afterDl.models.find((m) => m.id === small.id)?.downloaded).toBe(true);

      const delRes = await svc.deleteModel(small.id);
      expect(delRes.ok).toBe(true);
      const afterDel = await svc.getState();
      expect(afterDel.models.find((m) => m.id === small.id)?.downloaded).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dictation model display helpers', () => {
  it('extracts model name, quant type, and formatted size from catalog labels', () => {
    expect(
      parseModelDisplay({
        id: 'large-v3-turbo',
        label: 'Whisper Large v3 Turbo (FP16)',
        sizeBytes: 1_620_000_000,
      })
    ).toEqual({
      name: 'Whisper Large v3 Turbo',
      quant: 'FP16',
      sizeLabel: '1.62 GB',
    });

    expect(
      parseModelDisplay({
        id: 'large-v3-turbo-q5_0',
        label: 'Whisper Large v3 Turbo (Q5)',
        sizeBytes: 574_000_000,
      })
    ).toEqual({
      name: 'Whisper Large v3 Turbo',
      quant: 'Q5',
      sizeLabel: '574 MB',
    });

    expect(
      parseModelDisplay({
        id: 'custom',
        label: 'Custom Whisper',
        sizeBytes: 82_000_000,
        downloadedBytes: 85_000_000,
      })
    ).toEqual({
      name: 'Custom Whisper',
      quant: null,
      sizeLabel: '85 MB',
    });

    expect(formatModelBytes(512_000)).toBe('512 KB');
  });
});

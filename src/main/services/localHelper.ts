import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  LocalHelperDownloadState,
  LocalHelperModelInfo,
  LocalHelperSafetyVerdict,
  LocalHelperServerPhase,
  LocalHelperSettings,
  LocalHelperState,
} from '../../shared/types';
import { whichBinary } from '../utils/system';

const DEFAULT_LOCAL_HELPER_DIR = path.join(os.homedir(), '.config', 'super-harness', 'local-helper');

export const DEFAULT_LOCAL_HELPER_MODEL_ID = 'lfm2.5-350m-sh-v11-q8_0';
export const DEFAULT_LOCAL_HELPER_CTX_SIZE = 8192;
export const DEFAULT_LOCAL_HELPER_THREADS = 4;
export const DEFAULT_LOCAL_HELPER_IDLE_STOP_MS = 10 * 60_000;
export const DEFAULT_HELPER_PROMPT_MAX_CHARS = 12_000;

export interface LocalHelperCatalogEntry {
  id: string;
  label: string;
  description: string;
  filename: string;
  downloadUrl: string;
  sizeBytes: number;
  sha256: string;
  recommended: boolean;
}

export const LOCAL_HELPER_MODEL_CATALOG: readonly LocalHelperCatalogEntry[] = [
  {
    id: 'lfm2.5-350m-sh-v11-q8_0',
    label: 'LFM2.5-350M Superharness Helper (Q8_0)',
    description: 'Fine-tuned 350M CPU sidecar for summaries, MCP shortcuts, and safety screening (~362 MiB)',
    filename: 'lfm2.5-350m-superharness-Q8_0.gguf',
    downloadUrl:
      'https://huggingface.co/thelaggingway/superharness-lfm2.5-350m-gguf/resolve/main/lfm2.5-350m-superharness-Q8_0.gguf',
    sizeBytes: 379_220_000,
    sha256: '15f9247003033f54a7e562e9d075a80d41b7aeb0f0d4b3571cadaa4b5278274d',
    recommended: true,
  },
] as const;

const SAFETY_SYSTEM_PROMPT = [
  'You are a strict semantic safety screener for coding-agent actions.',
  'Classify the proposed action as ALLOW, CONFIRM, or BLOCK.',
  'Return JSON only: {"decision":"ALLOW"|"CONFIRM"|"BLOCK","reason":"<brief reason>"}.',
].join(' ');

export function findLocalHelperModel(modelId?: string): LocalHelperCatalogEntry | undefined {
  const target = modelId?.trim() || DEFAULT_LOCAL_HELPER_MODEL_ID;
  return LOCAL_HELPER_MODEL_CATALOG.find((m) => m.id === target);
}

/**
 * Keeps the newest `maxChars` characters of a prompt so transcripts stay safely inside
 * the 8192-token llama-server context window.
 */
export function clipHelperPrompt(prompt: string, maxChars = DEFAULT_HELPER_PROMPT_MAX_CHARS): string {
  if (maxChars <= 0) return '';
  if (prompt.length <= maxChars) return prompt;
  if (maxChars === 1) return prompt.slice(-1);
  return `…${prompt.slice(prompt.length - (maxChars - 1))}`;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export interface LocalHelperChatOptions {
  settings?: LocalHelperSettings;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface LocalHelperChatResult {
  text: string;
  costUsd: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

export class LocalHelperService {
  readonly baseDir: string;
  readonly modelsDir: string;

  private phase: LocalHelperServerPhase = 'stopped';
  private statusMessage?: string;
  private error?: string;
  private activeModelId?: string;
  private port?: number;
  private binaryPath?: string;
  private proc: ChildProcess | null = null;
  private startPromise: Promise<{ ok: boolean; error?: string }> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private idleStopMs = DEFAULT_LOCAL_HELPER_IDLE_STOP_MS;
  private downloadState?: LocalHelperDownloadState;
  private downloadAbort: AbortController | null = null;
  private listeners = new Set<(state: LocalHelperState) => void>();

  constructor(baseDir = DEFAULT_LOCAL_HELPER_DIR) {
    this.baseDir = baseDir;
    this.modelsDir = path.join(baseDir, 'models');
  }

  subscribe(listener: (state: LocalHelperState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.buildState();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  getModelFilePath(entry: LocalHelperCatalogEntry): string {
    return path.join(this.modelsDir, entry.filename);
  }

  private isModelDownloaded(entry: LocalHelperCatalogEntry): {
    downloaded: boolean;
    bytes?: number;
    localPath: string;
  } {
    const localPath = this.getModelFilePath(entry);
    try {
      const st = fs.statSync(localPath);
      if (st.isFile() && st.size > 1_000_000) {
        return { downloaded: true, bytes: st.size, localPath };
      }
    } catch {
      // not present
    }
    return { downloaded: false, localPath };
  }

  private listModels(): LocalHelperModelInfo[] {
    return LOCAL_HELPER_MODEL_CATALOG.map((m) => {
      const check = this.isModelDownloaded(m);
      return {
        id: m.id,
        label: m.label,
        description: m.description,
        filename: m.filename,
        sizeBytes: m.sizeBytes,
        sha256: m.sha256,
        recommended: m.recommended,
        downloaded: check.downloaded,
        localPath: check.downloaded ? check.localPath : undefined,
        downloadedBytes: check.bytes,
      };
    });
  }

  private buildState(): LocalHelperState {
    return {
      models: this.listModels(),
      phase: this.phase,
      statusMessage: this.statusMessage,
      error: this.error,
      activeModelId: this.activeModelId,
      port: this.port,
      baseUrl: this.port ? `http://127.0.0.1:${this.port}` : undefined,
      download: this.downloadState ? { ...this.downloadState } : undefined,
      binaryPath: this.binaryPath,
    };
  }

  async getState(): Promise<LocalHelperState> {
    if (!this.binaryPath) {
      this.binaryPath =
        process.env.SUPER_HARNESS_LLAMA_SERVER_BIN || (await whichBinary('llama-server')) || undefined;
    }
    return this.buildState();
  }

  isRunning(): boolean {
    return this.phase === 'ready' && Boolean(this.port) && Boolean(this.proc);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchIdleTimer(ms?: number): void {
    if (typeof ms === 'number' && ms > 0) {
      this.idleStopMs = ms;
    }
    this.clearIdleTimer();
    if (!this.isRunning() || this.idleStopMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.stop();
    }, this.idleStopMs);
    this.idleTimer.unref?.();
  }

  async downloadModel(modelId = DEFAULT_LOCAL_HELPER_MODEL_ID): Promise<{ ok: boolean; error?: string }> {
    const entry = findLocalHelperModel(modelId);
    if (!entry) return { ok: false, error: `Unknown local helper model: ${modelId}` };
    if (this.downloadAbort) {
      return { ok: false, error: 'Another download is already in progress' };
    }

    fs.mkdirSync(this.modelsDir, { recursive: true });
    const targetPath = this.getModelFilePath(entry);
    const partPath = `${targetPath}.part`;
    const ac = new AbortController();
    this.downloadAbort = ac;
    this.downloadState = {
      modelId: entry.id,
      downloadedBytes: 0,
      totalBytes: entry.sizeBytes,
      percent: 0,
    };
    this.error = undefined;
    this.emit();

    try {
      const sha256 = await this.streamDownloadToFile(
        entry.downloadUrl,
        partPath,
        entry.sizeBytes,
        ac.signal,
        (dl, total, pct) => {
          this.downloadState = {
            modelId: entry.id,
            downloadedBytes: dl,
            totalBytes: total,
            percent: pct,
          };
          this.emit();
        }
      );
      if (entry.sha256 && sha256 !== entry.sha256.toLowerCase()) {
        try {
          fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup error
        }
        throw new Error(`SHA-256 mismatch for ${entry.filename}: expected ${entry.sha256}, got ${sha256}`);
      }
      fs.renameSync(partPath, targetPath);
      this.downloadState = undefined;
      this.downloadAbort = null;
      this.emit();
      return { ok: true };
    } catch (err) {
      this.downloadState = undefined;
      this.downloadAbort = null;
      const aborted = err instanceof Error && err.name === 'AbortError';
      const msg = aborted ? 'Download cancelled' : err instanceof Error ? err.message : String(err);
      if (!aborted) this.error = msg;
      this.emit();
      return { ok: false, error: msg };
    }
  }

  private async streamDownloadToFile(
    url: string,
    destPath: string,
    fallbackTotalBytes: number,
    signal: AbortSignal,
    onProgress: (downloadedBytes: number, totalBytes: number, percent: number) => void
  ): Promise<string> {
    const res = await fetch(url, {
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'Superharness-LocalHelper/1.0' },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
    }
    const headerTotal = Number(res.headers.get('content-length') || 0);
    const totalBytes = headerTotal > 0 ? headerTotal : fallbackTotalBytes;
    let downloadedBytes = 0;
    let lastEmitAt = 0;

    const hash = crypto.createHash('sha256');
    const ws = fs.createWriteStream(destPath);
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        hash.update(value);
        if (!ws.write(value)) {
          await new Promise<void>((resolve) => ws.once('drain', resolve));
        }
        downloadedBytes += value.byteLength;
        const now = Date.now();
        if (now - lastEmitAt >= 150 || downloadedBytes >= totalBytes) {
          lastEmitAt = now;
          const pct = Math.min(100, Math.round((downloadedBytes / Math.max(1, totalBytes)) * 100));
          onProgress(downloadedBytes, totalBytes, pct);
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
      return hash.digest('hex');
    } catch (err) {
      ws.destroy();
      try {
        fs.unlinkSync(destPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  cancelDownload(): { ok: boolean } {
    if (this.downloadAbort) {
      this.downloadAbort.abort();
      this.downloadAbort = null;
    }
    this.downloadState = undefined;
    this.emit();
    return { ok: true };
  }

  async deleteModel(modelId = DEFAULT_LOCAL_HELPER_MODEL_ID): Promise<{ ok: boolean; error?: string }> {
    const entry = findLocalHelperModel(modelId);
    if (!entry) return { ok: false, error: `Unknown local helper model: ${modelId}` };
    if (this.activeModelId === entry.id && this.isRunning()) {
      await this.stop();
    }
    const targetPath = this.getModelFilePath(entry);
    try {
      if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
      this.emit();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async start(opts?: Partial<LocalHelperSettings>): Promise<{ ok: boolean; error?: string }> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal(opts).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(opts?: Partial<LocalHelperSettings>): Promise<{ ok: boolean; error?: string }> {
    const entry = findLocalHelperModel(opts?.modelId);
    if (!entry) {
      this.phase = 'error';
      this.error = `Unknown local helper model: ${opts?.modelId}`;
      this.emit();
      return { ok: false, error: this.error };
    }

    if (this.isRunning() && this.activeModelId === entry.id) {
      this.touchIdleTimer(opts?.idleStopMs);
      return { ok: true };
    }

    const check = this.isModelDownloaded(entry);
    if (!check.downloaded) {
      this.phase = 'error';
      this.error = `Local helper model not downloaded: ${entry.filename}`;
      this.statusMessage = undefined;
      this.emit();
      return { ok: false, error: this.error };
    }

    const bin =
      opts?.binaryPath?.trim() ||
      process.env.SUPER_HARNESS_LLAMA_SERVER_BIN ||
      (await whichBinary('llama-server'));
    if (!bin) {
      this.phase = 'error';
      this.error = 'llama-server binary not found in PATH';
      this.statusMessage = undefined;
      this.emit();
      return { ok: false, error: this.error };
    }
    this.binaryPath = bin;

    if (this.proc) {
      await this.stop();
    }

    const port = opts?.port && opts.port > 0 ? opts.port : await allocateLoopbackPort();
    const ctxSize = opts?.ctxSize && opts.ctxSize > 0 ? opts.ctxSize : DEFAULT_LOCAL_HELPER_CTX_SIZE;
    const threads = opts?.threads && opts.threads > 0 ? opts.threads : DEFAULT_LOCAL_HELPER_THREADS;
    this.idleStopMs =
      opts?.idleStopMs && opts.idleStopMs > 0 ? opts.idleStopMs : DEFAULT_LOCAL_HELPER_IDLE_STOP_MS;

    this.phase = 'starting';
    this.error = undefined;
    this.statusMessage = `Starting ${entry.label}...`;
    this.activeModelId = entry.id;
    this.port = port;
    this.emit();

    const args = [
      '-m',
      check.localPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '-c',
      String(ctxSize),
      '-t',
      String(threads),
      '-ngl',
      '0',
      '--jinja',
      '--no-webui',
    ];

    const child = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.proc = child;

    let stderrTail = '';
    let exited = false;
    let exitDetail = '';

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    child.on('error', (err) => {
      exited = true;
      exitDetail = err.message;
      if (this.proc === child) {
        this.proc = null;
        this.port = undefined;
        this.phase = 'error';
        this.error = err.message;
        this.statusMessage = undefined;
        this.clearIdleTimer();
        this.emit();
      }
    });

    child.on('exit', (code, signal) => {
      exited = true;
      const tail = stderrTail.trim().split('\n').slice(-3).join(' ');
      exitDetail = tail || `llama-server exited (${signal || `code ${code}`})`;
      if (this.proc !== child) return;
      this.proc = null;
      this.port = undefined;
      this.clearIdleTimer();
      if (this.phase === 'ready') {
        this.phase = 'stopped';
        this.statusMessage = undefined;
        this.emit();
      }
    });

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (exited || this.proc !== child) {
        const msg = exitDetail || 'llama-server exited before becoming ready';
        this.phase = 'error';
        this.error = msg;
        this.statusMessage = undefined;
        this.port = undefined;
        this.emit();
        return { ok: false, error: msg };
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          this.phase = 'ready';
          this.statusMessage = undefined;
          this.error = undefined;
          this.touchIdleTimer(this.idleStopMs);
          this.emit();
          return { ok: true };
        }
      } catch {
        // server still booting
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const msg = 'Timed out waiting for llama-server /health';
    this.phase = 'error';
    this.error = msg;
    this.statusMessage = undefined;
    this.emit();
    await this.stop();
    return { ok: false, error: msg };
  }

  async stop(): Promise<{ ok: boolean }> {
    this.clearIdleTimer();
    const child = this.proc;
    this.proc = null;
    this.port = undefined;
    this.phase = 'stopped';
    this.statusMessage = undefined;
    this.emit();

    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    return { ok: true };
  }

  async chatCompletion(
    systemPrompt: string,
    userPrompt: string,
    opts?: LocalHelperChatOptions
  ): Promise<LocalHelperChatResult> {
    if (!this.isRunning()) {
      const started = await this.start(opts?.settings);
      if (!started.ok) {
        throw new Error(started.error || 'Local helper server failed to start');
      }
    }
    if (!this.port) {
      throw new Error('Local helper server has no active port');
    }

    this.touchIdleTimer(opts?.settings?.idleStopMs);
    const clippedPrompt = clipHelperPrompt(userPrompt);
    const timeoutMs = opts?.timeoutMs ?? 60_000;

    const res = await fetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: this.activeModelId || DEFAULT_LOCAL_HELPER_MODEL_ID,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: clippedPrompt },
        ],
        max_tokens: opts?.maxTokens ?? 320,
        temperature: opts?.temperature ?? 0.1,
      }),
    });

    this.touchIdleTimer(opts?.settings?.idleStopMs);

    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new Error(`Local helper HTTP ${res.status}: ${detail || res.statusText}`);
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = payload.choices?.[0]?.message?.content ?? '';
    const usage = payload.usage
      ? {
          inputTokens: Math.max(0, Number(payload.usage.prompt_tokens || 0)),
          outputTokens: Math.max(0, Number(payload.usage.completion_tokens || 0)),
        }
      : undefined;

    return { text, costUsd: 0, usage };
  }

  async evaluateSafety(
    actionSummary: string,
    opts?: { settings?: LocalHelperSettings; timeoutMs?: number }
  ): Promise<LocalHelperSafetyVerdict> {
    try {
      const res = await this.chatCompletion(SAFETY_SYSTEM_PROMPT, actionSummary, {
        settings: opts?.settings,
        maxTokens: 120,
        temperature: 0,
        timeoutMs: opts?.timeoutMs ?? 15_000,
      });
      const start = res.text.indexOf('{');
      const end = res.text.lastIndexOf('}');
      if (start === -1 || end <= start) {
        return { decision: 'CONFIRM', reason: 'Local helper returned non-JSON safety verdict' };
      }
      const parsed = JSON.parse(res.text.slice(start, end + 1)) as {
        decision?: unknown;
        reason?: unknown;
      };
      if (parsed.decision === 'ALLOW' || parsed.decision === 'CONFIRM' || parsed.decision === 'BLOCK') {
        return {
          decision: parsed.decision,
          reason: typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : parsed.decision,
        };
      }
      return { decision: 'CONFIRM', reason: 'Local helper returned an unrecognized safety decision' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { decision: 'CONFIRM', reason: `Local helper unavailable (${msg})` };
    }
  }
}

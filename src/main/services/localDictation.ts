import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  DictationSettings,
  LocalDictationBackend,
  LocalDictationDownloadState,
  LocalDictationHardware,
  LocalDictationModelInfo,
  LocalDictationResolvedBackend,
  LocalDictationServerPhase,
  LocalDictationSettings,
  LocalDictationState,
} from '../../shared/types';
import { whichBinary } from '../utils/system';

const DEFAULT_DICTATION_DIR = path.join(os.homedir(), '.config', 'super-harness', 'dictation');

const execFileAsync = promisify(execFile);

export interface ModelCatalogEntry {
  id: string;
  label: string;
  description: string;
  engine: 'whispercpp' | 'openvino';
  /** Filename for ggml single-file downloads (whisper.cpp). */
  filename?: string;
  /** Direct download URL for ggml models. */
  downloadUrl?: string;
  /** Approximate size in bytes (used before Content-Length is known). */
  sizeBytes: number;
  tier: 'gpu' | 'cpu' | 'any';
}

export const WHISPERCPP_HF_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

export const LOCAL_DICTATION_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    id: 'large-v3-turbo-q8_0',
    label: 'Whisper Large v3 Turbo (Q8)',
    description: 'Best accuracy & speed on GPU · 99 languages',
    engine: 'whispercpp',
    filename: 'ggml-large-v3-turbo-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-large-v3-turbo-q8_0.bin`,
    sizeBytes: 874_000_000,
    tier: 'gpu',
  },
  {
    id: 'large-v3-turbo-q5_0',
    label: 'Whisper Large v3 Turbo (Q5)',
    description: 'Lighter Turbo model for smaller GPUs or fast CPUs',
    engine: 'whispercpp',
    filename: 'ggml-large-v3-turbo-q5_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-large-v3-turbo-q5_0.bin`,
    sizeBytes: 574_000_000,
    tier: 'any',
  },
  {
    id: 'small-q8_0',
    label: 'Whisper Small (Q8)',
    description: 'Fast & accurate on CPU · 99 languages',
    engine: 'whispercpp',
    filename: 'ggml-small-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-small-q8_0.bin`,
    sizeBytes: 264_000_000,
    tier: 'cpu',
  },
  {
    id: 'base-q8_0',
    label: 'Whisper Base (Q8)',
    description: 'Ultra-lightweight for older CPUs · instant downloads',
    engine: 'whispercpp',
    filename: 'ggml-base-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-base-q8_0.bin`,
    sizeBytes: 82_000_000,
    tier: 'cpu',
  },
  {
    id: 'OpenVINO/whisper-large-v3-turbo-fp16-ov',
    label: 'Whisper Large v3 Turbo (OpenVINO FP16)',
    description: 'Intel Arc / Iris Xe / Core Ultra GPU · 99 languages',
    engine: 'openvino',
    sizeBytes: 1_620_000_000,
    tier: 'gpu',
  },
  {
    id: 'OpenVINO/whisper-small-fp16-ov',
    label: 'Whisper Small (OpenVINO FP16)',
    description: 'Lighter Intel integrated GPU model',
    engine: 'openvino',
    sizeBytes: 490_000_000,
    tier: 'gpu',
  },
] as const;

interface RuntimeMarker {
  engine: 'whispercpp' | 'openvino';
  cudaBuilt: boolean;
  installedAt: number;
}

export function resolveBackend(
  requested: LocalDictationBackend | undefined,
  hardware: LocalDictationHardware
): LocalDictationResolvedBackend {
  if (!requested || requested === 'auto') {
    return hardware.recommendedBackend;
  }
  if (hardware.availableBackends.includes(requested)) {
    return requested;
  }
  return hardware.recommendedBackend;
}

export function recommendedModelForHardware(
  backend: LocalDictationResolvedBackend,
  hasGpu: boolean
): string {
  if (backend === 'openvino') return 'OpenVINO/whisper-large-v3-turbo-fp16-ov';
  return hasGpu && backend !== 'cpu' ? 'large-v3-turbo-q8_0' : 'small-q8_0';
}

export function findCatalogModel(modelId: string): ModelCatalogEntry | undefined {
  return LOCAL_DICTATION_MODEL_CATALOG.find((m) => m.id === modelId);
}

/**
 * Pure helper computing hardware recommendations from raw probes (exported for unit tests).
 */
export function buildHardwareProfile(input: {
  platform: string;
  arch: string;
  cpuCores: number;
  nvidiaGpu?: { name: string; vramMb?: number } | null;
  hasCudaToolkit: boolean;
  intelGpuName?: string | null;
  appleChipName?: string | null;
  hasUv: boolean;
  hasPython: boolean;
  hasFfmpeg: boolean;
}): LocalDictationHardware {
  const availableBackends: LocalDictationResolvedBackend[] = [];
  let hasGpu = false;
  let gpuName: string | undefined;
  let vramMb: number | undefined;
  let recommendedBackend: LocalDictationResolvedBackend = 'cpu';

  if (input.platform === 'darwin' && input.arch === 'arm64') {
    hasGpu = true;
    gpuName = input.appleChipName || 'Apple Silicon (Metal)';
    availableBackends.push('metal');
    recommendedBackend = 'metal';
  }

  if (input.nvidiaGpu) {
    hasGpu = true;
    gpuName = input.nvidiaGpu.name;
    vramMb = input.nvidiaGpu.vramMb;
    availableBackends.push('cuda');
    recommendedBackend = 'cuda';
  }

  if (input.intelGpuName && input.platform === 'linux') {
    if (!hasGpu) {
      hasGpu = true;
      gpuName = input.intelGpuName;
      recommendedBackend = 'openvino';
    }
    availableBackends.push('openvino');
  }

  availableBackends.push('cpu');

  return {
    platform: input.platform,
    arch: input.arch,
    cpuCores: Math.max(1, input.cpuCores),
    hasGpu,
    gpuName,
    vramMb,
    hasCudaToolkit: input.hasCudaToolkit,
    recommendedBackend,
    availableBackends,
    recommendedModelId: recommendedModelForHardware(recommendedBackend, hasGpu),
    hasUv: input.hasUv,
    hasPython: input.hasPython,
    hasFfmpeg: input.hasFfmpeg,
  };
}

async function probeNvidiaGpu(): Promise<{ name: string; vramMb?: number } | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 3000 }
    );
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine) return null;
    const [nameRaw, memRaw] = firstLine.split(',').map((s) => s.trim());
    if (!nameRaw) return null;
    const vramMb = memRaw ? Number.parseInt(memRaw, 10) : undefined;
    return { name: nameRaw, vramMb: Number.isFinite(vramMb) ? vramMb : undefined };
  } catch {
    return null;
  }
}

async function probeCudaToolkit(): Promise<boolean> {
  if (await whichBinary('nvcc')) return true;
  const candidates = [
    '/opt/cuda/bin/nvcc',
    '/usr/local/cuda/bin/nvcc',
    'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v12.6\\bin\\nvcc.exe',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

async function probeIntelGpuLinux(): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  if (!fs.existsSync('/dev/dri/renderD128')) return null;
  try {
    const { stdout } = await execFileAsync('lspci', [], { timeout: 3000 });
    for (const line of stdout.split(/\r?\n/)) {
      if (/(vga|3d|display)/i.test(line) && /intel/i.test(line)) {
        const parts = line.split(':');
        return parts.slice(2).join(':').trim() || 'Intel GPU';
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function probeAppleChip(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('sysctl', ['-n', 'machdep.cpu.brand_string'], {
      timeout: 2000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function detectLocalDictationHardware(): Promise<LocalDictationHardware> {
  const [nvidiaGpu, hasCudaToolkit, intelGpuName, appleChipName, uvBin, py3Bin, pyBin, ffmpegBin] =
    await Promise.all([
      probeNvidiaGpu(),
      probeCudaToolkit(),
      probeIntelGpuLinux(),
      probeAppleChip(),
      whichBinary('uv'),
      whichBinary('python3'),
      whichBinary('python'),
      whichBinary('ffmpeg'),
    ]);

  return buildHardwareProfile({
    platform: process.platform,
    arch: process.arch,
    cpuCores: os.cpus().length || 4,
    nvidiaGpu,
    hasCudaToolkit,
    intelGpuName,
    appleChipName,
    hasUv: Boolean(uvBin),
    hasPython: Boolean(py3Bin || pyBin),
    hasFfmpeg: Boolean(ffmpegBin),
  });
}

function resolveServerScriptPath(): string {
  const candidates = [
    // Packaged Electron app (resources/ bundled alongside dist/)
    path.resolve(__dirname, '../../../resources/dictation-server/server.py'),
    // Dev checkout root
    path.resolve(__dirname, '../../../../resources/dictation-server/server.py'),
    path.resolve(process.cwd(), 'resources/dictation-server/server.py'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

export class LocalDictationService {
  readonly baseDir: string;
  readonly modelsDir: string;
  readonly openvinoCacheDir: string;
  readonly venvDir: string;
  readonly runtimeMarkerPath: string;

  private hardware: LocalDictationHardware | null = null;
  private phase: LocalDictationServerPhase = 'stopped';
  private statusMessage?: string;
  private error?: string;
  private activeModelId?: string;
  private activeBackend?: LocalDictationResolvedBackend;
  private port?: number;
  private token?: string;
  private proc: ChildProcess | null = null;
  private startPromise: Promise<{ ok: boolean; error?: string }> | null = null;
  private downloadState?: LocalDictationDownloadState;
  private downloadAbort: AbortController | null = null;
  private listeners = new Set<(state: LocalDictationState) => void>();

  constructor(baseDir = DEFAULT_DICTATION_DIR) {
    this.baseDir = baseDir;
    this.modelsDir = path.join(baseDir, 'models');
    this.openvinoCacheDir = path.join(this.modelsDir, 'openvino-cache');
    this.venvDir = path.join(baseDir, 'venv');
    this.runtimeMarkerPath = path.join(baseDir, 'runtime.json');
  }

  subscribe(listener: (state: LocalDictationState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    if (this.listeners.size === 0 || !this.hardware) return;
    const snap = this.buildState(this.hardware);
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private venvPythonPath(): string {
    return process.platform === 'win32'
      ? path.join(this.venvDir, 'Scripts', 'python.exe')
      : path.join(this.venvDir, 'bin', 'python');
  }

  private readRuntimeMarker(): RuntimeMarker | null {
    try {
      if (!fs.existsSync(this.runtimeMarkerPath)) return null;
      return JSON.parse(fs.readFileSync(this.runtimeMarkerPath, 'utf8')) as RuntimeMarker;
    } catch {
      return null;
    }
  }

  private writeRuntimeMarker(marker: RuntimeMarker): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.writeFileSync(this.runtimeMarkerPath, JSON.stringify(marker, null, 2), 'utf8');
  }

  getModelFilePath(entry: ModelCatalogEntry): string {
    if (entry.engine === 'openvino') {
      const folderName = `models--${entry.id.replace(/\//g, '--')}`;
      return path.join(this.openvinoCacheDir, folderName);
    }
    return path.join(this.modelsDir, entry.filename || `ggml-${entry.id}.bin`);
  }

  private isModelDownloaded(entry: ModelCatalogEntry): { downloaded: boolean; bytes?: number; localPath: string } {
    const localPath = this.getModelFilePath(entry);
    try {
      if (entry.engine === 'openvino') {
        const snapshotsDir = path.join(localPath, 'snapshots');
        if (fs.existsSync(snapshotsDir) && fs.readdirSync(snapshotsDir).length > 0) {
          return { downloaded: true, localPath };
        }
        return { downloaded: false, localPath };
      }
      const st = fs.statSync(localPath);
      // Guard against tiny corrupt/HTML error files (< 1 MB)
      if (st.isFile() && st.size > 1_000_000) {
        return { downloaded: true, bytes: st.size, localPath };
      }
    } catch {
      // not present
    }
    return { downloaded: false, localPath };
  }

  private listModels(hardware: LocalDictationHardware): LocalDictationModelInfo[] {
    const showOpenVino = hardware.availableBackends.includes('openvino');
    return LOCAL_DICTATION_MODEL_CATALOG.filter((m) => showOpenVino || m.engine === 'whispercpp').map((m) => {
      const check = this.isModelDownloaded(m);
      return {
        id: m.id,
        label: m.label,
        description: m.description,
        engine: m.engine,
        sizeBytes: m.sizeBytes,
        tier: m.tier,
        recommended: m.id === hardware.recommendedModelId,
        downloaded: check.downloaded,
        localPath: check.downloaded ? check.localPath : undefined,
        downloadedBytes: check.bytes,
      };
    });
  }

  private buildState(hardware: LocalDictationHardware): LocalDictationState {
    const runtimeInstalled =
      fs.existsSync(this.venvPythonPath()) && this.readRuntimeMarker() !== null;
    return {
      hardware,
      models: this.listModels(hardware),
      phase: this.phase,
      statusMessage: this.statusMessage,
      error: this.error,
      activeModelId: this.activeModelId,
      activeBackend: this.activeBackend,
      port: this.port,
      baseUrl: this.port ? `http://127.0.0.1:${this.port}` : undefined,
      download: this.downloadState ? { ...this.downloadState } : undefined,
      runtimeInstalled,
    };
  }

  async getState(refreshHardware = false): Promise<LocalDictationState> {
    if (!this.hardware || refreshHardware) {
      this.hardware = await detectLocalDictationHardware();
    }
    return this.buildState(this.hardware);
  }

  /**
   * Returns effective DictationSettings for callers (Desktop IPC + Mobile /api/dictate proxy).
   * When `saved?.mode === 'local'`, points at the running local server with its per-launch token.
   */
  resolveEffectiveSettings(saved: DictationSettings | undefined): DictationSettings | undefined {
    if (saved?.mode !== 'local') return saved;
    if (this.phase === 'running' && this.port) {
      return {
        ...saved,
        baseUrl: `http://127.0.0.1:${this.port}`,
        apiKey: this.token,
        model: this.activeModelId || saved.local?.modelId || saved.model,
      };
    }
    return {
      ...saved,
      baseUrl: '',
      apiKey: undefined,
    };
  }

  /**
   * Like `resolveEffectiveSettings`, but if the local server is currently booting/warming up,
   * waits up to `waitMs` for it to finish starting so requests arriving right after restart succeed.
   */
  async resolveEffectiveSettingsAsync(
    saved: DictationSettings | undefined,
    waitMs = 15_000
  ): Promise<DictationSettings | undefined> {
    if (saved?.mode !== 'local') return saved;
    if (this.phase !== 'running' && this.startPromise && waitMs > 0) {
      await Promise.race([
        this.startPromise.catch(() => ({ ok: false })),
        new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
      ]);
    }
    return this.resolveEffectiveSettings(saved);
  }

  private resolveVenvSitePackagesDirs(): string[] {
    const dirs: string[] = [];
    const libDir = path.join(this.venvDir, 'lib');
    try {
      if (fs.existsSync(libDir)) {
        for (const entry of fs.readdirSync(libDir)) {
          const sp = path.join(libDir, entry, 'site-packages');
          if (fs.existsSync(sp)) dirs.push(sp);
        }
      }
    } catch {
      // ignore
    }
    return dirs;
  }

  isRunning(): boolean {
    return this.phase === 'running' && Boolean(this.port) && Boolean(this.proc);
  }

  /**
   * Streams a GGML model directly from Hugging Face into `~/.config/super-harness/dictation/models/`.
   * Uses atomic `.part` -> rename so interrupted downloads never leave a broken file.
   */
  async downloadModel(modelId: string): Promise<{ ok: boolean; error?: string }> {
    const entry = findCatalogModel(modelId);
    if (!entry) return { ok: false, error: `Unknown model: ${modelId}` };
    if (this.downloadAbort) {
      return { ok: false, error: 'Another model download is already in progress' };
    }

    if (!this.hardware) {
      this.hardware = await detectLocalDictationHardware();
    }

    if (entry.engine === 'openvino') {
      return this.downloadOpenVinoModel(entry);
    }

    if (!entry.downloadUrl) {
      return { ok: false, error: `No download URL configured for ${modelId}` };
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
      const res = await fetch(entry.downloadUrl, {
        redirect: 'follow',
        signal: ac.signal,
        headers: { 'User-Agent': 'Superharness-Dictation/1.0' },
      });
      if (!res.ok || !res.body) {
        throw new Error(`Download failed (HTTP ${res.status})`);
      }
      const headerTotal = Number(res.headers.get('content-length') || 0);
      const totalBytes = headerTotal > 0 ? headerTotal : entry.sizeBytes;
      let downloadedBytes = 0;
      let lastEmitAt = 0;

      const ws = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (!ws.write(value)) {
            await new Promise<void>((resolve) => ws.once('drain', resolve));
          }
          downloadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastEmitAt >= 150 || downloadedBytes >= totalBytes) {
            lastEmitAt = now;
            this.downloadState = {
              modelId: entry.id,
              downloadedBytes,
              totalBytes,
              percent: Math.min(100, Math.round((downloadedBytes / Math.max(1, totalBytes)) * 100)),
            };
            this.emit();
          }
        }
        await new Promise<void>((resolve, reject) => {
          ws.on('finish', resolve);
          ws.on('error', reject);
          ws.end();
        });
      } catch (err) {
        ws.destroy();
        try {
          fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup error
        }
        throw err;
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
      const msg = aborted
        ? 'Download cancelled'
        : err instanceof Error
          ? err.message
          : String(err);
      if (!aborted) this.error = msg;
      this.emit();
      return { ok: false, error: msg };
    }
  }

  private async downloadOpenVinoModel(entry: ModelCatalogEntry): Promise<{ ok: boolean; error?: string }> {
    const hardware = this.hardware ?? (await detectLocalDictationHardware());
    this.hardware = hardware;
    const runtimeRes = await this.ensureRuntime('openvino', hardware);
    if (!runtimeRes.ok) return runtimeRes;

    fs.mkdirSync(this.openvinoCacheDir, { recursive: true });
    const ac = new AbortController();
    this.downloadAbort = ac;
    this.downloadState = {
      modelId: entry.id,
      downloadedBytes: 0,
      totalBytes: entry.sizeBytes,
      percent: 5,
    };
    this.emit();

    try {
      await new Promise<void>((resolve, reject) => {
        const py = this.venvPythonPath();
        const child = spawn(
          py,
          [
            '-c',
            `from huggingface_hub import snapshot_download; snapshot_download(${JSON.stringify(entry.id)}, cache_dir=${JSON.stringify(this.openvinoCacheDir)})`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        const onAbort = () => child.kill('SIGTERM');
        ac.signal.addEventListener('abort', onAbort, { once: true });
        let stderr = '';
        child.stderr?.on('data', (d) => {
          stderr = (stderr + d.toString()).slice(-1500);
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          ac.signal.removeEventListener('abort', onAbort);
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `OpenVINO model download exited with code ${code}`));
        });
      });
      this.downloadState = undefined;
      this.downloadAbort = null;
      this.emit();
      return { ok: true };
    } catch (err) {
      this.downloadState = undefined;
      this.downloadAbort = null;
      const msg = err instanceof Error ? err.message : String(err);
      this.error = msg;
      this.emit();
      return { ok: false, error: msg };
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

  async deleteModel(modelId: string): Promise<{ ok: boolean; error?: string }> {
    const entry = findCatalogModel(modelId);
    if (!entry) return { ok: false, error: `Unknown model: ${modelId}` };
    if (this.activeModelId === modelId && this.isRunning()) {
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

  private async ensureRuntime(
    backend: LocalDictationResolvedBackend,
    hardware: LocalDictationHardware
  ): Promise<{ ok: boolean; error?: string }> {
    const neededEngine: 'whispercpp' | 'openvino' = backend === 'openvino' ? 'openvino' : 'whispercpp';
    const wantCudaBuild = backend === 'cuda' && hardware.hasCudaToolkit;
    const marker = this.readRuntimeMarker();
    const pyPath = this.venvPythonPath();

    if (
      marker &&
      fs.existsSync(pyPath) &&
      marker.engine === neededEngine &&
      (!wantCudaBuild || marker.cudaBuilt)
    ) {
      return { ok: true };
    }

    const uvBin = await whichBinary('uv');
    const sysPython = (await whichBinary('python3')) || (await whichBinary('python'));
    if (!uvBin && !sysPython) {
      return {
        ok: false,
        error: 'Python 3.12+ or uv is required to run the built-in dictation server. Install uv (https://docs.astral.sh/uv/) or Python 3.',
      };
    }

    this.phase = 'installing';
    this.error = undefined;
    this.statusMessage = wantCudaBuild
      ? 'Setting up CUDA dictation runtime (first-time compile may take 1–2 min)...'
      : neededEngine === 'openvino'
        ? 'Setting up OpenVINO dictation runtime...'
        : 'Setting up local Whisper runtime...';
    this.emit();

    fs.mkdirSync(this.baseDir, { recursive: true });

    const runStep = (cmd: string, args: string[], envPatch: Record<string, string> = {}) =>
      new Promise<void>((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env, ...envPatch };
        if (wantCudaBuild) {
          for (const cudaRoot of ['/opt/cuda', '/usr/local/cuda']) {
            const cudaBin = path.join(cudaRoot, 'bin');
            if (fs.existsSync(path.join(cudaBin, 'nvcc'))) {
              if (!String(env.PATH || '').includes(cudaBin)) {
                env.PATH = `${cudaBin}:${env.PATH || ''}`;
              }
              if (!env.CUDA_HOME) env.CUDA_HOME = cudaRoot;
              if (!env.CUDACXX) env.CUDACXX = path.join(cudaBin, 'nvcc');
              break;
            }
          }
        }
        const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let logTail = '';
        const collect = (buf: Buffer) => {
          logTail = (logTail + buf.toString()).slice(-2000);
        };
        child.stdout?.on('data', collect);
        child.stderr?.on('data', collect);
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(logTail.trim().split('\n').slice(-4).join(' ') || `${cmd} exited with code ${code}`));
        });
      });

    try {
      if (!fs.existsSync(pyPath)) {
        if (uvBin) {
          await runStep(uvBin, ['venv', '--python', '>=3.12', this.venvDir]);
        } else if (sysPython) {
          await runStep(sysPython, ['-m', 'venv', this.venvDir]);
        }
      }

      const basePackages = ['numpy', 'starlette', 'uvicorn', 'python-multipart'];
      const installPkgs = async (pkgs: string[], extraArgs: string[] = [], envPatch: Record<string, string> = {}) => {
        if (uvBin) {
          await runStep(uvBin, ['pip', 'install', '--python', pyPath, ...extraArgs, ...pkgs], envPatch);
        } else {
          await runStep(pyPath, ['-m', 'pip', 'install', ...extraArgs, ...pkgs], envPatch);
        }
      };

      if (neededEngine === 'openvino') {
        await installPkgs([...basePackages, 'openvino-genai', 'huggingface-hub']);
      } else if (wantCudaBuild) {
        try {
          // `uv pip install` uses `--no-binary` (unlike `uv tool install`'s `--no-binary-package`).
          const cudaFlags = uvBin
            ? ['--no-binary', 'pywhispercpp', '--reinstall-package', 'pywhispercpp']
            : ['--no-binary', 'pywhispercpp', '--force-reinstall', '--no-deps'];
          await installPkgs(basePackages);
          await installPkgs(['pywhispercpp'], cudaFlags, { GGML_CUDA: '1' });
        } catch (cudaErr) {
          console.warn('[LocalDictation] CUDA build failed, falling back to prebuilt pywhispercpp:', cudaErr);
          await installPkgs([...basePackages, 'pywhispercpp']);
          this.writeRuntimeMarker({ engine: 'whispercpp', cudaBuilt: false, installedAt: Date.now() });
          return { ok: true };
        }
      } else {
        await installPkgs([...basePackages, 'pywhispercpp']);
      }

      this.writeRuntimeMarker({
        engine: neededEngine,
        cudaBuilt: wantCudaBuild,
        installedAt: Date.now(),
      });
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.phase = 'error';
      this.error = `Runtime setup failed: ${msg}`;
      this.statusMessage = undefined;
      this.emit();
      return { ok: false, error: this.error };
    }
  }

  async start(opts?: Partial<LocalDictationSettings>): Promise<{ ok: boolean; error?: string }> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal(opts).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(opts?: Partial<LocalDictationSettings>): Promise<{ ok: boolean; error?: string }> {
    const hardware = this.hardware ?? (await detectLocalDictationHardware());
    this.hardware = hardware;

    const resolvedBackend = resolveBackend(opts?.backend, hardware);
    const desiredModelId = opts?.modelId?.trim() || recommendedModelForHardware(resolvedBackend, hardware.hasGpu);
    const catalogEntry = findCatalogModel(desiredModelId);
    if (!catalogEntry) {
      this.phase = 'error';
      this.error = `Unknown dictation model: ${desiredModelId}`;
      this.emit();
      return { ok: false, error: this.error };
    }

    // If already running with the exact same model & backend, no-op!
    if (
      this.isRunning() &&
      this.activeModelId === catalogEntry.id &&
      this.activeBackend === resolvedBackend
    ) {
      return { ok: true };
    }

    // Stop any existing server first
    if (this.proc) {
      await this.stop();
    }

    // Ensure the model is downloaded first (auto-download if missing)
    const check = this.isModelDownloaded(catalogEntry);
    if (!check.downloaded) {
      const dl = await this.downloadModel(catalogEntry.id);
      if (!dl.ok) {
        this.phase = 'error';
        this.error = dl.error || 'Model download failed';
        this.emit();
        return { ok: false, error: this.error };
      }
    }

    // Ensure Python venv & engine packages are installed
    const rt = await this.ensureRuntime(resolvedBackend, hardware);
    if (!rt.ok) return rt;

    const scriptPath = resolveServerScriptPath();
    if (!fs.existsSync(scriptPath)) {
      this.phase = 'error';
      this.error = `Built-in dictation server script missing at ${scriptPath}`;
      this.emit();
      return { ok: false, error: this.error };
    }

    const token = crypto.randomBytes(24).toString('hex');
    const deviceLabel =
      resolvedBackend === 'cuda'
        ? 'CUDA'
        : resolvedBackend === 'metal'
          ? 'Metal'
          : resolvedBackend === 'openvino'
            ? 'GPU'
            : 'CPU';
    const modelArg =
      catalogEntry.engine === 'openvino' ? catalogEntry.id : this.getModelFilePath(catalogEntry);
    const requestedPort = opts?.port && opts.port > 0 ? opts.port : 0;

    this.phase = 'starting';
    this.error = undefined;
    this.statusMessage = `Starting ${catalogEntry.label} (${deviceLabel})...`;
    this.activeModelId = catalogEntry.id;
    this.activeBackend = resolvedBackend;
    this.token = token;
    this.port = undefined;
    this.emit();

    const args = [
      scriptPath,
      '--engine',
      catalogEntry.engine,
      '--model-path',
      modelArg,
      '--model-name',
      catalogEntry.id,
      '--device',
      deviceLabel,
      '--host',
      '127.0.0.1',
      '--port',
      String(requestedPort),
    ];
    if (catalogEntry.engine === 'openvino') {
      args.push('--cache-dir', this.openvinoCacheDir);
    }

    const cudaCacheDir = path.join(this.baseDir, 'cuda-cache');
    fs.mkdirSync(cudaCacheDir, { recursive: true });
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SH_DICTATION_TOKEN: token,
      PYTHONUNBUFFERED: '1',
      CUDA_CACHE_PATH: cudaCacheDir,
    };
    if (process.platform === 'linux') {
      const ldParts = [
        ...this.resolveVenvSitePackagesDirs(),
        ...(fs.existsSync('/opt/cuda/lib64') ? ['/opt/cuda/lib64'] : []),
        ...(fs.existsSync('/usr/local/cuda/lib64') ? ['/usr/local/cuda/lib64'] : []),
        ...(process.env.LD_LIBRARY_PATH ? [process.env.LD_LIBRARY_PATH] : []),
      ];
      if (ldParts.length > 0) {
        spawnEnv.LD_LIBRARY_PATH = ldParts.join(':');
      }
    }

    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const child = spawn(this.venvPythonPath(), args, {
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.proc = child;

      let settled = false;
      let stdoutBuf = '';
      let stderrTail = '';

      const finish = (res: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        resolve(res);
      };

      const startupTimer = setTimeout(() => {
        if (settled) return;
        const msg = 'Timed out starting local dictation server';
        this.phase = 'error';
        this.error = msg;
        this.statusMessage = undefined;
        this.emit();
        void this.stop();
        finish({ ok: false, error: msg });
      }, 180_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf('\n');
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as {
              event?: string;
              message?: string;
              port?: number;
              model?: string;
            };
            if (ev.event === 'status' && ev.message) {
              this.statusMessage = ev.message;
              this.emit();
            } else if (ev.event === 'ready' && typeof ev.port === 'number') {
              this.port = ev.port;
              this.phase = 'running';
              this.statusMessage = undefined;
              this.error = undefined;
              this.emit();
              console.log(
                `[LocalDictation] ready on http://127.0.0.1:${ev.port} model=${catalogEntry.id} backend=${resolvedBackend}`
              );
              finish({ ok: true });
            } else if (ev.event === 'error' && ev.message) {
              this.phase = 'error';
              this.error = ev.message;
              this.statusMessage = undefined;
              this.emit();
              finish({ ok: false, error: ev.message });
            }
          } catch {
            // non-JSON stdout line
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
      });

      child.on('error', (err) => {
        if (this.proc === child) this.proc = null;
        this.phase = 'error';
        this.error = err.message;
        this.statusMessage = undefined;
        this.port = undefined;
        this.emit();
        finish({ ok: false, error: err.message });
      });

      child.on('exit', (code, signal) => {
        if (this.proc !== child) return;
        this.proc = null;
        this.port = undefined;
        if (!settled) {
          const detail = stderrTail.trim().split('\n').slice(-3).join(' ');
          const msg = detail || `Dictation server exited (${signal || `code ${code}`})`;
          this.phase = 'error';
          this.error = msg;
          this.statusMessage = undefined;
          this.emit();
          finish({ ok: false, error: msg });
        } else if (this.phase === 'running') {
          this.phase = 'stopped';
          this.statusMessage = undefined;
          this.emit();
        }
      });
    });
  }

  async stop(): Promise<{ ok: boolean }> {
    const child = this.proc;
    this.proc = null;
    this.port = undefined;
    this.token = undefined;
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

  /**
   * Auto-starts the built-in server on app boot when mode === 'local', autoStart !== false,
   * and the chosen model is already downloaded on disk.
   */
  async autoStartIfConfigured(saved: DictationSettings | undefined): Promise<void> {
    if (saved?.mode !== 'local') return;
    if (saved.local?.autoStart === false) return;
    const hardware = await detectLocalDictationHardware();
    this.hardware = hardware;
    const backend = resolveBackend(saved.local?.backend, hardware);
    const modelId = saved.local?.modelId || recommendedModelForHardware(backend, hardware.hasGpu);
    const entry = findCatalogModel(modelId);
    if (!entry) return;
    if (!this.isModelDownloaded(entry).downloaded) return;
    void this.start({ ...saved.local, modelId, backend });
  }
}

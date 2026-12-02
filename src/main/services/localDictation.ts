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

export const WHISPERD_RELEASE_TAG = process.env.SUPER_HARNESS_WHISPERD_TAG || 'v0.1.4';
export const WHISPERD_RELEASE_BASE =
  process.env.SUPER_HARNESS_WHISPERD_BASE_URL ||
  `https://github.com/lxe/whisperd/releases/download/${WHISPERD_RELEASE_TAG}`;
export const WHISPERCPP_HF_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

export interface ModelCatalogEntry {
  id: string;
  label: string;
  description: string;
  filename: string;
  downloadUrl: string;
  /** Approximate size in bytes (used before Content-Length is known). */
  sizeBytes: number;
  tier: 'gpu' | 'cpu' | 'any';
}

export const LOCAL_DICTATION_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    id: 'large-v3-turbo',
    label: 'Whisper Large v3 Turbo (FP16)',
    description: 'Full unquantized precision · best accuracy on GPU · 99 languages',
    filename: 'ggml-large-v3-turbo.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-large-v3-turbo.bin`,
    sizeBytes: 1_620_000_000,
    tier: 'gpu',
  },
  {
    id: 'large-v3-turbo-q8_0',
    label: 'Whisper Large v3 Turbo (Q8)',
    description: 'Compact 8-bit Turbo for smaller GPUs · 99 languages',
    filename: 'ggml-large-v3-turbo-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-large-v3-turbo-q8_0.bin`,
    sizeBytes: 874_000_000,
    tier: 'gpu',
  },
  {
    id: 'large-v3-turbo-q5_0',
    label: 'Whisper Large v3 Turbo (Q5)',
    description: 'Lighter Turbo model for smaller GPUs or fast CPUs',
    filename: 'ggml-large-v3-turbo-q5_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-large-v3-turbo-q5_0.bin`,
    sizeBytes: 574_000_000,
    tier: 'any',
  },
  {
    id: 'small-q8_0',
    label: 'Whisper Small (Q8)',
    description: 'Fast & accurate on CPU · 99 languages',
    filename: 'ggml-small-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-small-q8_0.bin`,
    sizeBytes: 264_000_000,
    tier: 'cpu',
  },
  {
    id: 'base-q8_0',
    label: 'Whisper Base (Q8)',
    description: 'Ultra-lightweight for older CPUs · instant downloads',
    filename: 'ggml-base-q8_0.bin',
    downloadUrl: `${WHISPERCPP_HF_BASE}/ggml-base-q8_0.bin`,
    sizeBytes: 82_000_000,
    tier: 'cpu',
  },
] as const;

interface RuntimeMarker {
  releaseTag: string;
  platform: string;
  arch: string;
  backend: LocalDictationResolvedBackend;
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
  hasGpu: boolean,
  vramMb?: number
): string {
  if (!hasGpu || backend === 'cpu') return 'small-q8_0';
  if (backend === 'metal' || (typeof vramMb === 'number' && vramMb >= 6000)) {
    return 'large-v3-turbo';
  }
  return 'large-v3-turbo-q8_0';
}

export function findCatalogModel(modelId: string): ModelCatalogEntry | undefined {
  return LOCAL_DICTATION_MODEL_CATALOG.find((m) => m.id === modelId);
}

export function whisperdArtifactName(
  platform: string,
  arch: string,
  backend: LocalDictationResolvedBackend
): string {
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return `whisperd-${platform}-${arch}-${backend}.${ext}`;
}

/**
 * Pure helper computing hardware recommendations from raw probes (exported for unit tests).
 */
export function buildHardwareProfile(input: {
  platform: string;
  arch: string;
  cpuCores: number;
  nvidiaGpu?: { name: string; vramMb?: number } | null;
  gpuName?: string | null;
  hasVulkan: boolean;
  appleChipName?: string | null;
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
    if (input.platform === 'linux') {
      // Both CUDA (instant 400ms boot) and Vulkan (tiny ~14 MB binary) work on Linux NVIDIA.
      availableBackends.push('cuda');
      if (input.hasVulkan) availableBackends.push('vulkan');
      recommendedBackend = 'cuda';
    } else if (input.platform === 'win32') {
      // On Windows, prebuilt Vulkan covers NVIDIA/AMD/Intel cleanly without 500 MB cuBLAS DLLs.
      availableBackends.push('vulkan');
      recommendedBackend = 'vulkan';
    }
  } else if (input.hasVulkan && input.platform !== 'darwin') {
    hasGpu = true;
    gpuName = input.gpuName || 'Vulkan GPU';
    availableBackends.push('vulkan');
    recommendedBackend = 'vulkan';
  }

  availableBackends.push('cpu');

  return {
    platform: input.platform,
    arch: input.arch,
    cpuCores: Math.max(1, input.cpuCores),
    hasGpu,
    gpuName,
    vramMb,
    hasVulkan: input.hasVulkan,
    recommendedBackend,
    availableBackends,
    recommendedModelId: recommendedModelForHardware(recommendedBackend, hasGpu, vramMb),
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

async function probeLinuxGpu(): Promise<{ name: string | null; hasVulkan: boolean }> {
  if (process.platform !== 'linux') return { name: null, hasVulkan: false };
  const hasRenderNode = fs.existsSync('/dev/dri/renderD128');
  const hasVulkanLib =
    fs.existsSync('/usr/lib/libvulkan.so.1') ||
    fs.existsSync('/usr/lib64/libvulkan.so.1') ||
    fs.existsSync('/usr/lib/x86_64-linux-gnu/libvulkan.so.1') ||
    fs.existsSync('/usr/lib/aarch64-linux-gnu/libvulkan.so.1');

  let name: string | null = null;
  try {
    const { stdout } = await execFileAsync('lspci', [], { timeout: 3000 });
    for (const line of stdout.split(/\r?\n/)) {
      if (/(vga|3d|display)/i.test(line) && /(amd|radeon|intel|nvidia)/i.test(line)) {
        const parts = line.split(':');
        name = parts.slice(2).join(':').trim() || null;
        if (name) break;
      }
    }
  } catch {
    // ignore
  }
  return { name, hasVulkan: hasRenderNode && hasVulkanLib };
}

async function probeWindowsGpu(): Promise<{ name: string | null; hasVulkan: boolean }> {
  if (process.platform !== 'win32') return { name: null, hasVulkan: false };
  const hasVulkanDll = fs.existsSync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'vulkan-1.dll')
  );
  let name: string | null = null;
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)'],
      { timeout: 3000 }
    );
    name = stdout.trim() || null;
  } catch {
    // ignore
  }
  return { name, hasVulkan: hasVulkanDll };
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
  const [nvidiaGpu, linuxGpu, winGpu, appleChipName, ffmpegBin] = await Promise.all([
    probeNvidiaGpu(),
    probeLinuxGpu(),
    probeWindowsGpu(),
    probeAppleChip(),
    whichBinary('ffmpeg'),
  ]);

  const gpuProbe = process.platform === 'win32' ? winGpu : linuxGpu;

  return buildHardwareProfile({
    platform: process.platform,
    arch: process.arch,
    cpuCores: os.cpus().length || 4,
    nvidiaGpu,
    gpuName: gpuProbe.name,
    hasVulkan: gpuProbe.hasVulkan,
    appleChipName,
    hasFfmpeg: Boolean(ffmpegBin),
  });
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

export class LocalDictationService {
  readonly baseDir: string;
  readonly modelsDir: string;
  readonly runtimeDir: string;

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
    this.runtimeDir = path.join(baseDir, 'runtime');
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

  runtimeInstallDir(platform: string, arch: string, backend: LocalDictationResolvedBackend): string {
    return path.join(this.runtimeDir, `${platform}-${arch}-${backend}`);
  }

  whisperdBinaryPath(platform: string, arch: string, backend: LocalDictationResolvedBackend): string {
    const exe = platform === 'win32' ? 'whisperd.exe' : 'whisperd';
    return path.join(this.runtimeInstallDir(platform, arch, backend), exe);
  }

  private runtimeMarkerPath(platform: string, arch: string, backend: LocalDictationResolvedBackend): string {
    return path.join(this.runtimeInstallDir(platform, arch, backend), 'runtime.json');
  }

  private isRuntimeInstalled(platform: string, arch: string, backend: LocalDictationResolvedBackend): boolean {
    const bin = this.whisperdBinaryPath(platform, arch, backend);
    if (!fs.existsSync(bin)) return false;
    try {
      const markerPath = this.runtimeMarkerPath(platform, arch, backend);
      if (fs.existsSync(markerPath)) {
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as RuntimeMarker;
        return marker.backend === backend && marker.releaseTag === WHISPERD_RELEASE_TAG;
      }
      // Allow manually placed / locally compiled whisperd binary inside runtime dir
      return fs.statSync(bin).size > 100_000;
    } catch {
      return false;
    }
  }

  getModelFilePath(entry: ModelCatalogEntry): string {
    return path.join(this.modelsDir, entry.filename);
  }

  private isModelDownloaded(entry: ModelCatalogEntry): { downloaded: boolean; bytes?: number; localPath: string } {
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

  private listModels(hardware: LocalDictationHardware): LocalDictationModelInfo[] {
    return LOCAL_DICTATION_MODEL_CATALOG.map((m) => {
      const check = this.isModelDownloaded(m);
      return {
        id: m.id,
        label: m.label,
        description: m.description,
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
    const runtimeInstalled = hardware.availableBackends.some((b) =>
      this.isRuntimeInstalled(hardware.platform, hardware.arch, b)
    );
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

  getCachedState(): LocalDictationState | null {
    if (!this.hardware) return null;
    return this.buildState(this.hardware);
  }

  async getState(refreshHardware = false): Promise<LocalDictationState> {
    if (!this.hardware || refreshHardware) {
      this.hardware = await detectLocalDictationHardware();
    }
    return this.buildState(this.hardware);
  }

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
      return { ok: false, error: 'Another download is already in progress' };
    }

    if (!this.hardware) {
      this.hardware = await detectLocalDictationHardware();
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
      await this.streamDownloadToFile(entry.downloadUrl, partPath, entry.sizeBytes, ac.signal, (dl, total, pct) => {
        this.downloadState = {
          modelId: entry.id,
          downloadedBytes: dl,
          totalBytes: total,
          percent: pct,
        };
        this.emit();
      });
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
  ): Promise<void> {
    const res = await fetch(url, {
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'Superharness-Dictation/1.0' },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
    }
    const headerTotal = Number(res.headers.get('content-length') || 0);
    const totalBytes = headerTotal > 0 ? headerTotal : fallbackTotalBytes;
    let downloadedBytes = 0;
    let lastEmitAt = 0;

    const ws = fs.createWriteStream(destPath);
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
          const pct = Math.min(100, Math.round((downloadedBytes / Math.max(1, totalBytes)) * 100));
          onProgress(downloadedBytes, totalBytes, pct);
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

  /**
   * Ensures the prebuilt native `whisperd` binary for the target platform/arch/backend is installed.
   * Downloads directly from `lxe/whisperd` GitHub Releases (zero Python, zero compiler required).
   */
  private async ensureNativeRuntime(
    backend: LocalDictationResolvedBackend,
    hardware: LocalDictationHardware
  ): Promise<{ ok: boolean; binaryPath?: string; resolvedBackend?: LocalDictationResolvedBackend; error?: string }> {
    const { platform, arch } = hardware;

    // Fallback chain if a GPU release archive isn't published for this platform/arch
    const candidates: LocalDictationResolvedBackend[] = [backend];
    if (backend === 'cuda' && hardware.hasVulkan) candidates.push('vulkan');
    if (backend !== 'cpu') candidates.push('cpu');

    // Fast path: already installed locally
    for (const candidate of candidates) {
      if (this.isRuntimeInstalled(platform, arch, candidate)) {
        return {
          ok: true,
          binaryPath: this.whisperdBinaryPath(platform, arch, candidate),
          resolvedBackend: candidate,
        };
      }
    }

    fs.mkdirSync(this.runtimeDir, { recursive: true });
    let lastError = 'Could not download native whisperd runtime';

    for (const candidate of candidates) {
      const artifact = whisperdArtifactName(platform, arch, candidate);
      const url = `${WHISPERD_RELEASE_BASE}/${artifact}`;
      const installDir = this.runtimeInstallDir(platform, arch, candidate);
      const tmpArchive = path.join(this.runtimeDir, `${artifact}.part`);
      const stageDir = `${installDir}.staging`;

      this.phase = 'installing';
      this.error = undefined;
      this.statusMessage = `Downloading whisperd (${candidate.toUpperCase()}) runtime...`;
      this.emit();

      try {
        const ac = new AbortController();
        await this.streamDownloadToFile(url, tmpArchive, 15_000_000, ac.signal, (dl, total, pct) => {
          this.statusMessage = `Downloading whisperd (${candidate.toUpperCase()}) · ${pct}% (${formatBytesShort(dl)} / ${formatBytesShort(total)})`;
          this.emit();
        });

        this.statusMessage = `Extracting whisperd (${candidate.toUpperCase()})...`;
        this.emit();

        fs.rmSync(stageDir, { recursive: true, force: true });
        fs.mkdirSync(stageDir, { recursive: true });

        if (platform === 'win32') {
          await execFileAsync(
            'powershell',
            ['-NoProfile', '-Command', `Expand-Archive -Path '${tmpArchive}' -DestinationPath '${stageDir}' -Force`],
            { timeout: 120_000 }
          );
        } else {
          await execFileAsync('tar', ['-xzf', tmpArchive, '-C', stageDir], { timeout: 120_000 });
        }
        fs.rmSync(tmpArchive, { force: true });

        const exeName = platform === 'win32' ? 'whisperd.exe' : 'whisperd';
        const stagedBin = path.join(stageDir, exeName);
        if (!fs.existsSync(stagedBin)) {
          throw new Error(`Downloaded archive did not contain ${exeName}`);
        }
        if (platform !== 'win32') {
          fs.chmodSync(stagedBin, 0o755);
        }

        const marker: RuntimeMarker = {
          releaseTag: WHISPERD_RELEASE_TAG,
          platform,
          arch,
          backend: candidate,
          installedAt: Date.now(),
        };
        fs.writeFileSync(path.join(stageDir, 'runtime.json'), JSON.stringify(marker, null, 2), 'utf8');

        fs.rmSync(installDir, { recursive: true, force: true });
        fs.renameSync(stageDir, installDir);

        return {
          ok: true,
          binaryPath: this.whisperdBinaryPath(platform, arch, candidate),
          resolvedBackend: candidate,
        };
      } catch (err) {
        fs.rmSync(tmpArchive, { force: true });
        fs.rmSync(stageDir, { recursive: true, force: true });
        lastError = err instanceof Error ? err.message : String(err);
        console.warn(`[LocalDictation] Failed to fetch ${artifact}: ${lastError}`);
      }
    }

    this.phase = 'error';
    this.error = `Runtime download failed: ${lastError}`;
    this.statusMessage = undefined;
    this.emit();
    return { ok: false, error: this.error };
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

    const requestedBackend = resolveBackend(opts?.backend, hardware);
    const desiredModelId = opts?.modelId?.trim() || recommendedModelForHardware(requestedBackend, hardware.hasGpu);
    const catalogEntry = findCatalogModel(desiredModelId);
    if (!catalogEntry) {
      this.phase = 'error';
      this.error = `Unknown dictation model: ${desiredModelId}`;
      this.emit();
      return { ok: false, error: this.error };
    }

    if (
      this.isRunning() &&
      this.activeModelId === catalogEntry.id &&
      this.activeBackend === requestedBackend
    ) {
      return { ok: true };
    }

    if (this.proc) {
      await this.stop();
    }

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

    const rt = await this.ensureNativeRuntime(requestedBackend, hardware);
    if (!rt.ok || !rt.binaryPath || !rt.resolvedBackend) {
      return { ok: false, error: rt.error || 'Native whisperd runtime unavailable' };
    }

    const activeBackend = rt.resolvedBackend;
    const token = crypto.randomBytes(24).toString('hex');
    const deviceLabel =
      activeBackend === 'cuda'
        ? 'CUDA'
        : activeBackend === 'vulkan'
          ? 'Vulkan'
          : activeBackend === 'metal'
            ? 'Metal'
            : 'CPU';
    const modelPath = this.getModelFilePath(catalogEntry);
    const requestedPort = opts?.port && opts.port > 0 ? opts.port : 0;

    this.phase = 'starting';
    this.error = undefined;
    this.statusMessage = `Starting ${catalogEntry.label} (${deviceLabel})...`;
    this.activeModelId = catalogEntry.id;
    this.activeBackend = activeBackend;
    this.token = token;
    this.port = undefined;
    this.emit();

    const args = [
      '--model-path',
      modelPath,
      '--model-name',
      catalogEntry.id,
      '--device',
      deviceLabel,
      '--host',
      '127.0.0.1',
      '--port',
      String(requestedPort),
    ];
    if (activeBackend === 'cpu') {
      args.push('--no-gpu');
    }

    const cudaCacheDir = path.join(this.baseDir, 'cuda-cache');
    fs.mkdirSync(cudaCacheDir, { recursive: true });
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WHISPERD_TOKEN: token,
      CUDA_CACHE_PATH: cudaCacheDir,
    };

    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const child = spawn(rt.binaryPath!, args, {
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
      }, 120_000);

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
                `[LocalDictation] whisperd ready on http://127.0.0.1:${ev.port} model=${catalogEntry.id} backend=${activeBackend}`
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
            // ignore non-JSON stdout lines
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
          const msg = detail || `whisperd exited (${signal || `code ${code}`})`;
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

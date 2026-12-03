/**
 * Lightweight, bounded in-memory telemetry for mobile & local HTTP/SSE sync.
 *
 * Designed for zero steady-state allocations on hot paths and fixed memory footprint
 * (last 200 latency samples per normalized route; last 8 mobile client rollups).
 */

const MAX_LATENCY_SAMPLES = 200;
const MAX_CLIENT_ROLLUPS = 8;
const MAX_ROUTES = 64;

export interface RouteMetricsSnapshot {
  count: number;
  status2xx: number;
  status304: number;
  status4xx: number;
  status5xx: number;
  rawBytes: number;
  wireBytes: number;
  gzipHits: number;
  gzipEligible: number;
  gzipRatio: number | null;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface SseEventMetricsSnapshot {
  frames: number;
  rawBytes: number;
}

export interface SseMetricsSnapshot {
  activeClients: number;
  activeGzipClients: number;
  activeDeltaClients: number;
  connectCount: number;
  disconnectCount: number;
  backpressureCoalesced: number;
  totalRawBytes: number;
  totalWireBytes: number;
  wireCompressionRatio: number | null;
  transcriptDeltaSent: number;
  transcriptFullSent: number;
  transcriptDeltaBytesSaved: number;
  byEvent: Record<string, SseEventMetricsSnapshot>;
}

export interface ClientSyncMetricsRollup {
  clientId: string;
  receivedAt: number;
  appVersion?: string;
  transport?: string;
  restCount: number;
  restP50Ms: number;
  restP95Ms: number;
  decodeP50Ms: number;
  decodeP95Ms: number;
  sseFrames: number;
  sseChunks: number;
  sseBytes: number;
  sseReconnects: number;
  deltaApplied: number;
  deltaFallback: number;
}

export interface CatalogMetricsSnapshot {
  cached: boolean;
  updatedAt: number | null;
  lastBuildMs: number | null;
  lastBuiltOnWorker: boolean;
}

export interface SyncMetricsSnapshot {
  startedAt: number;
  uptimeMs: number;
  seq: number;
  transports: Record<string, number>;
  routes: Record<string, RouteMetricsSnapshot>;
  sse: SseMetricsSnapshot;
  catalog?: CatalogMetricsSnapshot;
  clients: ClientSyncMetricsRollup[];
}

interface RouteBucket {
  count: number;
  status2xx: number;
  status304: number;
  status4xx: number;
  status5xx: number;
  rawBytes: number;
  wireBytes: number;
  gzipHits: number;
  gzipEligible: number;
  latencies: number[];
  latencyCursor: number;
  maxMs: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return round1(sorted[idx]);
}

/**
 * Collapses high-cardinality route segments & query params into stable metric keys
 * while preserving meaningful mode flags (`?lite=1`, `?compact=1`).
 */
export function normalizeMetricRoute(method: string, url: URL): string {
  let pathname = url.pathname;
  if (/^\/api\/harnesses\/[^/]+\/update\/cancel$/.test(pathname)) {
    pathname = '/api/harnesses/:harness/update/cancel';
  } else if (/^\/api\/harnesses\/[^/]+\/update$/.test(pathname)) {
    pathname = '/api/harnesses/:harness/update';
  }
  const suffixes: string[] = [];
  if (pathname === '/api/bootstrap' && (url.searchParams.get('lite') === '1' || url.searchParams.get('lite') === 'true')) {
    suffixes.push('lite=1');
  }
  if (pathname === '/api/transcript' && (url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true')) {
    suffixes.push('compact=1');
  }
  if (pathname === '/api/events' && (url.searchParams.get('delta') === '1' || url.searchParams.get('delta') === 'true')) {
    suffixes.push('delta=1');
  }
  const suffix = suffixes.length > 0 ? `?${suffixes.join('&')}` : '';
  return `${method.toUpperCase()} ${pathname}${suffix}`;
}

export class SyncMetricsCollector {
  private readonly startedAt = Date.now();
  private routes = new Map<string, RouteBucket>();
  private transports = new Map<string, number>();
  private sseConnectCount = 0;
  private sseDisconnectCount = 0;
  private sseBackpressureCoalesced = 0;
  private sseTotalRawBytes = 0;
  private sseTotalWireBytes = 0;
  private sseTranscriptDeltaSent = 0;
  private sseTranscriptFullSent = 0;
  private sseTranscriptDeltaBytesSaved = 0;
  private sseByEvent = new Map<string, { frames: number; rawBytes: number }>();
  private clientRollups = new Map<string, ClientSyncMetricsRollup>();

  recordRequest(opts: {
    routeKey: string;
    statusCode: number;
    durationMs: number;
    rawBytes: number;
    wireBytes: number;
    gzipped: boolean;
    gzipEligible: boolean;
    transport?: string;
  }): void {
    const transport = opts.transport || 'local';
    this.transports.set(transport, (this.transports.get(transport) ?? 0) + 1);

    let bucket = this.routes.get(opts.routeKey);
    if (!bucket) {
      if (this.routes.size >= MAX_ROUTES) {
        bucket = this.routes.get('OTHER');
        if (!bucket) {
          bucket = this.createBucket();
          this.routes.set('OTHER', bucket);
        }
      } else {
        bucket = this.createBucket();
        this.routes.set(opts.routeKey, bucket);
      }
    }

    bucket.count += 1;
    if (opts.statusCode === 304) bucket.status304 += 1;
    else if (opts.statusCode >= 200 && opts.statusCode < 300) bucket.status2xx += 1;
    else if (opts.statusCode >= 400 && opts.statusCode < 500) bucket.status4xx += 1;
    else if (opts.statusCode >= 500) bucket.status5xx += 1;

    bucket.rawBytes += Math.max(0, opts.rawBytes);
    bucket.wireBytes += Math.max(0, opts.wireBytes);
    if (opts.gzipEligible) bucket.gzipEligible += 1;
    if (opts.gzipped) bucket.gzipHits += 1;

    const ms = Math.max(0, opts.durationMs);
    if (ms > bucket.maxMs) bucket.maxMs = ms;
    if (bucket.latencies.length < MAX_LATENCY_SAMPLES) {
      bucket.latencies.push(ms);
    } else {
      bucket.latencies[bucket.latencyCursor] = ms;
      bucket.latencyCursor = (bucket.latencyCursor + 1) % MAX_LATENCY_SAMPLES;
    }
  }

  recordSseConnect(transport?: string): void {
    this.sseConnectCount += 1;
    const t = transport || 'local';
    this.transports.set(t, (this.transports.get(t) ?? 0) + 1);
  }

  recordSseDisconnect(): void {
    this.sseDisconnectCount += 1;
  }

  recordSseBackpressureCoalesced(): void {
    this.sseBackpressureCoalesced += 1;
  }

  recordSseFrame(event: string, rawBytes: number, gzipped: boolean): void {
    const bytes = Math.max(0, rawBytes);
    this.sseTotalRawBytes += bytes;
    if (!gzipped) {
      this.sseTotalWireBytes += bytes;
    }
    const cur = this.sseByEvent.get(event) ?? { frames: 0, rawBytes: 0 };
    cur.frames += 1;
    cur.rawBytes += bytes;
    this.sseByEvent.set(event, cur);
  }

  recordSseCompressedWireBytes(bytes: number): void {
    if (bytes > 0) this.sseTotalWireBytes += bytes;
  }

  recordSseTranscriptDelivery(kind: 'delta' | 'full', bytesSaved = 0): void {
    if (kind === 'delta') {
      this.sseTranscriptDeltaSent += 1;
      if (bytesSaved > 0) this.sseTranscriptDeltaBytesSaved += bytesSaved;
    } else {
      this.sseTranscriptFullSent += 1;
    }
  }

  recordClientRollup(raw: Record<string, unknown>): ClientSyncMetricsRollup | null {
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim().slice(0, 80) : '';
    if (!clientId) return null;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : undefined);
    const rollup: ClientSyncMetricsRollup = {
      clientId,
      receivedAt: Date.now(),
      appVersion: str(raw.appVersion),
      transport: str(raw.transport),
      restCount: Math.round(num(raw.restCount)),
      restP50Ms: round1(num(raw.restP50Ms)),
      restP95Ms: round1(num(raw.restP95Ms)),
      decodeP50Ms: round1(num(raw.decodeP50Ms)),
      decodeP95Ms: round1(num(raw.decodeP95Ms)),
      sseFrames: Math.round(num(raw.sseFrames)),
      sseChunks: Math.round(num(raw.sseChunks)),
      sseBytes: Math.round(num(raw.sseBytes)),
      sseReconnects: Math.round(num(raw.sseReconnects)),
      deltaApplied: Math.round(num(raw.deltaApplied)),
      deltaFallback: Math.round(num(raw.deltaFallback)),
    };
    this.clientRollups.delete(clientId);
    this.clientRollups.set(clientId, rollup);
    while (this.clientRollups.size > MAX_CLIENT_ROLLUPS) {
      const oldest = this.clientRollups.keys().next().value;
      if (!oldest) break;
      this.clientRollups.delete(oldest);
    }
    return rollup;
  }

  snapshot(live: {
    seq: number;
    activeSseClients: number;
    activeGzipSseClients: number;
    activeDeltaSseClients: number;
    catalog?: CatalogMetricsSnapshot;
  }): SyncMetricsSnapshot {
    const routes: Record<string, RouteMetricsSnapshot> = {};
    for (const [key, b] of this.routes.entries()) {
      routes[key] = {
        count: b.count,
        status2xx: b.status2xx,
        status304: b.status304,
        status4xx: b.status4xx,
        status5xx: b.status5xx,
        rawBytes: b.rawBytes,
        wireBytes: b.wireBytes,
        gzipHits: b.gzipHits,
        gzipEligible: b.gzipEligible,
        gzipRatio: b.rawBytes > 0 ? round1((b.wireBytes / b.rawBytes) * 100) / 100 : null,
        p50Ms: percentile(b.latencies, 50),
        p95Ms: percentile(b.latencies, 95),
        maxMs: round1(b.maxMs),
      };
    }

    const byEvent: Record<string, SseEventMetricsSnapshot> = {};
    for (const [ev, stat] of this.sseByEvent.entries()) {
      byEvent[ev] = { frames: stat.frames, rawBytes: stat.rawBytes };
    }

    const transports: Record<string, number> = {};
    for (const [k, v] of this.transports.entries()) {
      transports[k] = v;
    }

    return {
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      seq: live.seq,
      transports,
      routes,
      sse: {
        activeClients: live.activeSseClients,
        activeGzipClients: live.activeGzipSseClients,
        activeDeltaClients: live.activeDeltaSseClients,
        connectCount: this.sseConnectCount,
        disconnectCount: this.sseDisconnectCount,
        backpressureCoalesced: this.sseBackpressureCoalesced,
        totalRawBytes: this.sseTotalRawBytes,
        totalWireBytes: this.sseTotalWireBytes,
        wireCompressionRatio:
          this.sseTotalRawBytes > 0
            ? round1((this.sseTotalWireBytes / this.sseTotalRawBytes) * 100) / 100
            : null,
        transcriptDeltaSent: this.sseTranscriptDeltaSent,
        transcriptFullSent: this.sseTranscriptFullSent,
        transcriptDeltaBytesSaved: this.sseTranscriptDeltaBytesSaved,
        byEvent,
      },
      ...(live.catalog ? { catalog: live.catalog } : {}),
      clients: Array.from(this.clientRollups.values()),
    };
  }

  private createBucket(): RouteBucket {
    return {
      count: 0,
      status2xx: 0,
      status304: 0,
      status4xx: 0,
      status5xx: 0,
      rawBytes: 0,
      wireBytes: 0,
      gzipHits: 0,
      gzipEligible: 0,
      latencies: [],
      latencyCursor: 0,
      maxMs: 0,
    };
  }
}

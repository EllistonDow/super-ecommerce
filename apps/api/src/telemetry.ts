/**
 * In-process Prometheus telemetry registry and real-time Admin SSE event bus
 * for `@super-ecommerce/api` (`apps/api/src/telemetry.ts`).
 *
 * Zero external dependencies — built exclusively on Web Standard primitives
 * (`Response`, `ReadableStream`, `TextEncoder`, `AbortSignal`).
 */

export interface HttpRequestMetricParams {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly durationUs: number;
}

export interface RpcCallMetricParams {
  readonly procedure: string;
  readonly ok: boolean;
  readonly durationUs: number;
}

export interface HttpMetricSnapshot {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly count: number;
  readonly totalDurationUs: number;
  readonly maxDurationUs: number;
  readonly avgDurationUs: number;
}

export interface RpcMetricSnapshot {
  readonly procedure: string;
  readonly ok: boolean;
  readonly count: number;
  readonly totalDurationUs: number;
  readonly maxDurationUs: number;
  readonly avgDurationUs: number;
}

export interface CustomMetricSample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

export interface TelemetrySnapshot {
  readonly generatedAtIso: string;
  readonly totals: {
    readonly httpRequests: number;
    readonly httpErrors5xx: number;
    readonly rpcCalls: number;
    readonly rpcFailures: number;
  };
  readonly http: readonly HttpMetricSnapshot[];
  readonly rpc: readonly RpcMetricSnapshot[];
  readonly counters: readonly CustomMetricSample[];
  readonly gauges: readonly CustomMetricSample[];
}

interface HttpSeriesEntry {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  count: number;
  totalDurationUs: number;
  maxDurationUs: number;
}

interface RpcSeriesEntry {
  readonly procedure: string;
  readonly ok: boolean;
  count: number;
  totalDurationUs: number;
  maxDurationUs: number;
}

interface CustomSeriesEntry {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
}

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function sanitizeMetricName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new RangeError("Prometheus metric name must be non-empty");
  }
  const normalized = trimmed.replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[a-zA-Z_:]/.test(normalized) ? normalized : `_${normalized}`;
}

function sanitizeLabelName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new RangeError("Prometheus label name must be non-empty");
  }
  const normalized = trimmed.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(normalized) ? normalized : `_${normalized}`;
}

function normalizeLabels(labels?: Readonly<Record<string, string>>): {
  readonly key: string;
  readonly sorted: Record<string, string>;
} {
  if (!labels) {
    return { key: "", sorted: {} };
  }
  const entries = Object.entries(labels)
    .map(([k, v]) => [sanitizeLabelName(k), String(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const sorted: Record<string, string> = {};
  for (const [k, v] of entries) {
    sorted[k] = v;
  }
  return {
    key: entries.length === 0 ? "" : JSON.stringify(entries),
    sorted,
  };
}

function formatLabels(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return "";
  }
  const rendered = entries
    .map(([key, val]) => `${key}="${escapePrometheusLabelValue(val)}"`)
    .join(",");
  return `{${rendered}}`;
}

function sanitizeNonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export class CommerceTelemetryRegistry {
  private readonly httpSeries = new Map<string, HttpSeriesEntry>();
  private readonly rpcSeries = new Map<string, RpcSeriesEntry>();
  private readonly customCounters = new Map<string, Map<string, CustomSeriesEntry>>();
  private readonly customGauges = new Map<string, Map<string, CustomSeriesEntry>>();

  recordHttpRequest(params: HttpRequestMetricParams): void {
    const method = params.method.toUpperCase();
    const route = params.route;
    const status = Math.trunc(params.status);
    const durationUs = sanitizeNonNegativeFinite(params.durationUs);
    const seriesKey = JSON.stringify([method, route, status]);

    const existing = this.httpSeries.get(seriesKey);
    if (existing) {
      existing.count += 1;
      existing.totalDurationUs += durationUs;
      if (durationUs > existing.maxDurationUs) {
        existing.maxDurationUs = durationUs;
      }
      return;
    }

    this.httpSeries.set(seriesKey, {
      method,
      route,
      status,
      count: 1,
      totalDurationUs: durationUs,
      maxDurationUs: durationUs,
    });
  }

  recordRpcCall(params: RpcCallMetricParams): void {
    const procedure = params.procedure;
    const ok = Boolean(params.ok);
    const durationUs = sanitizeNonNegativeFinite(params.durationUs);
    const seriesKey = JSON.stringify([procedure, ok]);

    const existing = this.rpcSeries.get(seriesKey);
    if (existing) {
      existing.count += 1;
      existing.totalDurationUs += durationUs;
      if (durationUs > existing.maxDurationUs) {
        existing.maxDurationUs = durationUs;
      }
      return;
    }

    this.rpcSeries.set(seriesKey, {
      procedure,
      ok,
      count: 1,
      totalDurationUs: durationUs,
      maxDurationUs: durationUs,
    });
  }

  incrementCounter(name: string, labels?: Record<string, string>, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) {
      throw new RangeError(`Counter delta must be a finite non-negative number, got ${delta}`);
    }
    const metricName = sanitizeMetricName(name);
    const { key, sorted } = normalizeLabels(labels);

    let seriesMap = this.customCounters.get(metricName);
    if (!seriesMap) {
      seriesMap = new Map<string, CustomSeriesEntry>();
      this.customCounters.set(metricName, seriesMap);
    }

    const existing = seriesMap.get(key);
    if (existing) {
      existing.value += delta;
    } else {
      seriesMap.set(key, { labels: sorted, value: delta });
    }
  }

  setGauge(name: string, value: number, labels?: Record<string, string>): void {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Gauge value must be finite, got ${value}`);
    }
    const metricName = sanitizeMetricName(name);
    const { key, sorted } = normalizeLabels(labels);

    let seriesMap = this.customGauges.get(metricName);
    if (!seriesMap) {
      seriesMap = new Map<string, CustomSeriesEntry>();
      this.customGauges.set(metricName, seriesMap);
    }

    const existing = seriesMap.get(key);
    if (existing) {
      existing.value = value;
    } else {
      seriesMap.set(key, { labels: sorted, value });
    }
  }

  renderPrometheusMetrics(): string {
    const lines: string[] = [];

    const sortedHttp = [...this.httpSeries.values()].sort((a, b) => {
      if (a.route !== b.route) return a.route < b.route ? -1 : 1;
      if (a.method !== b.method) return a.method < b.method ? -1 : 1;
      return a.status - b.status;
    });

    lines.push("# HELP super_commerce_http_requests_total Total HTTP requests handled by Super Ecommerce API.");
    lines.push("# TYPE super_commerce_http_requests_total counter");
    for (const entry of sortedHttp) {
      const labelStr = formatLabels({
        method: entry.method,
        route: entry.route,
        status: String(entry.status),
      });
      lines.push(`super_commerce_http_requests_total${labelStr} ${entry.count}`);
    }

    lines.push("# HELP super_commerce_http_duration_microseconds_sum Cumulative HTTP request duration in microseconds.");
    lines.push("# TYPE super_commerce_http_duration_microseconds_sum counter");
    for (const entry of sortedHttp) {
      const labelStr = formatLabels({
        method: entry.method,
        route: entry.route,
        status: String(entry.status),
      });
      lines.push(`super_commerce_http_duration_microseconds_sum${labelStr} ${entry.totalDurationUs}`);
    }

    lines.push("# HELP super_commerce_http_duration_microseconds_count Total HTTP request duration observations.");
    lines.push("# TYPE super_commerce_http_duration_microseconds_count counter");
    for (const entry of sortedHttp) {
      const labelStr = formatLabels({
        method: entry.method,
        route: entry.route,
        status: String(entry.status),
      });
      lines.push(`super_commerce_http_duration_microseconds_count${labelStr} ${entry.count}`);
    }

    lines.push("# HELP super_commerce_http_duration_microseconds_max Maximum observed HTTP request duration in microseconds.");
    lines.push("# TYPE super_commerce_http_duration_microseconds_max gauge");
    for (const entry of sortedHttp) {
      const labelStr = formatLabels({
        method: entry.method,
        route: entry.route,
        status: String(entry.status),
      });
      lines.push(`super_commerce_http_duration_microseconds_max${labelStr} ${entry.maxDurationUs}`);
    }

    const sortedRpc = [...this.rpcSeries.values()].sort((a, b) => {
      if (a.procedure !== b.procedure) return a.procedure < b.procedure ? -1 : 1;
      if (a.ok === b.ok) return 0;
      return a.ok ? -1 : 1;
    });

    lines.push("# HELP super_commerce_rpc_calls_total Total RPC calls executed by Super Ecommerce API.");
    lines.push("# TYPE super_commerce_rpc_calls_total counter");
    for (const entry of sortedRpc) {
      const labelStr = formatLabels({
        ok: String(entry.ok),
        procedure: entry.procedure,
      });
      lines.push(`super_commerce_rpc_calls_total${labelStr} ${entry.count}`);
    }

    lines.push("# HELP super_commerce_rpc_duration_microseconds_sum Cumulative RPC call duration in microseconds.");
    lines.push("# TYPE super_commerce_rpc_duration_microseconds_sum counter");
    for (const entry of sortedRpc) {
      const labelStr = formatLabels({
        ok: String(entry.ok),
        procedure: entry.procedure,
      });
      lines.push(`super_commerce_rpc_duration_microseconds_sum${labelStr} ${entry.totalDurationUs}`);
    }

    lines.push("# HELP super_commerce_rpc_duration_microseconds_count Total RPC call duration observations.");
    lines.push("# TYPE super_commerce_rpc_duration_microseconds_count counter");
    for (const entry of sortedRpc) {
      const labelStr = formatLabels({
        ok: String(entry.ok),
        procedure: entry.procedure,
      });
      lines.push(`super_commerce_rpc_duration_microseconds_count${labelStr} ${entry.count}`);
    }

    lines.push("# HELP super_commerce_rpc_duration_microseconds_max Maximum observed RPC call duration in microseconds.");
    lines.push("# TYPE super_commerce_rpc_duration_microseconds_max gauge");
    for (const entry of sortedRpc) {
      const labelStr = formatLabels({
        ok: String(entry.ok),
        procedure: entry.procedure,
      });
      lines.push(`super_commerce_rpc_duration_microseconds_max${labelStr} ${entry.maxDurationUs}`);
    }

    const counterNames = [...this.customCounters.keys()].sort();
    for (const metricName of counterNames) {
      const seriesMap = this.customCounters.get(metricName);
      if (!seriesMap || seriesMap.size === 0) continue;
      lines.push(`# HELP ${metricName} Custom telemetry counter.`);
      lines.push(`# TYPE ${metricName} counter`);
      const entries = [...seriesMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [, entry] of entries) {
        lines.push(`${metricName}${formatLabels(entry.labels)} ${entry.value}`);
      }
    }

    const gaugeNames = [...this.customGauges.keys()].sort();
    for (const metricName of gaugeNames) {
      const seriesMap = this.customGauges.get(metricName);
      if (!seriesMap || seriesMap.size === 0) continue;
      lines.push(`# HELP ${metricName} Custom telemetry gauge.`);
      lines.push(`# TYPE ${metricName} gauge`);
      const entries = [...seriesMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [, entry] of entries) {
        lines.push(`${metricName}${formatLabels(entry.labels)} ${entry.value}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }

  snapshot(): TelemetrySnapshot {
    let httpRequests = 0;
    let httpErrors5xx = 0;
    const http: HttpMetricSnapshot[] = [];

    for (const entry of this.httpSeries.values()) {
      httpRequests += entry.count;
      if (entry.status >= 500 && entry.status < 600) {
        httpErrors5xx += entry.count;
      }
      http.push({
        method: entry.method,
        route: entry.route,
        status: entry.status,
        count: entry.count,
        totalDurationUs: entry.totalDurationUs,
        maxDurationUs: entry.maxDurationUs,
        avgDurationUs: entry.count > 0 ? Math.round(entry.totalDurationUs / entry.count) : 0,
      });
    }

    let rpcCalls = 0;
    let rpcFailures = 0;
    const rpc: RpcMetricSnapshot[] = [];

    for (const entry of this.rpcSeries.values()) {
      rpcCalls += entry.count;
      if (!entry.ok) {
        rpcFailures += entry.count;
      }
      rpc.push({
        procedure: entry.procedure,
        ok: entry.ok,
        count: entry.count,
        totalDurationUs: entry.totalDurationUs,
        maxDurationUs: entry.maxDurationUs,
        avgDurationUs: entry.count > 0 ? Math.round(entry.totalDurationUs / entry.count) : 0,
      });
    }

    const counters: CustomMetricSample[] = [];
    for (const [name, seriesMap] of [...this.customCounters.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      for (const [, entry] of [...seriesMap.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )) {
        counters.push({
          name,
          labels: { ...entry.labels },
          value: entry.value,
        });
      }
    }

    const gauges: CustomMetricSample[] = [];
    for (const [name, seriesMap] of [...this.customGauges.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      for (const [, entry] of [...seriesMap.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )) {
        gauges.push({
          name,
          labels: { ...entry.labels },
          value: entry.value,
        });
      }
    }

    return {
      generatedAtIso: new Date().toISOString(),
      totals: {
        httpRequests,
        httpErrors5xx,
        rpcCalls,
        rpcFailures,
      },
      http,
      rpc,
      counters,
      gauges,
    };
  }
}

export interface AdminSseEvent {
  readonly id: string;
  readonly type: string;
  readonly channel: string;
  readonly summary: string;
  readonly timestampIso: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AdminSseEventInput {
  readonly type: string;
  readonly channel?: string;
  readonly summary: string;
  readonly timestampIso?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AdminSseEventBusOptions {
  readonly maxHistory?: number;
}

export interface CreateSseResponseOptions {
  readonly signal?: AbortSignal;
  readonly heartbeatMs?: number;
  readonly replayLast?: number;
}

function sanitizeSseHeaderField(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function formatSseFrame(event: AdminSseEvent): string {
  const safeId = sanitizeSseHeaderField(event.id);
  const safeType = sanitizeSseHeaderField(event.type);
  return `id: ${safeId}\nevent: ${safeType}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class AdminSseEventBus {
  private readonly maxHistory: number;
  private readonly ringBuffer: (AdminSseEvent | undefined)[];
  private head = 0;
  private size = 0;
  private sequence = 0;
  private readonly subscribers = new Set<(frameBytes: Uint8Array) => void>();
  private readonly encoder = new TextEncoder();

  constructor(options?: number | AdminSseEventBusOptions) {
    const rawMax =
      typeof options === "number" ? options : (options?.maxHistory ?? 100);
    this.maxHistory = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 100;
    this.ringBuffer = new Array<AdminSseEvent | undefined>(this.maxHistory);
  }

  publish(eventInput: AdminSseEventInput): AdminSseEvent {
    const id = String(++this.sequence);
    const event: AdminSseEvent = {
      id,
      type: eventInput.type,
      channel: eventInput.channel ?? "system",
      summary: eventInput.summary,
      timestampIso: eventInput.timestampIso ?? new Date().toISOString(),
      ...(eventInput.metadata !== undefined ? { metadata: eventInput.metadata } : {}),
    };

    if (this.maxHistory > 0) {
      const writeIndex = (this.head + this.size) % this.maxHistory;
      this.ringBuffer[writeIndex] = event;
      if (this.size < this.maxHistory) {
        this.size += 1;
      } else {
        this.head = (this.head + 1) % this.maxHistory;
      }
    }

    if (this.subscribers.size > 0) {
      const frameBytes = this.encoder.encode(formatSseFrame(event));
      for (const subscriber of [...this.subscribers]) {
        subscriber(frameBytes);
      }
    }

    return event;
  }

  /**
   * Returns up to `limit` most recent buffered events in chronological order
   * (oldest to newest among the returned slice).
   */
  recent(limit = 25): AdminSseEvent[] {
    if (this.size === 0 || limit <= 0) {
      return [];
    }
    const count = Math.min(this.size, Math.floor(limit));
    const startOffset = this.size - count;
    const result: AdminSseEvent[] = [];
    for (let i = 0; i < count; i += 1) {
      const idx = (this.head + startOffset + i) % this.maxHistory;
      const item = this.ringBuffer[idx];
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  createSseResponse(params?: CreateSseResponseOptions): Response {
    const signal = params?.signal;
    const heartbeatMs = params?.heartbeatMs ?? 15_000;
    const replayLast = params?.replayLast ?? 25;
    const keepaliveBytes = this.encoder.encode(": keepalive\n\n");

    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (signal?.aborted) {
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
          return;
        }

        let closed = false;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          this.subscribers.delete(pushBytes);
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (signal) {
            signal.removeEventListener("abort", cleanup);
          }
          try {
            controller.close();
          } catch {
            // Controller may already be closed or cancelled.
          }
        };
        cleanupRef = cleanup;

        const pushBytes = (bytes: Uint8Array) => {
          if (closed) return;
          try {
            controller.enqueue(bytes);
          } catch {
            cleanup();
          }
        };

        // Subscribe before replaying or register replay synchronously so no frames are missed.
        if (replayLast > 0) {
          const history = this.recent(replayLast);
          for (const event of history) {
            pushBytes(this.encoder.encode(formatSseFrame(event)));
            if (closed) return;
          }
        }

        this.subscribers.add(pushBytes);

        if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
          heartbeatTimer = setInterval(() => {
            pushBytes(keepaliveBytes);
          }, heartbeatMs);
          if (
            typeof (heartbeatTimer as unknown as { unref?: () => void }).unref === "function"
          ) {
            (heartbeatTimer as unknown as { unref: () => void }).unref();
          }
        }

        if (signal) {
          signal.addEventListener("abort", cleanup, { once: true });
        }
      },
      cancel: () => {
        cleanupRef?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }
}

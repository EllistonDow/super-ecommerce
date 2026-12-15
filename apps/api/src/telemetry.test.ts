import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AdminSseEventBus,
  CommerceTelemetryRegistry,
  type AdminSseEvent,
} from "./telemetry.ts";

function parseSseFrames(raw: string): Array<{
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}> {
  return raw
    .split("\n\n")
    .map((block) => block.trimEnd())
    .filter((block) => block.length > 0)
    .map((block) => {
      const parsed: { id?: string; event?: string; data?: string; comment?: string } = {};
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) {
          parsed.comment = line.slice(1).trim();
        } else if (line.startsWith("id:")) {
          parsed.id = line.slice(3).trim();
        } else if (line.startsWith("event:")) {
          parsed.event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          parsed.data = line.slice(5).trim();
        }
      }
      return parsed;
    });
}

describe("CommerceTelemetryRegistry", () => {
  it("records HTTP requests, RPC calls, custom counters/gauges and formats Prometheus exposition", () => {
    const registry = new CommerceTelemetryRegistry();

    registry.recordHttpRequest({
      method: "get",
      route: "/api/orders",
      status: 200,
      durationUs: 1200,
    });
    registry.recordHttpRequest({
      method: "GET",
      route: "/api/orders",
      status: 200,
      durationUs: 3400,
    });
    registry.recordHttpRequest({
      method: "POST",
      route: "/api/checkout",
      status: 503,
      durationUs: 9800,
    });

    registry.recordRpcCall({
      procedure: "inventory.reserve",
      ok: true,
      durationUs: 450,
    });
    registry.recordRpcCall({
      procedure: "inventory.reserve",
      ok: true,
      durationUs: 900,
    });
    registry.recordRpcCall({
      procedure: "inventory.reserve",
      ok: false,
      durationUs: 1500,
    });

    registry.incrementCounter("super_commerce_outbox_events_total", {
      event_type: "order.created",
    });
    registry.incrementCounter(
      "super_commerce_outbox_events_total",
      { event_type: "order.created" },
      4
    );
    registry.incrementCounter("super_commerce_boot_count");

    registry.setGauge("super_commerce_active_sse_clients", 7, { node: "api-1" });
    registry.setGauge("super_commerce_active_sse_clients", 3, { node: "api-1" });

    const prom = registry.renderPrometheusMetrics();
    assert.equal(prom.endsWith("\n"), true);

    // Core HTTP & RPC headers and series
    assert.match(prom, /^# HELP super_commerce_http_requests_total /m);
    assert.match(prom, /^# TYPE super_commerce_http_requests_total counter$/m);
    assert.match(
      prom,
      /super_commerce_http_requests_total\{method="GET",route="\/api\/orders",status="200"\} 2/
    );
    assert.match(
      prom,
      /super_commerce_http_duration_microseconds_sum\{method="GET",route="\/api\/orders",status="200"\} 4600/
    );
    assert.match(
      prom,
      /super_commerce_http_duration_microseconds_count\{method="GET",route="\/api\/orders",status="200"\} 2/
    );
    assert.match(
      prom,
      /super_commerce_http_duration_microseconds_max\{method="GET",route="\/api\/orders",status="200"\} 3400/
    );

    assert.match(prom, /^# TYPE super_commerce_rpc_calls_total counter$/m);
    assert.match(
      prom,
      /super_commerce_rpc_calls_total\{ok="true",procedure="inventory\.reserve"\} 2/
    );
    assert.match(
      prom,
      /super_commerce_rpc_duration_microseconds_sum\{ok="true",procedure="inventory\.reserve"\} 1350/
    );
    assert.match(
      prom,
      /super_commerce_rpc_duration_microseconds_count\{ok="true",procedure="inventory\.reserve"\} 2/
    );
    assert.match(
      prom,
      /super_commerce_rpc_duration_microseconds_max\{ok="true",procedure="inventory\.reserve"\} 900/
    );
    assert.match(
      prom,
      /super_commerce_rpc_calls_total\{ok="false",procedure="inventory\.reserve"\} 1/
    );

    // Custom counters & gauges
    assert.match(prom, /^# TYPE super_commerce_outbox_events_total counter$/m);
    assert.match(
      prom,
      /super_commerce_outbox_events_total\{event_type="order\.created"\} 5/
    );
    assert.match(prom, /^super_commerce_boot_count 1$/m);

    assert.match(prom, /^# TYPE super_commerce_active_sse_clients gauge$/m);
    assert.match(
      prom,
      /super_commerce_active_sse_clients\{node="api-1"\} 3/
    );

    // Structured snapshot summary
    const snap = registry.snapshot();
    assert.equal(Number.isNaN(Date.parse(snap.generatedAtIso)), false);
    assert.deepEqual(snap.totals, {
      httpRequests: 3,
      httpErrors5xx: 1,
      rpcCalls: 3,
      rpcFailures: 1,
    });
    const ordersSnap = snap.http.find(
      (item) => item.route === "/api/orders" && item.status === 200
    );
    assert.ok(ordersSnap);
    if (!ordersSnap) {
      throw new Error("Expected ordersSnap to be defined");
    }
    assert.equal(ordersSnap.count, 2);
    assert.equal(ordersSnap.totalDurationUs, 4600);
    assert.equal(ordersSnap.maxDurationUs, 3400);
    assert.equal(ordersSnap.avgDurationUs, 2300);
  });

  it("escapes backslashes, newlines, and double quotes in Prometheus label values", () => {
    const registry = new CommerceTelemetryRegistry();

    registry.recordHttpRequest({
      method: "POST",
      route: '/api/search?q="hello\\world"\nnext',
      status: 400,
      durationUs: 500,
    });
    registry.incrementCounter("custom_errors_total", {
      detail: 'line1\n"quoted"\\path',
    });

    const prom = registry.renderPrometheusMetrics();
    assert.equal(
      prom.includes('route="/api/search?q=\\"hello\\\\world\\"\\nnext"'),
      true
    );
    assert.equal(
      prom.includes('detail="line1\\n\\"quoted\\"\\\\path"'),
      true
    );
  });

  it("rejects negative or non-finite counter deltas and non-finite gauge values", () => {
    const registry = new CommerceTelemetryRegistry();
    assert.throws(() => registry.incrementCounter("bad_counter", undefined, -1), RangeError);
    assert.throws(() => registry.incrementCounter("bad_counter", undefined, Number.NaN), RangeError);
    assert.throws(() => registry.setGauge("bad_gauge", Number.POSITIVE_INFINITY), RangeError);
  });
});

describe("AdminSseEventBus", () => {
  it("stores events in a bounded ring buffer with monotonic IDs and chronological recent()", () => {
    const bus = new AdminSseEventBus({ maxHistory: 3 });

    const e1 = bus.publish({ type: "order.created", channel: "us-retail", summary: "One" });
    const e2 = bus.publish({ type: "order.paid", channel: "us-retail", summary: "Two" });
    const e3 = bus.publish({ type: "order.shipped", channel: "eu-retail", summary: "Three" });
    const e4 = bus.publish({
      type: "order.refunded",
      channel: "eu-retail",
      summary: "Four",
      metadata: { orderId: "ord_4" },
    });

    assert.equal(Number(e1.id) < Number(e2.id), true);
    assert.equal(Number(e2.id) < Number(e3.id), true);
    assert.equal(Number(e3.id) < Number(e4.id), true);
    assert.equal(Number.isNaN(Date.parse(e4.timestampIso)), false);
    assert.deepEqual(e4.metadata, { orderId: "ord_4" });

    const recentAll = bus.recent(10);
    assert.deepEqual(
      recentAll.map((e) => e.summary),
      ["Two", "Three", "Four"]
    );
    assert.deepEqual(
      bus.recent(2).map((e) => e.summary),
      ["Three", "Four"]
    );
    assert.deepEqual(bus.recent(0), []);
  });

  it("replays buffered events, streams live events, and sends heartbeat keepalives", async () => {
    const bus = new AdminSseEventBus({ maxHistory: 10 });
    bus.publish({ type: "system.boot", channel: "core", summary: "Booted" });
    bus.publish({ type: "order.created", channel: "us", summary: "Order 101" });

    const ac = new AbortController();
    const res = bus.createSseResponse({
      signal: ac.signal,
      heartbeatMs: 25,
      replayLast: 2,
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(res.headers.get("connection"), "keep-alive");
    assert.equal(bus.subscriberCount(), 1);
    assert.ok(res.body);
    if (!res.body) {
      throw new Error("Expected SSE response body");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Read replayed events
    while (parseSseFrames(buffer).length < 2) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
    }

    const replayed = parseSseFrames(buffer);
    assert.equal(replayed[0]?.id, "1");
    assert.equal(replayed[0]?.event, "system.boot");
    assert.equal((JSON.parse(replayed[0]!.data!) as AdminSseEvent).summary, "Booted");
    assert.equal(replayed[1]?.id, "2");
    assert.equal(replayed[1]?.event, "order.created");

    // Push live event while subscribed
    bus.publish({
      type: "payment.captured",
      channel: "us",
      summary: "Captured $42.00",
      metadata: { amountCents: 4200 },
    });

    // Wait until we see both the live event and at least one keepalive comment.
    // Keep a ref'd timer alive during each read so the unref()'d heartbeat interval can fire.
    const deadline = Date.now() + 1000;
    while (true) {
      const frames = parseSseFrames(buffer);
      const hasLive = frames.some((f) => f.event === "payment.captured" && f.id === "3");
      const hasKeepalive = frames.some((f) => f.comment === "keepalive");
      if (hasLive && hasKeepalive) {
        break;
      }
      const remainingMs = deadline - Date.now();
      assert.ok(remainingMs > 0, `Timed out waiting for live event and keepalive. Buffer:\n${buffer}`);
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error("SSE read timeout")), remainingMs);
        }),
      ]).finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
      });
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
    }

    const allFrames = parseSseFrames(buffer);
    const liveFrame = allFrames.find((f) => f.event === "payment.captured");
    assert.ok(liveFrame?.data);
    if (!liveFrame?.data) {
      throw new Error("Expected liveFrame.data to be defined");
    }
    const parsedLive = JSON.parse(liveFrame.data) as AdminSseEvent;
    assert.equal(parsedLive.id, "3");
    assert.equal(parsedLive.channel, "us");
    assert.deepEqual(parsedLive.metadata, { amountCents: 4200 });

    // Abort signal cleanly closes stream and removes subscriber
    ac.abort();
    assert.equal(bus.subscriberCount(), 0);
    // Drain any already-enqueued chunks and verify stream reaches done === true
    let done = false;
    while (!done) {
      const tail = await reader.read();
      done = tail.done;
    }
    assert.equal(done, true);
  });

  it("cleans up subscriber and heartbeat timer on reader.cancel() and already-aborted signals", async () => {
    const bus = new AdminSseEventBus();

    // 1. Pre-aborted signal never registers a subscriber
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = bus.createSseResponse({
      signal: preAborted.signal,
      heartbeatMs: 20,
    });
    assert.equal(bus.subscriberCount(), 0);
    const preReader = preRes.body!.getReader();
    const preRead = await preReader.read();
    assert.equal(preRead.done, true);

    // 2. reader.cancel() removes subscriber and clears timer without leaks
    const res = bus.createSseResponse({
      heartbeatMs: 20,
      replayLast: 0,
    });
    assert.equal(bus.subscriberCount(), 1);
    const reader = res.body!.getReader();
    await reader.cancel("client disconnected");
    assert.equal(bus.subscriberCount(), 0);

    // Publishing after cancel should be a safe no-op for closed streams
    const evt = bus.publish({ type: "post.cancel", channel: "test", summary: "Safe" });
    assert.equal(evt.id, "1");
    assert.equal(bus.subscriberCount(), 0);
  });
});

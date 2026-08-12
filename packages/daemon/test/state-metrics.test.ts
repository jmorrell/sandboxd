import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";

import { IN_MEMORY_STATE_ROOT, Journal } from "../src/journal/db.js";
import { registerDaemonStateMetrics } from "../src/telemetry/state-metrics.js";

describe("daemon state metrics", () => {
  it("reports bounded zero-valued state series and live RPC totals", async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const provider = new MeterProvider({ readers: [reader] });
    const journal = Journal.open({ stateRoot: IN_MEMORY_STATE_ROOT });
    const dispose = registerDaemonStateMetrics({
      journal,
      connectionCount: () => 3,
      inFlightCallCount: () => 5,
    }, provider.getMeter("sandboxd-state-test"));

    await provider.forceFlush();
    const collected = exporter.getMetrics().flatMap(({ scopeMetrics }) =>
      scopeMetrics.flatMap(({ metrics }) => metrics),
    );
    const metric = (name: string) => collected.find(({ descriptor }) => descriptor.name === name);

    expect(metric("sandboxd.rpc.connections")?.dataPoints[0]?.value).toBe(3);
    expect(metric("sandboxd.rpc.in_flight")?.dataPoints[0]?.value).toBe(5);
    expect(metric("sandboxd.sandbox.count")?.dataPoints.length).toBeGreaterThan(1);
    expect(metric("sandboxd.command.state_count")?.dataPoints.length).toBeGreaterThan(1);
    expect(metric("sandboxd.command.spool_bytes")?.dataPoints[0]?.value).toBe(0);
    expect(metric("sandboxd.checkpoint.count")?.dataPoints.length).toBeGreaterThan(1);
    expect(metric("sandboxd.checkpoint.retained_bytes")?.dataPoints.length).toBeGreaterThan(1);

    dispose();
    await provider.shutdown();
    journal.close();
  });
});

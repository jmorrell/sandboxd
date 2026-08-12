import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";

import { createOperationalMetrics } from "../src/telemetry/operational-metrics.js";

describe("operational metrics", () => {
  it("records bounded dimensions and omits unmeasured pruned bytes", async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 60_000,
    });
    const provider = new MeterProvider({ readers: [reader] });
    const telemetry = createOperationalMetrics(provider.getMeter("sandboxd-test"));

    telemetry.recordRpcCall("future-method", "unexpected-outcome", 4);
    telemetry.recordOperation("future-operation", "failed", true, 5);
    telemetry.recordCommandTerminal({
      state: "succeeded",
      durationMs: 6,
      stdoutBytes: 7,
      stderrBytes: 8,
      retainedBytes: 9,
    });
    telemetry.recordWorkspaceBytes("future-action", 10, 11);
    telemetry.recordCheckpointBytes("future-action", 12);
    telemetry.recordRecovery("failed", 13, "future-phase");
    telemetry.recordMaintenance("partial", 14, 15);
    telemetry.recordRetention("future-kind", 2, 16);

    await provider.forceFlush();
    const metrics = exporter.getMetrics().flatMap(({ scopeMetrics }) =>
      scopeMetrics.flatMap(({ metrics: scope }) => scope),
    );
    const rpc = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.rpc.calls");
    const operation = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.operation.count");
    const command = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.command.count");
    const pruned = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.command.pruned_bytes");
    const workspace = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.workspace.bytes");
    const checkpoint = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.checkpoint.bytes");
    const recovery = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.recovery.count");
    const maintenance = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.maintenance.count");
    const retention = metrics.find(({ descriptor }) => descriptor.name === "sandboxd.retention.pruned");

    expect(rpc?.dataPoints[0]?.attributes).toEqual({ method: "other", outcome: "other" });
    expect(operation?.dataPoints[0]?.attributes).toEqual({
      kind: "other",
      outcome: "failed",
      replayed: true,
    });
    expect(command?.dataPoints[0]?.attributes).toEqual({ state: "succeeded" });
    expect(pruned).toBeUndefined();
    expect(workspace?.dataPoints[0]?.attributes).toEqual({ action: "other" });
    expect(checkpoint?.dataPoints[0]?.attributes).toEqual({ action: "other" });
    expect(recovery?.dataPoints[0]?.attributes).toEqual({
      outcome: "failed",
      "failure.reason": "other",
    });
    expect(maintenance?.dataPoints[0]?.attributes).toEqual({ outcome: "partial" });
    expect(retention?.dataPoints[0]?.attributes).toEqual({ kind: "other" });

    await provider.shutdown();
  });
});

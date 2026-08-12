import { freemem, totalmem } from "node:os";
import { performance } from "node:perf_hooks";

import { metrics } from "@opentelemetry/api";

import {
  INSTRUMENTATION_NAME,
  SERVICE_VERSION,
} from "./attributes.js";

/** Register callbacks only after NodeSDK has installed its global meter provider. */
export function registerRuntimeMetrics(): void {
  const meter = metrics.getMeter(INSTRUMENTATION_NAME, SERVICE_VERSION);

  meter.createObservableGauge("sandboxd.process.memory.usage", {
    description: "Actual memory currently attributed to the sandboxd process",
    unit: "By",
  }).addCallback((result) => {
    const memory = process.memoryUsage();
    result.observe(memory.rss, { kind: "rss" });
    result.observe(memory.heapUsed, { kind: "heap-used" });
    result.observe(memory.external, { kind: "external" });
    result.observe(memory.arrayBuffers, { kind: "array-buffers" });
  });

  meter.createObservableCounter("sandboxd.process.cpu.time", {
    description: "Cumulative CPU time consumed by sandboxd",
    unit: "s",
  }).addCallback((result) => {
    const cpu = process.cpuUsage();
    result.observe(cpu.user / 1_000_000, { kind: "user" });
    result.observe(cpu.system / 1_000_000, { kind: "system" });
  });

  meter.createObservableGauge("sandboxd.process.event_loop.utilization", {
    description: "Node.js event-loop utilization since process start",
    unit: "1",
  }).addCallback((result) => {
    result.observe(performance.eventLoopUtilization().utilization);
  });

  meter.createObservableGauge("sandboxd.host.memory", {
    description: "Host memory visible to the sandboxd process",
    unit: "By",
  }).addCallback((result) => {
    result.observe(totalmem(), { kind: "total" });
    result.observe(freemem(), { kind: "free" });
  });
}

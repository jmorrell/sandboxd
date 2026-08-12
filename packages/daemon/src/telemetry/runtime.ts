import { randomUUID } from "node:crypto";

import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import type { NodeSDKConfiguration } from "@opentelemetry/sdk-node";
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";

import {
  SANDBOXD_ATTRIBUTES,
  SERVICE_NAME,
  SERVICE_VERSION,
  TELEMETRY_SCHEMA_VERSION,
} from "./attributes.js";
import { registerRuntimeMetrics } from "./runtime-metrics.js";
import { registerOperationalMetrics } from "./operational-metrics.js";
export interface TelemetryRuntimeOptions {
  readonly backendName: string;
  readonly backendVersion: string;
  readonly environment?: string;
  readonly instanceId?: string;
}

export interface TelemetryRuntime {
  readonly enabled: boolean;
  shutdown(): Promise<void>;
}

const DISABLED_RUNTIME: TelemetryRuntime = Object.freeze({
  enabled: false,
  shutdown: () => Promise.resolve(),
});

export function telemetryEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment["SANDBOXD_OTEL_ENABLED"] === "1";
}

export function startTelemetryFromEnvironment(
  options: TelemetryRuntimeOptions,
  environment: NodeJS.ProcessEnv = process.env,
): TelemetryRuntime {
  if (!telemetryEnabled(environment)) return DISABLED_RUNTIME;

  // Resource detection is deliberately allowlisted. The default Node
  // detectors include process.executable.path, process.command and
  // process.command_args, all of which can contain host paths or secrets and
  // therefore violate TELEMETRY_SPEC.md §7.
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: SERVICE_NAME,
    [ATTR_SERVICE_VERSION]: SERVICE_VERSION,
    [ATTR_SERVICE_INSTANCE_ID]: options.instanceId ?? randomUUID(),
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]:
      options.environment ?? environment["SANDBOXD_ENVIRONMENT"] ?? "development",
    [SANDBOXD_ATTRIBUTES.schemaVersion]: TELEMETRY_SCHEMA_VERSION,
    [SANDBOXD_ATTRIBUTES.backendName]: options.backendName,
    [SANDBOXD_ATTRIBUTES.backendVersion]: options.backendVersion,
  });

  const configuration: Partial<NodeSDKConfiguration> = {
    autoDetectResources: false,
    resource,
  };
  if (environment["OTEL_TRACES_EXPORTER"] !== "none") {
    configuration.traceExporter = new OTLPTraceExporter();
  }
  if (environment["OTEL_METRICS_EXPORTER"] !== "none") {
    configuration.metricReaders = [new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      cardinalityLimits: { default: 200 },
      exportIntervalMillis: metricExportInterval(environment),
    })];
  }
  if (environment["OTEL_LOGS_EXPORTER"] === "otlp") {
    configuration.logRecordProcessors = [
      new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
    ];
  }

  const sdk = new NodeSDK(configuration);
  sdk.start();
  registerRuntimeMetrics();
  registerOperationalMetrics();
  return {
    enabled: true,
    shutdown: () => boundedShutdown(() => sdk.shutdown(), 5_000),
  };
}

function metricExportInterval(environment: NodeJS.ProcessEnv): number {
  const raw = environment["OTEL_METRIC_EXPORT_INTERVAL"];
  if (raw === undefined || !/^\d+$/u.test(raw)) return 60_000;
  const milliseconds = Number(raw);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 100
    ? milliseconds
    : 60_000;
}

async function boundedShutdown(shutdown: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref();
  });
  await Promise.race([shutdown().catch(() => undefined), timeout]);
  if (timer !== undefined) clearTimeout(timer);
}

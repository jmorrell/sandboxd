import type { Attributes } from "@opentelemetry/api";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const INSTRUMENTATION_NAME = "@sandboxd/daemon";
export const SERVICE_NAME = "sandboxd";
export const SERVICE_VERSION = "0.0.0";

export const SANDBOXD_ATTRIBUTES = Object.freeze({
  main: "main",
  schemaVersion: "sandboxd.telemetry.schema_version",
  backendName: "sandboxd.backend.name",
  backendVersion: "sandboxd.backend.version",
  ownerId: "sandboxd.owner.id",
  sessionId: "sandboxd.session.id",
  commandId: "sandboxd.command.id",
  checkpointId: "sandboxd.checkpoint.id",
  operationId: "sandboxd.operation.id",
  operationKind: "sandboxd.operation.kind",
  operationReplayed: "sandboxd.operation.replayed",
  operationOutcome: "sandboxd.operation.outcome",
  errorCode: "sandboxd.error.code",
  errorReason: "sandboxd.error.internal_reason",
  errorRetryable: "sandboxd.error.retryable",
} as const);

export function definedAttributes(
  entries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>,
): Attributes {
  const attributes: Attributes = {};
  for (const [key, value] of entries) {
    if (value !== undefined) attributes[key] = value;
  }
  return attributes;
}

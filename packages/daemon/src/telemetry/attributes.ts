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
  operationMutexWaitMs: "sandboxd.operation.mutex_wait_ms",
  operationAdmitMs: "sandboxd.operation.admit_ms",
  operationEffectMs: "sandboxd.operation.effect_ms",
  operationResolveMs: "sandboxd.operation.resolve_ms",
  rpcCapability: "sandboxd.rpc.capability",
  rpcConnectionId: "sandboxd.rpc.connection.id",
  rpcSessionSegment: "sandboxd.rpc.session.segment",
  rpcSessionEndReason: "sandboxd.rpc.session.end_reason",
  rpcMethod: "rpc.method",
  rpcOutcome: "sandboxd.rpc.outcome",
  rpcInFlight: "sandboxd.rpc.in_flight",
  rpcLimit: "sandboxd.rpc.limit",
  errorCode: "sandboxd.error.code",
  errorReason: "sandboxd.error.internal_reason",
  errorRetryable: "sandboxd.error.retryable",
  sandboxState: "sandboxd.sandbox.state",
  sandboxStateBefore: "sandboxd.sandbox.state.before",
  sandboxStateAfter: "sandboxd.sandbox.state.after",
  sandboxStateTransition: "sandboxd.sandbox.state.transition",
  sandboxRequestedCpus: "sandboxd.sandbox.requested.cpus",
  sandboxRequestedMemoryMb: "sandboxd.sandbox.requested.memory_mb",
  sandboxRequestedStorageGb: "sandboxd.sandbox.requested.storage_gb",
  sandboxRequestedGuestPorts: "sandboxd.sandbox.requested.guest_ports",
  workspaceGeneration: "sandboxd.workspace.generation",
  workspaceBytes: "sandboxd.workspace.bytes",
  workspaceCompressedBytes: "sandboxd.workspace.compressed_bytes",
  checkpointBytes: "sandboxd.checkpoint.bytes",
  checkpointState: "sandboxd.checkpoint.state",
  checkpointRetainedUntil: "sandboxd.checkpoint.retained_until",
  recoveryFailurePhase: "sandboxd.recovery.failure_phase",
  recoveryOutcome: "sandboxd.recovery.outcome",
  recoveryReclaimedBytes: "sandboxd.recovery.reclaimed_bytes",
  maintenanceOutcome: "sandboxd.maintenance.outcome",
  maintenanceReclaimedBytes: "sandboxd.maintenance.reclaimed_bytes",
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

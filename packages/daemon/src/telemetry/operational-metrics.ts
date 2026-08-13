import { metrics } from "@opentelemetry/api";
import type { Meter, Attributes } from "@opentelemetry/api";

import { INSTRUMENTATION_NAME, SERVICE_VERSION } from "./attributes.js";

/**
 * Metric dimensions are deliberately normalized here. The callers have
 * richer values (notably RPC method strings and operation kinds), but a typo
 * or a future method must never create an unbounded time series.
 */
const RPC_METHODS = new Set([
  "authenticate", "create", "restore", "capabilities", "inspect",
  "exposedPort", "stop", "start", "destroy", "command", "startCommand",
  "listCommands", "putWorkspace", "getWorkspace", "checkpointWorkspace",
  "restoreWorkspaceCheckpoint", "wait", "readOutput", "followOutput", "cancel",
]);

const OPERATION_KINDS = new Set([
  "create", "exec", "cancel", "put-workspace", "checkpoint-workspace", "write-file",
  "restore-checkpoint", "stop", "start", "destroy", "fence-advance", "test-effect",
]);

const RPC_OUTCOMES = new Set(["succeeded", "failed"]);
const OPERATION_OUTCOMES = new Set(["succeeded", "failed", "outcome-unknown"]);
const COMMAND_STATES = new Set(["succeeded", "failed", "canceled", "timeout", "interrupted"]);
const WORKSPACE_ACTIONS = new Set(["upload", "download", "restore"]);
const CHECKPOINT_ACTIONS = new Set(["create", "final", "restore"]);
const PASS_OUTCOMES = new Set(["succeeded", "partial", "failed"]);
const RECOVERY_FAILURE_REASONS = new Set([
  "integrity", "commands", "transitional", "expiry", "reconnect", "gc",
]);
const RETENTION_KINDS = new Set(["checkpoint", "command-output", "operation-ledger"]);

const meterDefaults = () => metrics.getMeter(INSTRUMENTATION_NAME, SERVICE_VERSION);

function bounded(value: string, vocabulary: ReadonlySet<string>): string {
  return vocabulary.has(value) ? value : "other";
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function labels(entries: Record<string, string | boolean>): Attributes {
  return entries;
}

export interface CommandTerminalMetrics {
  readonly state: string;
  readonly durationMs: number;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly retainedBytes: number;
  /** Omit until a retention pass can report this value truthfully. */
  readonly prunedBytes?: number;
}

export interface OperationalMetrics {
  recordRpcCall(method: string, outcome: string, durationMs: number): void;
  recordOperation(kind: string, outcome: string, replayed: boolean, durationMs: number): void;
  recordCommandTerminal(spec: CommandTerminalMetrics): void;
  recordWorkspaceBytes(action: string, expandedBytes?: number, compressedBytes?: number): void;
  recordCheckpointBytes(action: string, bytes: number): void;
  recordRecovery(outcome: string, durationMs: number, failureReason?: string): void;
  recordMaintenance(outcome: string, durationMs: number, reclaimedBytes: number): void;
  recordRetention(kind: string, count: number, bytes: number): void;
}

/**
 * Create the bounded operational instruments on a supplied meter. Supplying
 * a meter is useful for in-memory metric-reader tests; production uses the
 * global meter through {@link registerOperationalMetrics} and the record
 * helpers below.
 */
export function createOperationalMetrics(meter: Meter = meterDefaults()): OperationalMetrics {
  const rpcCount = meter.createCounter("sandboxd.rpc.calls", {
    description: "RPC calls completed by method and outcome",
    unit: "{call}",
  });
  const rpcDuration = meter.createHistogram("sandboxd.rpc.duration", {
    description: "RPC call duration",
    unit: "ms",
  });
  const operationCount = meter.createCounter("sandboxd.operation.count", {
    description: "Operations completed by kind, outcome, and replay status",
    unit: "{operation}",
  });
  const operationDuration = meter.createHistogram("sandboxd.operation.duration", {
    description: "Operation duration including mutex wait",
    unit: "ms",
  });
  const commandCount = meter.createCounter("sandboxd.command.count", {
    description: "Commands reaching a terminal state",
    unit: "{command}",
  });
  const commandDuration = meter.createHistogram("sandboxd.command.duration", {
    description: "Command lifetime through terminal state",
    unit: "ms",
  });
  const stdoutBytes = meter.createHistogram("sandboxd.command.stdout_bytes", {
    description: "Stdout bytes produced by a command",
    unit: "By",
  });
  const stderrBytes = meter.createHistogram("sandboxd.command.stderr_bytes", {
    description: "Stderr bytes produced by a command",
    unit: "By",
  });
  const retainedBytes = meter.createHistogram("sandboxd.command.retained_bytes", {
    description: "Command output bytes retained at terminal state",
    unit: "By",
  });
  const prunedBytes = meter.createHistogram("sandboxd.command.pruned_bytes", {
    description: "Command output bytes pruned by retention",
    unit: "By",
  });
  const workspaceBytes = meter.createHistogram("sandboxd.workspace.bytes", {
    description: "Expanded workspace bytes transferred",
    unit: "By",
  });
  const workspaceCompressedBytes = meter.createHistogram("sandboxd.workspace.compressed_bytes", {
    description: "Compressed workspace bytes transferred",
    unit: "By",
  });
  const checkpointBytes = meter.createHistogram("sandboxd.checkpoint.bytes", {
    description: "Checkpoint archive bytes processed",
    unit: "By",
  });
  const recoveryCount = meter.createCounter("sandboxd.recovery.count", {
    description: "Startup recovery passes completed",
    unit: "{pass}",
  });
  const recoveryDuration = meter.createHistogram("sandboxd.recovery.duration", {
    description: "Startup recovery pass duration",
    unit: "ms",
  });
  const maintenanceCount = meter.createCounter("sandboxd.maintenance.count", {
    description: "Maintenance sweeps completed",
    unit: "{sweep}",
  });
  const maintenanceDuration = meter.createHistogram("sandboxd.maintenance.duration", {
    description: "Maintenance sweep duration",
    unit: "ms",
  });
  const maintenanceReclaimed = meter.createHistogram("sandboxd.maintenance.reclaimed_bytes", {
    description: "Bytes reclaimed by a maintenance sweep",
    unit: "By",
  });
  const retentionCount = meter.createCounter("sandboxd.retention.pruned", {
    description: "Artifacts pruned by retention",
    unit: "{artifact}",
  });
  const retentionBytes = meter.createHistogram("sandboxd.retention.pruned_bytes", {
    description: "Bytes pruned by retention",
    unit: "By",
  });

  return {
    recordRpcCall(method, outcome, durationMs) {
      const attributes = labels({
        method: bounded(method, RPC_METHODS),
        outcome: bounded(outcome, RPC_OUTCOMES),
      });
      rpcCount.add(1, attributes);
      rpcDuration.record(finiteNonNegative(durationMs), attributes);
    },
    recordOperation(kind, outcome, replayed, durationMs) {
      const attributes = labels({
        kind: bounded(kind, OPERATION_KINDS),
        outcome: bounded(outcome, OPERATION_OUTCOMES),
        replayed,
      });
      operationCount.add(1, attributes);
      operationDuration.record(finiteNonNegative(durationMs), attributes);
    },
    recordCommandTerminal(spec) {
      const attributes = labels({ state: bounded(spec.state, COMMAND_STATES) });
      commandCount.add(1, attributes);
      commandDuration.record(finiteNonNegative(spec.durationMs), attributes);
      stdoutBytes.record(finiteNonNegative(spec.stdoutBytes), attributes);
      stderrBytes.record(finiteNonNegative(spec.stderrBytes), attributes);
      retainedBytes.record(finiteNonNegative(spec.retainedBytes), attributes);
      // There is currently no durable per-command pruning result. Do not
      // publish a zero: zero would falsely claim that retention was measured.
      if (spec.prunedBytes !== undefined) {
        prunedBytes.record(finiteNonNegative(spec.prunedBytes), attributes);
      }
    },
    recordWorkspaceBytes(action, expanded, compressed) {
      const attributes = labels({ action: bounded(action, WORKSPACE_ACTIONS) });
      if (expanded !== undefined) workspaceBytes.record(finiteNonNegative(expanded), attributes);
      if (compressed !== undefined) {
        workspaceCompressedBytes.record(finiteNonNegative(compressed), attributes);
      }
    },
    recordCheckpointBytes(action, bytes) {
      checkpointBytes.record(finiteNonNegative(bytes), {
        action: bounded(action, CHECKPOINT_ACTIONS),
      });
    },
    recordRecovery(outcome, durationMs, failureReason) {
      const attributes: Attributes = { outcome: bounded(outcome, PASS_OUTCOMES) };
      if (failureReason !== undefined) {
        attributes["failure.reason"] = bounded(failureReason, RECOVERY_FAILURE_REASONS);
      }
      recoveryCount.add(1, attributes);
      recoveryDuration.record(finiteNonNegative(durationMs), attributes);
    },
    recordMaintenance(outcome, durationMs, reclaimed) {
      const attributes = labels({ outcome: bounded(outcome, PASS_OUTCOMES) });
      maintenanceCount.add(1, attributes);
      maintenanceDuration.record(finiteNonNegative(durationMs), attributes);
      maintenanceReclaimed.record(finiteNonNegative(reclaimed), attributes);
    },
    recordRetention(kind, count, bytes) {
      if (count <= 0 && bytes <= 0) return;
      const attributes = labels({ kind: bounded(kind, RETENTION_KINDS) });
      retentionCount.add(finiteNonNegative(count), attributes);
      retentionBytes.record(finiteNonNegative(bytes), attributes);
    },
  };
}

let globalOperationalMetrics: OperationalMetrics | undefined;

/** Register instruments after NodeSDK has installed its global meter provider. */
export function registerOperationalMetrics(): void {
  globalOperationalMetrics = createOperationalMetrics();
}

export function recordRpcCall(method: string, outcome: string, durationMs: number): void {
  globalOperationalMetrics?.recordRpcCall(method, outcome, durationMs);
}

export function recordOperation(
  kind: string,
  outcome: string,
  replayed: boolean,
  durationMs: number,
): void {
  globalOperationalMetrics?.recordOperation(kind, outcome, replayed, durationMs);
}

export function recordCommandTerminal(spec: CommandTerminalMetrics): void {
  globalOperationalMetrics?.recordCommandTerminal(spec);
}

export function recordWorkspaceBytes(
  action: string,
  expandedBytes?: number,
  compressedBytes?: number,
): void {
  globalOperationalMetrics?.recordWorkspaceBytes(action, expandedBytes, compressedBytes);
}

export function recordCheckpointBytes(action: string, bytes: number): void {
  globalOperationalMetrics?.recordCheckpointBytes(action, bytes);
}

export function recordRecovery(
  outcome: string,
  durationMs: number,
  failureReason?: string,
): void {
  globalOperationalMetrics?.recordRecovery(outcome, durationMs, failureReason);
}

export function recordMaintenance(outcome: string, durationMs: number, reclaimedBytes: number): void {
  globalOperationalMetrics?.recordMaintenance(outcome, durationMs, reclaimedBytes);
}

export function recordRetention(kind: string, count: number, bytes: number): void {
  globalOperationalMetrics?.recordRetention(kind, count, bytes);
}

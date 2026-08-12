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
  "create", "exec", "cancel", "put-workspace", "checkpoint-workspace",
  "restore-checkpoint", "stop", "start", "destroy", "fence-advance", "test-effect",
]);

const RPC_OUTCOMES = new Set(["succeeded", "failed"]);
const OPERATION_OUTCOMES = new Set(["succeeded", "failed", "outcome-unknown"]);
const COMMAND_STATES = new Set(["succeeded", "failed", "canceled", "timeout", "interrupted"]);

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
  };
}

let globalOperationalMetrics: OperationalMetrics | undefined;

function defaultOperationalMetrics(): OperationalMetrics {
  globalOperationalMetrics ??= createOperationalMetrics();
  return globalOperationalMetrics;
}

/** Register instruments after NodeSDK has installed its global meter provider. */
export function registerOperationalMetrics(): void {
  defaultOperationalMetrics();
}

export function recordRpcCall(method: string, outcome: string, durationMs: number): void {
  defaultOperationalMetrics().recordRpcCall(method, outcome, durationMs);
}

export function recordOperation(
  kind: string,
  outcome: string,
  replayed: boolean,
  durationMs: number,
): void {
  defaultOperationalMetrics().recordOperation(kind, outcome, replayed, durationMs);
}

export function recordCommandTerminal(spec: CommandTerminalMetrics): void {
  defaultOperationalMetrics().recordCommandTerminal(spec);
}

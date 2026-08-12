import { metrics } from "@opentelemetry/api";
import type { Meter, ObservableResult } from "@opentelemetry/api";
import { CHECKPOINT_STATES, COMMAND_STATES, SANDBOX_STATES } from "@sandboxd/protocol";

import type { Journal } from "../journal/db.js";
import { INSTRUMENTATION_NAME, SERVICE_VERSION } from "./attributes.js";

interface StateRow {
  readonly state: string;
  readonly count: number;
  readonly bytes?: number;
}

export interface DaemonStateMetricSources {
  readonly journal: Journal;
  readonly connectionCount: () => number;
  readonly inFlightCallCount: () => number;
}

/** Register observable daemon-state gauges and return a shutdown disposer. */
export function registerDaemonStateMetrics(
  sources: DaemonStateMetricSources,
  meter: Meter = metrics.getMeter(INSTRUMENTATION_NAME, SERVICE_VERSION),
): () => void {
  const connections = meter.createObservableGauge("sandboxd.rpc.connections", {
    description: "Open RPC connections",
    unit: "{connection}",
  });
  const inFlight = meter.createObservableGauge("sandboxd.rpc.in_flight", {
    description: "RPC calls currently executing",
    unit: "{call}",
  });
  const sandboxes = meter.createObservableGauge("sandboxd.sandbox.count", {
    description: "Durable sandboxes by state",
    unit: "{sandbox}",
  });
  const commands = meter.createObservableGauge("sandboxd.command.state_count", {
    description: "Durable commands by state",
    unit: "{command}",
  });
  const spoolBytes = meter.createObservableGauge("sandboxd.command.spool_bytes", {
    description: "Command output bytes currently retained",
    unit: "By",
  });
  const checkpoints = meter.createObservableGauge("sandboxd.checkpoint.count", {
    description: "Durable checkpoints by state",
    unit: "{checkpoint}",
  });
  const checkpointBytes = meter.createObservableGauge("sandboxd.checkpoint.retained_bytes", {
    description: "Checkpoint bytes currently retained by state",
    unit: "By",
  });

  const observeConnections = (result: ObservableResult): void => {
    result.observe(sources.connectionCount());
  };
  const observeInFlight = (result: ObservableResult): void => {
    result.observe(sources.inFlightCallCount());
  };
  const observeSandboxes = (result: ObservableResult): void => {
    observeStates(result, SANDBOX_STATES, sources.journal.queryAll<StateRow>(
      `SELECT state, count(*) AS count FROM sandboxes GROUP BY state`,
    ));
  };
  const observeCommands = (result: ObservableResult): void => {
    observeStates(result, COMMAND_STATES, sources.journal.queryAll<StateRow>(
      `SELECT state, count(*) AS count FROM commands GROUP BY state`,
    ));
  };
  const observeSpool = (result: ObservableResult): void => {
    const row = sources.journal.queryOne<{ bytes: number }>(
      `SELECT COALESCE(sum(spool_bytes), 0) AS bytes FROM commands`,
    );
    result.observe(row?.bytes ?? 0);
  };
  const observeCheckpoints = (result: ObservableResult): void => {
    observeStates(result, CHECKPOINT_STATES, sources.journal.queryAll<StateRow>(
      `SELECT state, count(*) AS count FROM checkpoints GROUP BY state`,
    ));
  };
  const observeCheckpointBytes = (result: ObservableResult): void => {
    const rows = sources.journal.queryAll<StateRow>(
      `SELECT state, count(*) AS count, COALESCE(sum(size_bytes), 0) AS bytes
         FROM checkpoints GROUP BY state`,
    );
    const byState = new Map(rows.map((row) => [row.state, row.bytes ?? 0]));
    for (const state of CHECKPOINT_STATES) result.observe(byState.get(state) ?? 0, { state });
  };

  connections.addCallback(observeConnections);
  inFlight.addCallback(observeInFlight);
  sandboxes.addCallback(observeSandboxes);
  commands.addCallback(observeCommands);
  spoolBytes.addCallback(observeSpool);
  checkpoints.addCallback(observeCheckpoints);
  checkpointBytes.addCallback(observeCheckpointBytes);

  return () => {
    connections.removeCallback(observeConnections);
    inFlight.removeCallback(observeInFlight);
    sandboxes.removeCallback(observeSandboxes);
    commands.removeCallback(observeCommands);
    spoolBytes.removeCallback(observeSpool);
    checkpoints.removeCallback(observeCheckpoints);
    checkpointBytes.removeCallback(observeCheckpointBytes);
  };
}

function observeStates(
  result: ObservableResult,
  vocabulary: readonly string[],
  rows: readonly StateRow[],
): void {
  const byState = new Map(rows.map((row) => [row.state, row.count]));
  for (const state of vocabulary) result.observe(byState.get(state) ?? 0, { state });
}

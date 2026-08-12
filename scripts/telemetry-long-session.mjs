import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connect } from "../packages/client/dist/index.js";
import {
  RPC_SOCKET_FILENAME,
  createDaemon,
  createDaemonConfig,
} from "../packages/daemon/dist/index.js";
import { startTelemetryFromEnvironment } from "../packages/daemon/dist/telemetry/runtime.js";

process.env["SANDBOXD_OTEL_ENABLED"] ??= "1";
process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ??= "http://localhost:4318";
process.env["OTEL_EXPORTER_OTLP_PROTOCOL"] ??= "http/protobuf";
process.env["OTEL_TRACES_EXPORTER"] ??= "otlp";
process.env["OTEL_METRICS_EXPORTER"] ??= "otlp";
process.env["OTEL_METRIC_EXPORT_INTERVAL"] ??= "1000";
process.env["OTEL_LOGS_EXPORTER"] ??= "none";

const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-telemetry-long-"));
const socketPath = join(stateRoot, RPC_SOCKET_FILENAME);
const telemetryRuntime = startTelemetryFromEnvironment({
  backendName: "fake",
  backendVersion: "1",
  environment: "local-long-smoke",
});
const daemon = createDaemon({
  backendKind: "fake",
  config: createDaemonConfig({ stateRoot, hostTotalMb: 16_384 }),
  listen: { kind: "unix", socketPath },
  telemetryRuntime,
});

let connection;
try {
  await daemon.start();
  connection = connect({ socketPath });
  const sessionStartedAt = Date.now();
  const control = await connection.authenticate(daemon.grant);
  const created = await control.create({ operationId: "telemetry-long-create" });

  const startCommands = async (prefix, count = 6) => Promise.all(
    Array.from({ length: count }, async (_, index) => created.session.startCommand({
      operationId: `telemetry-long-${prefix}-command-${index}`,
      argv: [
        "/bin/sh",
        "-c",
        `printf 'command-${index}-start\\n'; sleep ${1 + index % 4}; printf 'command-${index}-done\\n'`,
      ],
    })),
  );

  const collectCommands = async (commands) => Promise.all(commands.map(async ({ command }) => {
    await command.inspect();
    await command.wait();
    await command.readOutput({ maxBytes: 64 * 1024 });
  }));

  // Keep the connection open across three 30 s root-span segments. Each
  // segment receives real RPC work so the parent transition is observable.
  await collectCommands(await startCommands("segment-0"));
  await created.session.listCommands();

  const waitUntilSegment = async (segmentStartedAtMs) => {
    const remainingMs = segmentStartedAtMs - (Date.now() - sessionStartedAt);
    if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));
  };
  await waitUntilSegment(32_000);
  await collectCommands(await startCommands("segment-1", 2));
  await waitUntilSegment(64_000);
  await collectCommands(await startCommands("segment-2", 2));
  await created.session.inspect();
  await created.session.destroy({ operationId: "telemetry-long-destroy" });
} finally {
  connection?.close();
  await daemon.stop();
  rmSync(stateRoot, { recursive: true, force: true });
}

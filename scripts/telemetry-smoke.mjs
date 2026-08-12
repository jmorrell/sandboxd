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

const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-telemetry-smoke-"));
const socketPath = join(stateRoot, RPC_SOCKET_FILENAME);
const telemetryRuntime = startTelemetryFromEnvironment({
  backendName: "fake",
  backendVersion: "1",
  environment: "local-smoke",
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
  const control = await connection.authenticate(daemon.grant);
  await control.capabilities();

  const created = await control.create({ operationId: "telemetry-smoke-create" });
  await created.session.inspect();
  await created.session.stop("telemetry-smoke-stop");
  await created.session.stop("telemetry-smoke-stop");
  await created.session.start("telemetry-smoke-start");

  try {
    await created.session.exposedPort(8787);
  } catch {
    // Expected on the fake backend. This deliberately emits a sanitized
    // failure span alongside the success and replay cases.
  }

  await created.session.destroy({ operationId: "telemetry-smoke-destroy" });
} finally {
  connection?.close();
  await daemon.stop();
  rmSync(stateRoot, { recursive: true, force: true });
}

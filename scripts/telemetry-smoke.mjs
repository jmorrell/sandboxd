import { mkdtempSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { connect } from "../packages/client/dist/index.js";
import {
  RPC_SOCKET_FILENAME,
  TestClock,
  createDaemon,
  createDaemonConfig,
} from "../packages/daemon/dist/index.js";
import { startTelemetryFromEnvironment } from "../packages/daemon/dist/telemetry/runtime.js";
import { validateViewerTelemetry } from "./telemetry-viewer-validation.mjs";

process.env["SANDBOXD_OTEL_ENABLED"] ??= "1";
process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ??= "http://localhost:4318";
process.env["OTEL_EXPORTER_OTLP_PROTOCOL"] ??= "http/protobuf";
process.env["OTEL_TRACES_EXPORTER"] ??= "otlp";
process.env["OTEL_METRICS_EXPORTER"] ??= "otlp";
process.env["OTEL_METRIC_EXPORT_INTERVAL"] ??= "1000";
process.env["OTEL_LOGS_EXPORTER"] ??= "none";

const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-telemetry-smoke-"));
const socketPath = join(stateRoot, RPC_SOCKET_FILENAME);
const instanceId = randomUUID();
const startedAtMs = Date.now();
const clock = new TestClock(startedAtMs);
const telemetryRuntime = startTelemetryFromEnvironment({
  backendName: "fake",
  backendVersion: "1",
  environment: "local-smoke",
  instanceId,
});
const daemon = createDaemon({
  backendKind: "fake",
  config: createDaemonConfig({ stateRoot, hostTotalMb: 16_384 }),
  listen: { kind: "unix", socketPath },
  clock,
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

  const expanded = tar([{ path: "src/", type: "5" }, { path: "src/sentinel.txt", data: "workspace" }]);
  const archive = gzipSync(expanded);
  const putRequest = {
    operationId: "telemetry-smoke-put-workspace",
    archiveSha256: createHash("sha256").update(archive).digest("hex"),
    compressedSizeBytes: archive.byteLength,
    expandedSizeBytes: "workspace".length,
    gzip: true,
  };
  await created.session.putWorkspace(putRequest, byteStream(archive));
  await created.session.putWorkspace(putRequest, byteStream(archive));
  await created.session.getWorkspace();
  const checkpoint = await created.session.checkpointWorkspace("telemetry-smoke-checkpoint");
  await created.session.restoreWorkspaceCheckpoint(
    "telemetry-smoke-restore-checkpoint",
    checkpoint.checkpointId,
  );

  const command = await created.session.startCommand({
    operationId: "telemetry-smoke-command",
    argv: ["/bin/sh", "-c", "printf '%s\\n' \"$TELEMETRY_SENTINEL\"; sleep 30"],
    env: { TELEMETRY_SENTINEL: "telemetry-secret-value" },
  });
  await command.command.cancel("telemetry-smoke-cancel");
  await command.command.wait();
  await command.command.readOutput({ maxBytes: 64 * 1024 });

  await created.session.stop("telemetry-smoke-stop");
  await created.session.stop("telemetry-smoke-stop");
  await created.session.start("telemetry-smoke-start");

  clock.advance(60_000);
  await new Promise((resolve) => setTimeout(resolve, 100));

  try {
    await created.session.exposedPort(8787);
  } catch {
    // Expected on the fake backend. This deliberately emits a sanitized
    // failure span alongside the success and replay cases.
  }

  await created.session.destroy({ operationId: "telemetry-smoke-destroy" });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
} finally {
  connection?.close();
  await daemon.stop();
  rmSync(stateRoot, { recursive: true, force: true });
}

const validation = await validateViewerTelemetry({
  instanceId,
  startedAtMs,
  requiredSpanNames: [
    "sandboxd.start",
    "sandboxd.recovery",
    "sandboxd.maintenance",
    "sandboxd.rpc.session",
    "sandboxd.command",
    "sandboxd.stop",
    "sandboxd.rpc SandboxSession.putWorkspace",
    "sandboxd.rpc SandboxSession.checkpointWorkspace",
    "sandboxd.rpc SandboxSession.restoreWorkspaceCheckpoint",
    "sandboxd.rpc Command.cancel",
  ],
  requiredMetricNames: [
    "sandboxd.process.memory.usage",
    "sandboxd.process.cpu.time",
    "sandboxd.process.cpu.utilization",
    "sandboxd.process.event_loop.utilization",
    "sandboxd.host.memory",
    "sandboxd.rpc.calls",
    "sandboxd.operation.count",
    "sandboxd.command.count",
    "sandboxd.command.pruned_bytes",
    "sandboxd.workspace.bytes",
    "sandboxd.checkpoint.bytes",
    "sandboxd.recovery.count",
    "sandboxd.maintenance.count",
    "sandboxd.rpc.connections",
    "sandboxd.sandbox.count",
    "sandboxd.command.state_count",
    "sandboxd.command.spool_bytes",
    "sandboxd.checkpoint.count",
    "sandboxd.checkpoint.retained_bytes",
  ],
  sensitiveValues: ["telemetry-secret-value"],
});
console.log(JSON.stringify(validation));

function byteStream(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function tar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = new TextEncoder().encode(entry.data ?? "");
    const header = new Uint8Array(512);
    writeText(header, 0, 100, entry.path);
    writeOctal(header, 100, 8, entry.type === "5" ? 0o700 : 0o600);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.byteLength);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    writeText(header, 257, 6, "ustar\0");
    writeText(header, 263, 2, "00");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    writeText(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
    const payload = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
    payload.set(data);
    chunks.push(header, payload);
  }
  chunks.push(new Uint8Array(1024));
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function writeText(target, offset, length, value) {
  target.set(new TextEncoder().encode(value).subarray(0, length), offset);
}

function writeOctal(target, offset, length, value) {
  writeText(target, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

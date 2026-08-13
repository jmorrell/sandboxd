# Telemetry

sandboxd emits manually instrumented OpenTelemetry traces and metrics. Traces
are the primary diagnostic signal. Telemetry is best-effort: the SQLite journal
remains authoritative, and telemetry delivery never participates in a durable
state transition.

## Enabling and exporting telemetry

Telemetry is off unless `SANDBOXD_OTEL_ENABLED=1`. Once enabled, sandboxd uses
the OpenTelemetry Node SDK and OTLP/HTTP exporters. Standard OpenTelemetry
environment variables configure the destination and protocol. In particular:

- `OTEL_EXPORTER_OTLP_ENDPOINT` selects the collector (the local smoke scripts
  default to `http://localhost:4318`).
- `OTEL_EXPORTER_OTLP_PROTOCOL` selects the wire protocol (the smoke scripts
  use `http/protobuf`).
- `OTEL_TRACES_EXPORTER=none` disables traces; otherwise sandboxd installs its
  OTLP trace exporter.
- `OTEL_METRICS_EXPORTER=none` disables metrics; otherwise sandboxd installs
  its OTLP metric exporter.
- `OTEL_METRIC_EXPORT_INTERVAL` controls the metric export interval in
  milliseconds. Values below 100 or invalid values fall back to 60 seconds.
- Logs are exported only when `OTEL_LOGS_EXPORTER=otlp`. sandboxd currently
  does not produce an application log stream of its own.
- `SANDBOXD_ENVIRONMENT` sets `deployment.environment.name` when the caller
  does not provide an environment explicitly; the final fallback is
  `development`.

Shutdown first stops the daemon's domain services, then asks the SDK to flush
and shut down. That shutdown wait is capped at five seconds; abrupt process
death may lose buffered telemetry. No sampling policy is embedded in domain
code.

The instrumentation scope is `@sandboxd/daemon` at version `0.0.0`. Metric
cardinality is capped at 200 series per instrument in addition to the bounded
label vocabularies described below.

## Resources and data policy

Automatic Node resource detection is disabled. Every sandboxd signal has only
this resource allowlist:

- `service.name = sandboxd`
- `service.version = 0.0.0`
- a generated or caller-supplied `service.instance.id`
- `deployment.environment.name`
- `sandboxd.telemetry.schema_version = 1`
- `sandboxd.backend.name`
- `sandboxd.backend.version`

This avoids automatic attributes such as executable paths, command lines, and
process arguments. Telemetry must not contain grants or sturdy references,
authentication input, environment values, argv values, guest output, host
paths, raw backend or SQLite errors, archive member names, or workspace and
checkpoint contents.

Errors are represented with the closed protocol error code, retryability, and
an optional sanitized internal reason token. Spans are marked failed without
calling `recordException`, because exception messages and stacks can contain
sensitive data. Opaque IDs are allowed as span attributes for correlation, but
are never used as metric labels.

Guest commands receive a deliberately constructed environment, so sandboxd's
collector endpoint and active trace context are not implicitly propagated into
the guest.

## Trace shape

Every wide event carries the boolean attribute `main = true`; this is the
stable convention for finding the principal spans. Wide spans do not need to
be trace roots.

| Span | Lifetime and relationship |
| --- | --- |
| `sandboxd.start` | Daemon startup through a listening RPC endpoint. Startup recovery is a child when enabled. |
| `sandboxd.stop` | RPC shutdown, maintenance shutdown, state-metric disposal, command-service closure, and journal closure. |
| `sandboxd.recovery` | One complete startup reconciliation. |
| `sandboxd.maintenance` | One expiry and garbage-collection sweep; explicitly starts as a root. |
| `sandboxd.rpc.session` | A bounded segment of one accepted RPC connection. It is the root for calls begun during that segment. |
| `sandboxd.rpc <Capability>.<method>` | One capability method invocation, normally a child of the current connection segment. |
| `sandboxd.command` | Command acceptance through terminal state. It is parented to the current connection segment and linked to its initiating RPC span. |

RPC connection spans rotate every 30 seconds. All segments carry the same
`sandboxd.rpc.connection.id`, an increasing `sandboxd.rpc.session.segment`,
and an end reason of `rotation` or `connection_close`. A call keeps the segment
under which it began even if that segment ends before the call. Calls begun
after rotation use the new root and therefore a new trace ID.

At connection close, the current session segment records in-flight calls at
close, peak in-flight calls, and rejected calls. RPC child spans record the
connection ID, capability, method, outcome, configured concurrency limit, and
in-flight count at admission. Domain operations enrich the same RPC wide span
rather than creating an operation span.

### RPC and operation attributes

As applicable, an RPC span is enriched with:

- `sandboxd.owner.id`, `sandboxd.session.id`, `sandboxd.command.id`,
  `sandboxd.checkpoint.id`, and `sandboxd.operation.id`;
- operation kind, outcome, replay status, mutex wait, and admit/effect/resolve
  durations;
- sandbox state, before/after states, and state transition;
- requested CPU, memory, storage, and guest-port values;
- workspace generation and compressed/expanded byte counts;
- checkpoint size, state, and retention deadline; and
- sanitized error code, retryability, and internal reason.

### Command spans

A command span records opaque owner/session/command/operation identifiers,
argument count, environment-key count, working-directory category, timeout,
launch duration, terminal state, exit or reason code, whether termination
escalated, wall time, stdout/stderr byte counts, retained and pruned bytes, and
retention status. It never records the command arguments, environment values,
working-directory path, or output contents.

The command can outlive the RPC that launched it. Linking it to the initiating
RPC preserves that relationship without making the short RPC span its parent.
If there is no active RPC session, it is a root span.

### Recovery and maintenance spans

Recovery records its outcome and failure phase, plus counts for checkpoint
adoption/abandonment, temporary-file cleanup, command terminalization,
operation recovery, lifecycle recovery, expiry, reconnects, artifact cleanup,
released ports, and reclaimed bytes.

Maintenance records overdue, expired, and failed expirations; final-checkpoint
outcomes; garbage-collection outcome; deleted checkpoints; pruned sandboxes
and commands; reclaimed bytes; and the overall outcome.

## Metrics

Metric dimensions use closed vocabularies. Unknown values are normalized to
`other`, preventing newly introduced method names or result strings from
creating unbounded time series.

### Operational counters and histograms

| Metric | Type | Dimensions |
| --- | --- | --- |
| `sandboxd.rpc.calls` / `sandboxd.rpc.duration` | counter / histogram (ms) | `method`, `outcome` |
| `sandboxd.operation.count` / `sandboxd.operation.duration` | counter / histogram (ms) | `kind`, `outcome`, `replayed` |
| `sandboxd.command.count` / `sandboxd.command.duration` | counter / histogram (ms) | terminal `state` |
| `sandboxd.command.stdout_bytes`, `.stderr_bytes`, `.retained_bytes`, `.pruned_bytes` | histograms (bytes) | terminal `state` |
| `sandboxd.workspace.bytes` / `sandboxd.workspace.compressed_bytes` | histograms (bytes) | `action` (`upload`, `download`, or `restore`) |
| `sandboxd.checkpoint.bytes` | histogram (bytes) | `action` (`create`, `final`, or `restore`) |
| `sandboxd.recovery.count` / `sandboxd.recovery.duration` | counter / histogram (ms) | `outcome`; bounded `failure.reason` when present |
| `sandboxd.maintenance.count` / `.duration` / `.reclaimed_bytes` | counter / histograms | `outcome` |
| `sandboxd.retention.pruned` / `.pruned_bytes` | counter / histogram | artifact `kind` |

A `sandboxd.command.pruned_bytes` datapoint is omitted when no truthful
per-command measurement exists; the implementation does not publish a
synthetic zero.

### Current daemon state

These observable gauges are registered after startup and read the durable
journal (or live RPC server counters) at collection time:

- `sandboxd.rpc.connections` and `sandboxd.rpc.in_flight`;
- `sandboxd.sandbox.count{state}`;
- `sandboxd.command.state_count{state}` and
  `sandboxd.command.spool_bytes`;
- `sandboxd.checkpoint.count{state}` and
  `sandboxd.checkpoint.retained_bytes{state}`.

All known sandbox, command, and checkpoint states are emitted, including
zero-valued series.

### Process and host observations

- `sandboxd.process.memory.usage{kind}`: RSS, heap used, external, and array
  buffer bytes.
- `sandboxd.process.cpu.time{kind}`: cumulative user and system CPU seconds.
- `sandboxd.process.cpu.utilization{kind}`: user and system CPU consumed since
  the preceding observation; values may exceed one core.
- `sandboxd.process.event_loop.utilization`: Node event-loop utilization since
  process start.
- `sandboxd.host.memory{kind}`: total and free host memory visible to the
  process.

Actual CPU and resident-memory use per sandbox is intentionally not emitted.
The current backend interface does not provide measurements with defined units
and freshness, and configured limits are not treated as observations.

## Local validation

Run `otel-desktop-viewer` with its OTLP receiver on port 4318 and UI/JSON-RPC
server on port 8000, then run:

```sh
npm run telemetry:smoke
```

The smoke script configures its OTLP environment defaults, executes lifecycle,
workspace, checkpoint, command cancellation, recovery, maintenance, replay,
and failure paths, and sends a secret sentinel through a guest environment and
output. It then queries the running viewer at `http://localhost:8000/rpc` and
fails unless the expected spans and metric datapoints arrive, every wide span
has `main = true`, only allowlisted resource fields exist, and the sentinel is
absent.

The validator uses `searchTraces`, `searchSpans`,
`searchMetricSummaries`, and `getMetric`. This is preferable to opening the
DuckDB directly while the viewer owns its writer lock. Set a different viewer
endpoint through the validation function's `endpoint` option.

For a visual check of connection rotation and commands crossing session
segments, run:

```sh
npm run telemetry:smoke:long
```

That journey keeps a connection alive through three 30-second segments and
performs commands in each segment. Unlike the main smoke script, it does not
query and assert the viewer contents itself.

Unit tests use in-memory trace and metric exporters to verify wide-span
enrichment, sanitized failures, session rotation, bounded dimensions, and
observable journal state. The local smoke uses the fake backend; real Smol/KVM
validation is run separately on the Debian host.

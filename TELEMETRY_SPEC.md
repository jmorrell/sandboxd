# sandboxd OpenTelemetry contract

Status: implementation contract, schema version 1.

This document defines sandboxd's telemetry units of work, attribute policy,
metric cardinality, and failure semantics. Telemetry is diagnostic and
best-effort. The SQLite journal remains the system of record, and exporter
availability must never change an RPC result or durable transition.

## 1. Design

The primary signal is traces. Each meaningful unit of work emits one wide span
that is enriched as it passes through validation, authority checks, operation
admission, an external effect, and durable resolution. Child spans are reserved
for independently useful external boundaries, not every function call.

Every wide span has `main = true`. Child and detail spans omit the attribute,
making `main = true` the stable query convention for one event per unit of
work.

Logs are allowed when they communicate a process-level fact that has no useful
duration or parent unit of work. They are not a second copy of every span.
Metrics answer exact, predefined operational questions and use only bounded
dimensions.

## 2. Units of work

| Span | Lifetime |
|---|---|
| `sandboxd.rpc.session` | One accepted WebSocket connection through close |
| `sandboxd.rpc <method>` | One concrete capability method invocation |
| `sandboxd.command` | Durable command acceptance through terminal state |
| `sandboxd.recovery` | One complete startup reconciliation |
| `sandboxd.maintenance` | One expiry and retention sweep |
| `sandboxd.start` | Daemon assembly through a listening RPC endpoint |
| `sandboxd.stop` | Shutdown request through drained services and telemetry |

`sandboxd.rpc.session` is the root for calls on one client connection. It and
every child RPC span carry the same generated `sandboxd.rpc.connection.id`.
RPC spans additionally carry the owner, sandbox session, and command IDs once
known, so data remains queryable even if traces are sampled or split.
Connections rotate into 30-second root-span segments; each segment carries a
bounded sequence and end-reason attribute, and every segment and child retains
the same connection ID. Calls already in flight remain children of the
segment that was current when they started.

An RPC span is the main wide event for an RPC-triggered operation. Domain code
enriches that exact span through a handle stored in OpenTelemetry context even
if a child span becomes active. Startup and recovery use a separate trace from
runtime client sessions.

A managed command can outlive the launch RPC. Its lifetime span is a child of
the RPC client-session root and is linked to the exact `startCommand` span that
launched it. Without an RPC session it starts a root span. The parent session
may end before a long command; the command still ends and exports truthfully.
Guest commands never inherit sandboxd's collector endpoint or trace context
implicitly.

## 3. Resource attributes

Every signal includes standard resource attributes where available and:

- `service.name = sandboxd`
- `service.version`
- `service.instance.id`
- `deployment.environment.name`
- `sandboxd.telemetry.schema_version = 1`
- `sandboxd.backend.name`
- `sandboxd.backend.version`

The resource is an explicit allowlist. Node's automatic resource detectors are
disabled because they export `process.executable.path`, `process.command`, and
`process.command_args`, which can contain host paths or secrets. Viewer-backed
acceptance rejects every resource attribute outside the list above.

## 4. Wide RPC attributes

The RPC boundary records the stable method and capability type, transport,
concurrency at admission, duration, and result. As they become known, lower
layers add:

- opaque owner, session, command, checkpoint, and operation identifiers;
- permission and fencing facts;
- operation kind, replay status, and terminal outcome;
- sandbox state before and after;
- requested CPU, memory, storage, and exposed guest ports;
- mutex wait, admit, external-effect, and resolve durations;
- backend name and operation;
- sanitized protocol error code, internal reason token, and retryability.

Identifiers are intentionally high-cardinality span attributes. They are never
metric labels.

## 5. Command attributes

The command lifetime span records identifiers, configured timeout, argument
count, environment-key count, working-directory category, launch duration,
terminal state, exit or reason code, cancellation/escalation path, wall time,
stdout/stderr bytes, retained/pruned bytes, and retention status.

Produced stdout/stderr bytes are counted by the live pump. Retained bytes come
from the durable spool, and already-pruned output is the measured difference
between produced bytes and retained stdout/stderr rows. Future retention is
reported by aggregate retention metrics because an ended span cannot be
truthfully mutated later.

It does not record argv values, environment values, guest output, or raw guest
paths.

## 6. Recovery and maintenance attributes

Recovery records counts by discovered state, repair type, terminalized command,
machine reconnect/missing outcome, adopted/abandoned staging artifact, cleanup
type, and sanitized failure reason. It records per-pass and total duration.

Maintenance records overdue sandboxes, expiration and final-checkpoint
outcomes, retained artifacts pruned by type, bytes reclaimed, sanitized
failures, and sweep duration.

## 7. Errors and sensitive data

Raw exceptions are never passed to `Span.recordException()`. OpenTelemetry
exception conventions include messages and stack traces, which would violate
sandboxd's existing error boundary. A failure records only the closed protocol
error code, retryability, terminal outcome, and sanitized internal reason.

Telemetry must not contain:

- grants, sturdy references, or authentication input;
- environment values or guest output;
- argv values;
- host paths or archive member names;
- raw backend/SQLite errors, messages, or stacks;
- workspace or checkpoint contents.

Exporter errors are not written into the journal and do not affect state.

## 8. Metrics

Initial metrics:

- RPC count and duration by method and outcome;
- operation count and duration by kind, outcome, and replay status;
- command count and duration by terminal state;
- stdout/stderr and retained/pruned byte histograms;
- workspace and checkpoint byte histograms;
- recovery and maintenance count, duration, and sanitized failure reason;
- observable connection, in-flight call, sandbox-state, command-state, spool,
  and checkpoint counts/bytes;
- process resident memory, heap usage, CPU time, and event-loop utilization;
- host total/free memory and process CPU utilization where the runtime exposes
  them truthfully.

Metric labels are closed, bounded vocabularies. They never contain resource
IDs, operation IDs, paths, arbitrary commands, or raw errors.

### Per-sandbox resource usage

Configured per-sandbox CPU and memory limits are recorded immediately because
they are daemon-owned facts. Actual per-sandbox CPU and resident-memory usage
is exported only when a backend provides a documented measurement primitive
with defined units and freshness. `smolmachines` 1.7.7 does not currently
expose such a primitive through sandboxd's public adapter, so schema version 1
does not infer usage from configured limits or host-wide pressure.

The internal backend extension point will return an optional resource sample:
timestamp, CPU seconds or utilization interval, resident memory bytes, and the
measurement source. Fake-backend samples can test aggregation, but the real
metric remains absent until Smol can supply it truthfully.

## 9. Configuration and delivery

The SDK is explicitly enabled and configured with standard `OTEL_*`
environment variables. OTLP/HTTP is the documented local path. Process tests
use a no-op runtime unless they inject an in-memory exporter.

Use batched, bounded processors. Graceful shutdown performs a bounded flush
after domain services stop. SIGKILL loses queued telemetry by design and does
not require journal replay.

No sampling policy is embedded in domain code. Local validation records all
spans. A deployment can use standard SDK head sampling or collector-side tail
sampling later.

## 10. Acceptance

Tests prove one main span per RPC, enrichment across child spans, linked command
lifetimes, truthful outcomes, exporter failure isolation, bounded metric
dimensions, and absence of sentinel secrets.

The end-to-end gate sends OTLP/HTTP to `otel-desktop-viewer`, exercises success,
replay, conflict, failure, cancellation, workspace, checkpoint, recovery, and
maintenance journeys, then queries the persisted DuckDB for completeness,
field distributions, durations, links, and sensitive-data absence. While the
viewer owns the database, validation uses its JSON-RPC API: `searchTraces` and
`searchSpans` for traces, plus `searchMetricSummaries` and `getMetric` for
metrics. Direct DuckDB queries are an offline fallback because the running
viewer holds the database writer lock. The final live gate repeats
representative operations on the Debian Smol/KVM backend.

`npm run telemetry:smoke` owns a unique `service.instance.id`, performs the
viewer JSON-RPC checks itself after shutdown, and fails unless the expected
spans and metric streams for that exact run arrive. It also injects a sentinel
through command environment and output and rejects that value, unexpected
resource fields, or a wide span missing `main = true`.

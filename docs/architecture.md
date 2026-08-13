# Architecture

This document describes the implementation as it exists today. The TypeScript
types and tests remain authoritative when this overview and the code disagree.

## Process and component boundaries

`sandboxd` is a single Node.js daemon. At startup it opens its state directory
and SQLite journal, loads the development grant, constructs a machine backend,
reconciles durable state, starts periodic maintenance, and only then accepts
RPC connections. Shutdown stops accepting RPC work, waits for maintenance,
closes command streams and the journal, and flushes telemetry.

The daemon is divided into a few deliberately narrow layers:

- The Cap'n Web targets translate remote capability calls into domain-service
  requests. They do not own lifecycle state.
- `SandboxService`, `CommandService`, and `WorkspaceService` implement sandbox
  lifecycle, supervised commands, and workspace/checkpoint operations.
- The operation envelope supplies serialization, fencing, idempotency, durable
  transitions, failure sanitization, and recovery seams around external effects.
- `Journal` is the single-writer SQLite system of record. Backend observations,
  command streams, and telemetry do not override it.
- `SandboxBackend` isolates VM mechanics from daemon policy. The production
  implementation adapts smolmachines; the fake runs guest commands as host
  processes and exists only for deterministic tests.

Dependencies such as the clock and fault injector are constructor-injected so
tests exercise the same assembly and real RPC transport as production.

## Durable journal and operations

The journal lives at `<stateRoot>/journal.sqlite3`. It uses WAL mode,
forward-only migrations, `BEGIN IMMEDIATE` write transactions, a busy timeout,
and incremental vacuum after large prunes. The state root is mode `0700` and
daemon-created state files are mode `0600`. Paths owned by the daemon are
checked against symlinks; atomic files are written with exclusive creation,
`fsync`, rename, and directory `fsync`.

The schema records sandboxes, operations, commands and their sequenced output,
sturdy references, checkpoints, structured lifecycle events, and a longer-lived
operation ledger. Raw request parameters are not retained: a canonical SHA-256
hash supports idempotency while environment values remain out of the journal.

Every mutation with an external effect uses a three-phase envelope under a
per-session mutex:

1. **Admit:** one SQLite transaction validates the capability's fencing
   generation, checks or inserts the idempotency record, and moves resources to
   a truthful transitional state.
2. **Effect:** the machine or filesystem operation runs outside SQLite.
3. **Resolve:** a second transaction records the terminal operation result and
   the resulting resource state.

Reusing an operation ID with the same owner, kind, parameters, session, and
generation replays its recorded result. A mismatch is an operation conflict.
Operations returning capabilities persist a descriptor and mint a fresh,
equivalent sturdy reference on replay rather than persisting bearer secrets in
results. If an effect completed but its outcome cannot be established, the
operation becomes `outcome-unknown`; it is not silently retried as though it
were safe.

## Lifecycle, recovery, and maintenance

Sandbox rows use explicit stable and transitional states. Retained-disk and
running-VM admission are separate: stopped sandboxes retain their writable
disk without consuming a running slot or RAM reservation. Creation reserves
both kinds of capacity and a host port before creating a machine. Stop settles commands
before stopping the guest. Explicit destruction settles commands, normally
writes a final workspace checkpoint, deletes the machine, releases its port,
revokes capabilities, and only then marks the sandbox destroyed. Callers may
explicitly discard the workspace; expiry instead treats final checkpoint
failure as best effort and records why it was skipped.

Startup reconciliation finishes before the RPC listener opens. Its ordered
passes:

1. validate durable checkpoint and temporary-file state;
2. terminalize commands interrupted by daemon exit;
3. repair transitional sandbox and workspace states after probing the backend;
4. expire overdue sandboxes before reconnecting them;
5. reconnect remaining live machines; and
6. garbage-collect durable cleanup work and expired artifacts.

Repairs update the affected resource and operation together. Destruction is
idempotent even when a machine is already absent. A machine deletion that does
not settle within its deadline is parked for later recovery instead of being
reported as successful.

While the daemon remains running, a 60-second maintenance loop stops ready
sandboxes after 60 seconds without meaningful activity, preserving their disk.
It separately finds sandboxes whose 30-day activity-based expiry elapsed and
invokes the same destruction path, then performs the same
idempotent retention work as startup recovery. Failures are isolated so one
sandbox cannot prevent the remainder of the sweep; durable cleanup is retried
on the next sweep or restart. Checkpoints and command artifacts default to
seven-day retention, while compact operation-ledger entries default to 90 days.

## Workspaces and checkpoints

`/workspace` is the repository-visible working tree. `/workspace/.sandboxd` is
reserved daemon state and archive validation rejects any input that attempts to
supply it. Imports accept bounded tar or gzip-compressed tar streams, validate
the declared size and digest, reject unsafe paths, links, special files and
oversized expansion, and validate the extracted tree again inside the guest.

Workspace replacement is generation based. Daemon metadata under
`.sandboxd/workspaces` records the current generation, staging files, and an
atomic switch marker. An import or checkpoint restore builds the next tree in
staging, moves the previous user tree aside, installs the new generation, and
atomically advances `current`. The switch marker lets startup recovery finish
an interrupted drain or install and reassert the generation recorded in
SQLite. Downloads archive only user workspace entries.

Checkpoints are gzip-compressed workspace archives stored under the daemon's
host state root, not inside the VM disk. Their journal row moves from `staging`
to `committed` only after a digest-checked file has been atomically installed.
Restoration feeds the same validated generation-switch path as upload. Each
sandbox has a checkpoint byte budget, and retention uses a mark/unlink/finalize
sequence so crashes cannot turn missing files into committed checkpoints.

## Backends and images

`SandboxBackend` exposes persistent-machine creation, connect/probe, stop and
delete, guest file access, short control commands, raw command streams, boot
identity, and test-only resource inspection. Timeout, retry, journaling,
supervision, archive policy, and cleanup remain above this interface.

`SmolLocalBackend` is the production adapter for smolmachines 1.7.7. Machines
have persistent disks but their execution state does not survive daemon exit.
The public SDK cannot open a stopped machine without starting it, so some probe
and teardown paths may briefly start a persisted machine. The fake backend
models the same contract using a temporary host directory and detached host
process groups; it must never be selected as a production fallback.

The long-running daemon accepts only a configured, digest-pinned OCI image and
does not receive Docker socket access. Image preparation is an explicit
operator action. It prefers `.sandbox/Dockerfile`, then a root `Dockerfile`,
and otherwise uses the configured default. Docker builds use the repository
root as context, push to an operator-selected repository, and return the
immutable registry digest for daemon configuration. Dockerfiles and the
`.sandbox` directory must be regular files/directories rather than symlinks.

## Trust and authority boundaries

The current deployment is personal and trusts the operator, repository-defined
Dockerfile, host user, and selected OCI registry. Repository content is still
untrusted as archive input and cannot select daemon resource policy, networking,
images, host paths, or the backend. Guest commands receive a small daemon-owned
base environment plus validated caller entries; secret-like environment names
are rejected.

RPC authority is carried by an initial daemon grant and subsequently by sturdy
references. Resource IDs are identifiers, not authorization. Session fencing
generations invalidate older write capabilities, and destroyed or expired
resources have their references revoked. The development grant and sturdy refs
are bearer secrets and must not enter logs, telemetry, operation results, or
repository state.

The exposed-port facility is currently a daemon-allocated loopback mapping
fixed when the machine is created. It is suitable for the local deployment,
not yet a provider-neutral authenticated HTTPS endpoint.

## Deployment topology

The implemented production topology is local and single-host:

```text
client
  |  Cap'n Web over WebSocket (Unix socket by default; TCP is optional)
  v
sandboxd (Node.js, one SQLite writer)
  |-- state root: journal, grants, command spools, checkpoints
  |-- smolmachines SDK
  v
smolvm persistent machine
  |-- /workspace and daemon-owned .sandboxd metadata
  `-- supervised user command process groups
```

Unix-domain RPC is the default. Optional TCP exists for development and still
uses WebSocket transport; plain HTTP and browser-originated upgrades are
rejected. There is no implemented cloud control plane or Durable Object layer.
Provider portability is pursued at the public capability interface and the
internal backend boundary, without pretending local filesystem paths or
loopback ports are portable deployment primitives.

# sandboxd — milestone-one specification

Status: revision 6 (PoC). This document is the implementation contract for
the first useful local version of `sandboxd`. It is intentionally small and
plain: the daemon is a local adapter around `smolmachines`, not a general
sandbox platform.

The design incorporates the measured `smolmachines` 1.7.7 behavior in
`spikes/SPIKE_A1_3_FINDINGS.md`, `spikes/SPIKE_A1_4_FINDINGS.md`, and
`spikes/SPIKE_A1_7_FINDINGS.md`, with the 1.7.7 rebaseline recorded in
`spikes/SPIKE_A1_9_SMOLMACHINES_1_7_7_FINDINGS.md`, plus the repository-bootstrap decisions in
`SANDBOXD_BUILD_BRIEF.md`,
`REPOSITORY_BOOTSTRAP_NOTES.md`, and `opencode-notes.md`.

## 1. Goal and scope

`sandboxd` is a Node/TypeScript daemon on `debian-mbp`. It owns policy,
authentication, durable state, quotas, workspace storage, and cleanup.
`smolmachines` owns VM creation and guest execution.

The first end-to-end use is a personal OpenCode workflow:

1. Create a persistent guest from the daemon's pinned Node/Wrangler image.
2. Materialize a repository into `/workspace`.
3. Run `npm ci` and development commands in the guest.
4. Run a preview server such as Wrangler and expose guest port 8787 on
   loopback.
5. Preserve and recover uncommitted workspace changes.

There are no external clients yet. The wire API may change freely while this
PoC is being built. The acceptance suite and the test CLI are the first
clients; an OpenCode adapter comes after the real backend works.

Out of scope for this milestone: remote coordination or tunnels, smol cloud,
multi-user isolation, arbitrary host paths or mounts, caller-selected images
or VM resources, caller-selected network policy, PTYs, VM snapshots, forks,
shared dependency caches, automatic snapshotting, CI integrations, Wrangler
remote bindings, and a general GitHub broker.

## 2. Trust and security boundaries

Trusted:

- the daemon, its configuration, and its state directory;
- other processes running as the same host user (this is a single-user PoC);
- the test CLI and the future trusted OpenCode adapter.

Untrusted:

- all guest code, including repository setup scripts, tests, and servers;
- all RPC input;
- uploaded archive contents.

The key invariant is: repository code runs only in the guest VM. The host
daemon may manage the VM and transfer data, but must not run repository
commands in the host namespace. The OpenCode process must start in a neutral
directory and must not load repository-controlled host plugins, MCP servers,
formatters, language servers, or configuration until those paths are audited.

This PoC accepts two local-user limitations: loopback preview ports are
reachable by other local users, and the state directory contains workspace
data protected by Unix permissions rather than encryption. These are not
multi-user security boundaries.

Guest networking is deliberately open for this personal PoC. Any guest code
can reach the public internet and can read any credential placed in its
environment. Do not place provider, Cloudflare, database, SSH private-key, or
general user credentials in the guest. A later personal OpenCode slice may
use one dedicated, limited, expiring GitHub token for the selected repository;
that is an explicit exception, not general secret injection. Before hostile or
multi-user use, add a separate credential/provisioning boundary and network
allowlists.

## 3. Measured local backend facts

The supported real backend is `smolmachines` **1.7.7**, target `"local"`.
These facts constrain the implementation:

- A persistent machine keeps its disk across `stop()`, daemon restart, and
  `Machine.connect(name)`. Guest memory and running processes do not survive.
- Daemon exit kills the local VM and running commands.
- On the local target, `Machine.create({ image })` records the persistent OCI
  image and later `exec()` calls run inside that image. Creation does not pull
  the image implicitly, so the backend calls `pullImage()` before exposing the
  machine as ready.
- SDK file reads/writes and image-backed `exec()` share `/workspace`. Image
  filesystem changes persist across exec and stop/start through the machine's
  overlay. `/tmp`, `/run`, and `/dev/shm` are memory-backed and reset on stop.
- Managed jobs execute directly with Node/npm from the pinned image. The 1.7.4
  workaround that copied the toolchain and dynamic libraries into
  `/workspace/.sandboxd/toolchain` has been removed.
- Each SDK operation still runs one at a time. The daemon therefore keeps
  launch, status, output, and cancel calls short. A user command is detached
  before the launch call returns, so a running job does not occupy the SDK's
  operation queue.
- A fixed guest runner owns each detached job. It writes immutable output
  chunks and atomically replaces a small state file. The daemon reads those
  files with short SDK calls and uses adaptive polling: poll quickly while a
  job is changing, back off while it is idle, and do one final read after it
  becomes terminal.
- The runner is the command's timeout and cancellation boundary. The SDK
  timeout only bounds an individual management call. A VM stop remains the
  hard boundary that kills every job in that VM.
- The SDK reports stdout/stderr data as strings and may emit
  `{ kind: "error", message }`. It has no separate signal or timeout event.
- `stop()` and `delete()` are short management calls once jobs have detached,
  but the daemon must still settle or stop the VM before deleting it.
- An exit code of 124 means timeout only when the daemon's armed deadline has
  passed. Otherwise it is an ordinary user exit code.
- A published port plus `resources.network: true` enables ordinary public
  guest egress. 1.7.7 also accepts top-level `network`, but sandboxd keeps the
  canonical resource field.
- Port mappings are chosen at machine creation and bind on host loopback.
- The default guest is minimal; the supported development image supplies the
  Node/Wrangler toolchain and `git`/`gh`.
- The public Node SDK cannot enumerate machines or open a stopped machine
  without starting it. In this PoC, recovery may briefly start a stopped
  machine to inspect or delete it. A future SDK `open`/`probe` API can remove
  that limitation without changing the sandbox protocol.
- If the runner cannot acknowledge launch before the management-call deadline,
  the command is reported as `launch-failed`.

The fake backend may support signals and more concurrency for fast contract
tests, but capability discovery must expose those differences. Tests must not
make real-backend claims based only on fake behavior.

## 4. Repository layout and architecture

```text
sandboxd/
  packages/protocol/   zod schemas and runtime-neutral interfaces
  packages/daemon/     RPC, policy, journal, backend, workspace handling
  packages/client/     test CLI
  test/contract/        backend-neutral contract tests
  test/integration/     opt-in tests against smolmachines on debian-mbp
  spikes/               measured SDK experiments
  SPEC.md
```

Use one daemon and one Cap'n Web endpoint initially. The logical separation
is:

- control: authentication, creation, lifecycle, quotas, expiry, and refs;
- session: commands, files, output, checkpoints, and preview discovery.

The backend is constructor-injected. `SmolLocalBackend` is the production
backend. `FakeBackend` is test-only and must never be the executable's default
or a silent fallback.

Use Node 24 or newer, SQLite (`node:sqlite`), and Cap'n Web over a Unix socket
by default. A loopback TCP listener is optional and must reject non-loopback
binds and browser-originated requests.

## 5. Capability API

The exact TypeScript names may change during the PoC, but the authority model
must remain capability-based:

```ts
interface Bootstrap {
  authenticate(grant: string): Promise<SandboxControl>;
}

interface SandboxControl {
  create(request: CreateSandboxRequest): Promise<CreatedSandbox>;
  restore(ref: string): Promise<RestoredTarget>;
  capabilities(): Promise<BackendCapabilities>;
}

interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  exec(request: ExecRequest): Promise<CreatedCommand>;
  command(id: string): Promise<Command>;
  putWorkspace(request: PutWorkspaceRequest, archive: ReadableStream<Uint8Array>):
    Promise<WorkspaceRevision>;
  getWorkspace(): Promise<ReadableStream<Uint8Array>>;
  checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint>;
  restoreWorkspaceCheckpoint(operationId: string, checkpointId: string):
    Promise<WorkspaceRevision>;
  preview(): Promise<PreviewInfo>;
  stop(operationId: string): Promise<void>;
  start(operationId: string): Promise<void>;
  destroy(request: { operationId: string; discardWorkspace?: boolean }):
    Promise<DestroyResult>;
}

interface Command {
  inspect(): Promise<CommandInfo>;
  events(options: { after: number }):
    Promise<ReadableStream<CommandEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}
```

All inputs are strict zod-validated schemas with bounded sizes. IDs and
references are opaque. Every mutation has a caller-supplied `operationId`.
`operationId` is scoped to the authenticated owner and is idempotent: replay
with the same kind, resource, and parameter hash returns the recorded result;
reuse with different parameters returns `operation-conflict`.

`restore` is available only after authentication. A sturdy reference is valid
only for its owner and while unexpired and unrevoked. All failures to
restore a reference return `invalid-reference`; do not reveal whether it was
unknown, expired, revoked, or owned by someone else.

Permissions are closed and checked on every public method. A command handle
cannot escape its session. Fencing a session ends write authority for all
older-generation references, including command refs; those refs may restore
read-only access to inspect, output, and workspace reads.

## 6. Wire behavior and capabilities

Command events are a strict union:

```ts
{ sequence: number; kind: "stdout" | "stderr"; data: Uint8Array }
{ sequence: number; kind: "exit"; exitCode: number }
{ sequence: number; kind: "error"; reasonCode: CommandReasonCode }
```

The daemon assigns contiguous sequences starting at 1 and persists output
before publishing it. Clients resume from a sequence cursor. Output is
bounded; old events may be pruned, in which case the client receives the
earliest retained sequence.

`BackendCapabilities` must explicitly report unsupported behavior rather than
omitting it. The real local backend reports, at minimum:

```ts
{
  protocolVersion: 1,
  backend: { id: "smol-local", version: "1.7.7" },
  lifecycle: {
    persistentDisk: true, stopStart: true,
    memorySuspend: false, vmSnapshot: false, fork: false
  },
  process: {
    exec: true, streamingOutput: true, outputReplay: true,
    stdin: false, signals: true, pty: false,
    survivesDaemonRestart: false
  },
  ingress: {
    mode: "predeclared-loopback",
    http: true, websocket: true, rawTcp: true,
    authenticated: false, wakeOnRequest: false
  },
  network: {
    guestEgress: "unrestricted",
    hostnameAllowlist: false, cidrAllowlist: false
  },
  secrets: { injection: false },
  limits: { maxConcurrentCommandsPerSandbox: 8 }
}
```

The fake backend reports its own values. Both backends use the same managed-job
contract; backend-specific behavior must still be reported explicitly.

Errors use a closed, sanitized set such as `invalid-argument`,
`invalid-reference`, `invalid-state`, `operation-conflict`, `fenced`,
`not-found`, `host-capacity`, `limit-exceeded`, `cursor-pruned`,
`subscriber-lagged`, `backend-failure`, and `outcome-unknown`. Raw SDK errors,
stack traces, host paths, environment values, archive member names, grants,
and full references never leave the daemon or its logs.

## 7. Creation and VM configuration

Infrastructure policy belongs to the daemon. A caller does not choose an
image, CPU, memory, disk, host port, or network policy. The PoC may expose a
small named profile (for example `node-wrangler-preview`) rather than raw
resource fields.

The initial profile is fixed in daemon configuration:

```ts
await Machine.create({
  name: `sbx-${displayName}`,
  image: PINNED_NODE_WRANGLER_IMAGE,
  persistent: true,
  resources: {
    cpus: 2,
    memoryMb: 3072,
    network: true,
  },
  ports: [{ host: allocatedLoopbackPort, guest: 8787 }],
}, { target: "local" });
```

The image reference is daemon-owned and immutable/pinned. The daemon allocates
machine names and loopback ports, journals both before creating the machine,
and cleans up any machine or port left by a failed create. Start with at most
two guests, subject to host capacity.

## 8. Durable state and lifecycle

The state root is `~/.local/state/sandboxd`, mode 0700; files are 0600,
opened without following symlinks. SQLite uses WAL and forward-only schema
migrations. Workspace archives, command output, and checkpoints are stored
outside the database with content digests and atomic temp-file renames.

At minimum, journal:

- sandboxes: owner, machine/display names, profile, lifecycle state, fencing
  generation, workspace generation, port, TTL, and last error;
- operations: owner, operation ID, kind, resource, parameter hash, generation,
  state, and result;
- commands: argv, cwd, environment names (never values), timeout, state,
  terminal result, reason, and output cursor/spool metadata;
- sturdy refs and permission policy;
- workspace revisions and checkpoint files;
- a compact operation ledger retained after normal artifact pruning so replay
  never silently runs an operation twice.

The lifecycle is:

```text
creating -> ready <-> stopped -> destroying -> destroyed
creating -> failed
ready|stopped -> expired -> destroying
```

Default TTL is four hours, maximum 24 hours, checked by a durable-clock
sweeper. Expiry destroys a sandbox; it is not suspend.

Every mutation uses an admit/effect/resolve sequence under one per-session
mutex:

1. Admit in SQLite: check owner, state, fencing generation, limits, and
   idempotency; record `running` and a transitional state.
2. Perform the SDK or filesystem effect.
3. Resolve in SQLite with the terminal result and final resource state.

The generation check is part of the admitting SQL update. A later fence blocks
old writers before they reach the backend. Closing a socket or RPC stub does
not stop a VM or command.

On daemon restart, reconcile every non-terminal row. Mark commands that cannot
survive restart as interrupted with `daemon-restart`; never relaunch or adopt a
detached job. The VM dies with the daemon, so the runner is not a durable
service across daemon restarts.
Reconnect persistent machines with `Machine.connect(name, { target: "local" })`.
Because 1.7.7 has no non-starting probe, cleanup after a daemon restart may
briefly boot a stopped machine before stopping or deleting it.
Repair or fail in-progress workspace/checkpoint operations, expire overdue
sandboxes, and garbage-collect machines/disks/ports for terminal rows. Missing
machines are handled as an idempotent cleanup result.

Destroy first enters `destroying`, which blocks new writes. It then asks the
runner to stop jobs cooperatively, waits for the bounded result, takes a final
checkpoint, stops and deletes the machine, releases the port, and records the
result. VM stop is the hard containment boundary, but it is not evidence that
an individual cancel succeeded. Explicit destroy is safe by default: if
cooperative cancellation or the final checkpoint fails, leave the sandbox
intact and report the failure. `discardWorkspace: true` is the deliberate escape hatch.
Expiry may proceed best-effort so abandoned sandboxes do not accumulate.

## 9. Commands

Validate before journaling: non-empty argv, no NULs, bounded argument and
environment sizes, a normalized absolute cwd at or below `/workspace`, and a
daemon maximum timeout (initially 1800 seconds). Reject environment names such
as `PATH`, `LD_*`, `BASH_ENV`, `IFS`, and `SHELLOPTS`.

Every user command is a managed job. There is no foreground/background mode.
`startCommand` makes short SDK calls that submit the argv, start the fixed
daemon-owned guest runner, wait for its launch acknowledgement, and return a
`Command`. The command remains live in the guest after that call returns. The
old `exec` name is a temporary PoC alias.

The runner receives the user argv as data, not as shell text. It creates a
separate process group, writes bounded immutable event chunks, and atomically
replaces its state file. State includes the launch result, deadline, exit code,
and terminal reason. The daemon never treats a missing or stale state file as
success.

`Command.events()` and `Command.inspect()` use the short management calls and
adaptive polling described in §3. `Command.wait()` waits for terminal state
and returns the final `CommandInfo`; it does not start a second execution path.

Cancellation is cooperative: `cancel` records a request, and the runner asks
the process group to terminate and records the resulting terminal state. A
runner that cannot respond is not reported as successfully canceled. Stop and
destroy may use VM stop as their hard boundary after the bounded cooperative
cancel wait.

The daemon timeout is enforced by the runner, while SDK timeouts bound each
launch, poll, or cancel call. Preserve an ordinary user exit code of 124; only
the runner's recorded deadline reason means `timeout`. A failed management
call or missing terminal state becomes a closed failure or `outcome-unknown`,
never inferred success.

The command state machine is:

```text
accepted -> running -> succeeded|failed|canceled|timeout|interrupted
```

Each terminal state is committed once with its final event. A runner or
management error is mapped to a closed reason code (`launch-failed`, `timeout`, `canceled`,
`daemon-restart`, `guest-stop`, or `stream-lost`). Keep output in a bounded
durable spool and apply backpressure; slow subscribers do not hold the session
mutex forever.

### Managed services

The same runner handles short commands and long-running services. Wrangler is
started as a managed job, so later commands, file transfers, polling, and
preview checks can use the machine while it runs. The runner is deliberately
small: launch, bounded output, status/wait, timeout, and cooperative cancel.
It is not SSH, a PTY system, or general orchestration.

## 10. Workspace and checkpoints

The authoritative editable tree is persistent guest storage at `/workspace`;
never use a host bind mount. `putWorkspace` and `getWorkspace` transfer a
versioned archive. Before extraction, reject absolute paths, `..` traversal,
devices, unsafe links, excessive entries, excessive size, and excessive
extraction time. The same workspace boundary applies to command cwd and file
operations.

A1.4 verified that public SDK `readFile` and `writeFile` calls see the base
guest filesystem and survive stop/reconnect. A1.8 verified that `/workspace`
is also visible during a finite `run(image, argv)` call. Use the public file
API to stage archive bytes. Do not reach through the SDK to Smol's host
storage layout.

`/workspace/.sandboxd` is reserved for daemon-owned runtime files, including
live job state. Workspace upload rejects that
top-level name, and downloads/checkpoints exclude it. User code can still
modify it because commands share the same single-tenant workspace;
per-command cancellation is therefore cooperative. VM stop/delete remains
the hard containment boundary.

The 1.7.7 image path exposes `/workspace` as a persistent mount, so its root
cannot be replaced by a symlink. Workspace generations instead live on that
same filesystem under `.sandboxd/workspaces`. Activation quiesces commands,
writes a durable switch marker, and renames top-level entries through the old
and new generation directories. A completed RPC observes the whole new tree;
after a crash, startup recovery finishes the recorded switch and then restores
the journaled generation before accepting calls. A checkpoint contains
uncommitted files plus enough metadata to restore the workspace; a Git commit
alone is not a checkpoint. Store a digest, byte size, state, and retention time
in SQLite. Checkpoints are written to a staging file, verified, atomically
finalized, then marked committed. Recovery adopts only complete, digest-valid
staging files and removes partial files.

Checkpoint and archive limits are daemon-owned. Create and transfer admission
requires adequate state-volume space; a full volume fails the whole operation,
not half of it.

## 11. Bootstrap, networking, and preview

The first supported repository environment uses the daemon-owned pinned
Node/Wrangler OCI image. After source materialization, run one fresh `npm ci`
inside each new sandbox. Dependencies persist across ordinary stop/start and
daemon recovery. Do not add shared caches or prepared golden VMs in this PoC.

For the personal deployment, `.sandbox/Dockerfile` or a repository-root
`Dockerfile` is trusted build input and may define a repository-specific image.
When both exist, `.sandbox/Dockerfile` wins; either build uses the repository
root as its context. The preparation step builds it, resolves the result to a
digest, and hands that digest to daemon-owned configuration; callers still do
not submit arbitrary OCI references to `Machine.create`. Provider-specific
machine definition formats are not part of the repository contract: sandboxd
retains its resource, port, mount, secret, network, and lifecycle policy.
`.sandboxd` remains reserved and cannot hold repository configuration.

`sandboxd-admin prepare-image` implements the Dockerfile path outside the
long-running daemon. It accepts a trusted repository root, a pinned fallback,
a tag-free registry repository, and a Linux platform; Buildx pushes the result
and the command returns the registry's immutable manifest digest. If neither
Dockerfile exists, it returns the fallback unchanged. A symlinked `.sandbox`
directory or Dockerfile, or any repository-root `.sandboxd` path, is rejected.
This keeps Docker credentials and the Docker socket out of the service while
preserving daemon-owned image selection.

The preview server must listen on `0.0.0.0:8787`. The daemon returns the
allocated loopback URL and mapped guest port. The mapping is fixed at create,
unauthenticated, and does not wake a stopped VM. A preview URL is not a
general port-forwarding capability.

## 12. Acceptance test

The milestone is complete when the real smol-local integration suite proves:

1. Authentication and capability discovery show the pinned backend, open-egress
   PoC mode, cooperative signals, and the daemon's managed-job limit.
2. Creation uses only the daemon-owned profile, persistent disk, image, and
   loopback port; a second guest is rejected at the configured capacity.
3. A guest command runs from structured argv, streams stdout/stderr, replays
   output by cursor, and never executes on the host.
4. Multiple managed jobs obey the daemon's job limit while short SDK
   management calls remain serial on the machine.
5. The runner enforces command deadlines, cancellation is cooperative, and VM
   stop is the hard boundary; exit 124 is classified from runner state, not
   guessed from an SDK call.
6. Workspace upload, edits, checkpoint, restore, download, and archive
   validation work across stop/start and daemon restart.
7. A preview on port 8787 is reachable through loopback and guest commands
   have public egress using `resources.network: true`.
8. Replayed operations return their recorded result and parameter conflicts do
   not repeat effects.
9. Restart reconciliation reports interrupted commands, reconnects persistent
   machines, repairs staging checkpoints, expires overdue sandboxes, and
   cleans up missing/failed machines.
10. Destroy checkpoints by default, honors explicit discard, is idempotent,
    requests cooperative job cancellation, and uses VM stop as its hard
    boundary.
11. References enforce owner, permissions, expiry, and fencing; old refs can
    read but cannot write after a fence.
12. The fake backend runs the same contract tests without becoming the
    executable's fallback.

The real backend cannot implement the fake backend's machine-enumeration test
hooks with the public 1.7.7 SDK. Real cleanup is verified through create,
connect, and delete behavior instead of an incomplete process-local list.

## 13. Next work and implementation order

The current checkpoint has lifecycle, journal/recovery, the 1.7.7 smol-local
adapter, detached managed commands, the workspace/checkpoint slice, runtime
expiry/retention maintenance, and the complete fake/real acceptance gate:

1. Reserve `.sandboxd` and implement safe archive validation.
2. Implement atomic workspace generations for upload/download.
3. Implement checkpoint creation, restore, retention, and crash recovery.
4. Integrate final checkpoint behavior with safe destroy.

The fake, local-mac, and `debian-mbp` suites cover those mechanics. The
deterministic repository fixture also passes materialization, a fresh guest
`npm ci`, and the Wrangler preview smoke test. It contains a trusted root
Dockerfile suitable for the explicit image-preparation path. The remaining
work is to build the thin OpenCode adapter in a neutral host directory,
including the personal dedicated GitHub-token exception only when its
redaction, scope, expiry, and revocation behavior are explicit.

Repository materialization intentionally does not interpret provider-specific
machine definitions. The portable paths are the configured default image and
an operator-prepared OCI image built from a trusted `.sandbox/Dockerfile` or
root Dockerfile.

## 14. Decisions still open

- Which registry repository will hold personal Dockerfile builds. The
  acceptance suite can continue to pin the architecture-specific upstream
  Node manifest when exercising the no-Dockerfile/default path.
- The exact dedicated GitHub token type and provisioning path for the later
  personal OpenCode slice.
- Post-milestone only: benchmark a secret-free prepared golden and repeated
  local `forkBatch()` fan-out. Milestone one continues to report `fork: false`.
- The final numeric limits for output, workspace, checkpoints, transfer size,
  and host capacity after real integration measurements.

These are implementation questions, not reasons to weaken the host/guest
boundary or to claim unsupported behavior.

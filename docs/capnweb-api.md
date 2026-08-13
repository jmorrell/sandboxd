# Cap'n Web capability API

This document describes the capability API served by the current `sandboxd`
daemon and wrapped by `@sandboxd/client`. It is an implementation reference,
not a proposed provider-neutral API.

## Connection and authentication

The daemon serves Cap'n Web over WebSocket. Its default listener is the Unix
socket `<stateRoot>/rpc.sock`; the Node client connects with a `ws+unix:` URL.
An optional TCP listener binds only to `127.0.0.1` (port 7411 by default).
Plain HTTP requests are rejected, as are WebSocket requests carrying an
`Origin` header, so this endpoint is not a browser API.

Each connection begins with one ambient capability:

```ts
interface Bootstrap {
  authenticate(grant: string): Promise<SandboxControl>;
}
```

The development grant is a 32-byte random value encoded as 43 base64url
characters. It is created at `<stateRoot>/dev-grant` with mode `0600`, or may
be supplied to the client through `SANDBOXD_GRANT`. Authentication uses a
fixed-size constant-time comparison. Five failed attempts on one connection
cause a 30-second lockout; failures all appear as `invalid-reference`.

The current authenticated principal is `dev`. A process running as the same
OS user can read the grant, so the grant separates OS users and prevents
accidental remote access; it is not a boundary against same-user processes.

Transport limits are 16 concurrent connections, 32 executing RPC calls per
connection, and 1 MiB per Cap'n Web message. Workspace byte streams have their
own limits. A connection owns its authentication limiter, call limiter, and
telemetry session.

## Capability graph

```text
Bootstrap
  authenticate(grant)
    -> SandboxControl
         create(request) -> SandboxSession + session sturdy ref
         listSandboxes(filter)
         open(sessionId)  -> SandboxSession
         restore(ref)    -> SandboxSession or Command
         capabilities()

SandboxSession
  startCommand(request) -> Command + command sturdy ref
  command(commandId)    -> Command
```

Possession of a live object grants only the permissions recorded for the
sturdy ref from which it was constructed. Pass-by-value inputs are validated
against strict Zod schemas at the RPC boundary.

## Public methods

### `SandboxControl`

```ts
interface SandboxControl {
  create(request: CreateSandboxRequest): Promise<CreatedSandbox>;
  listSandboxes(request?: ListSandboxesRequest): Promise<SandboxSummary[]>;
  open(sessionId: string): Promise<OpenedSandbox>;
  restore(ref: string): Promise<RestoredTarget>;
  capabilities(): Promise<BackendCapabilities>;
}

interface CreatedSandbox {
  session: SandboxSession;
  sessionRef: string;
  info: SandboxInfo;
}

type RestoredTarget =
  | { kind: "session"; session: SandboxSession; info: SandboxInfo }
  | { kind: "command"; command: Command; info: CommandInfo };
```

`create` accepts `{ operationId, ttlSeconds?, exposePorts?, description?, repository?, tags? }`. TTL defaults to
30 days and must not exceed 30 days. Meaningful activity refreshes that expiry
window. `exposePorts`, when present, contains
at most `{ guest: 8787 }`. The result includes both a live session capability
and its durable sturdy ref.

Creation may also set `description`, `repository`, and bounded string `tags`.
`listSandboxes` returns summaries owned by the authenticated principal, ordered
by recent activity. Repository matching is exact; every requested tag key and
value must match. Optional state filters are also supported. `open` returns a
new full-permission live session capability for an owned, non-destroyed
sandbox without minting or disclosing a sturdy ref.

`restore` is available only after authentication. It returns a fresh target
after checking the opaque ref, owner, revocation, and expiry. Malformed,
unknown, wrong-owner, revoked, and expired refs are indistinguishable to the
caller and return `invalid-reference`.

`capabilities` returns a complete, startup-validated `BackendCapabilities`
object. Clients reject protocol versions they do not recognize. The object
reports the backend id and version; lifecycle, process, workspace, ingress,
network, and secrets features; and configured sandbox and command limits.
Unsupported boolean features are explicitly `false`.

```ts
interface BackendCapabilities {
  protocolVersion: 1;
  backend: { id: "smol-local" | "fake"; version: string };
  lifecycle: {
    persistentDisk: boolean; stopStart: boolean; memorySuspend: boolean;
    vmSnapshot: boolean; fork: boolean;
  };
  process: {
    exec: boolean; streamingOutput: boolean; outputReplay: boolean;
    stdin: boolean; signals: boolean; pty: boolean;
    survivesDaemonRestart: boolean;
  };
  workspace: {
    archiveTransfer: boolean; checkpoint: boolean;
    maxTransferBytes: number; maxCheckpointBytes: number;
  };
  ingress: {
    mode: "none" | "predeclared-loopback";
    http: boolean; websocket: boolean; rawTcp: boolean;
    authenticated: boolean; wakeOnRequest: boolean;
  };
  network: {
    guestEgress: "disabled" | "unrestricted";
    hostnameAllowlist: false; cidrAllowlist: false;
  };
  secrets: { injection: false };
  limits: {
    maxRetainedSandboxes: number; maxRunningSandboxes: number;
    maxCommandSeconds: number;
    maxConcurrentCommandsPerSandbox: number;
  };
}
```

### `SandboxSession`

```ts
interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  updateMetadata(request: UpdateSandboxMetadataRequest): Promise<SandboxInfo>;
  startCommand(request: ExecRequest): Promise<StartedCommand>;
  listCommands(): Promise<CommandInfo[]>;
  command(commandId: string): Promise<Command>;
  putWorkspace(request: PutWorkspaceRequest, archive: ReadableStream<Uint8Array>):
    Promise<WorkspaceRevision>;
  getWorkspace(): Promise<ReadableStream<Uint8Array>>;
  checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint>;
  restoreWorkspaceCheckpoint(operationId: string, checkpointId: string):
    Promise<WorkspaceRevision>;
  exposedPort(guestPort: 8787): Promise<ExposedPort>;
  stop(operationId: string): Promise<SandboxInfo>;
  start(operationId: string): Promise<SandboxInfo>;
  destroy(request: DestroySandboxRequest): Promise<DestroyResult>;
}
```

`updateMetadata` replaces the description, optional repository identity, and
tag map as an idempotent mutation. Descriptions are limited to 4 KiB. Tags are
limited to 32 entries, 64-byte lowercase keys, and 256-byte values. Metadata is
daemon-owned discovery data and is never executed.

`SandboxInfo` contains `sessionId`, `displayName`, lifecycle `state`, optional
`stateReasonCode`, configured and optionally observed resources, declared
`exposedPorts`, creation and expiry timestamps, active workspace generation,
and optional `lastErrorCode`. It deliberately omits owner, fencing generation,
machine name, host port, and internal error details.

`startCommand` accepts `{ operationId, argv, env?, cwd?, timeoutSeconds? }`.
`argv` is non-empty, has at most 1,024 entries, at most 8 KiB per entry, and
at most 128 KiB total. Environment names and values are bounded; names must be
uppercase shell identifiers and cannot be `PATH`, `LD_*`, `ENV`, `BASH_ENV`,
`SHELLOPTS`, `IFS`, or `PS4`. `cwd` must be a normalized absolute path at or
below `/workspace`. Timeouts range from 1 to 1,800 seconds. The result contains
the live command capability, its sturdy ref, and initial `CommandInfo`.

`listCommands` returns commands belonging to this session. `command(id)` also
requires the command to belong to this session and returns `invalid-reference`
for an unusable id rather than exposing another session.

Workspace uploads are gzip or tar byte streams declared in advance with an
operation id, SHA-256 digest, compressed size, and expanded size. Limits are
512 MiB compressed, 2 GiB expanded, 512 MiB per file, 100,000 entries, 1 KiB
paths, depth 64, and 64 KiB extended metadata per entry. The daemon validates
the actual archive and atomically activates a new workspace generation.
`.sandboxd` is reserved and may not be supplied by an archive. Downloads
return an archive of the active generation.

Checkpoints preserve only `/workspace`: they do not preserve memory,
processes, file descriptors, network connections, or OS state. An explicit
checkpoint returns its id, content digest, byte size, state, creation time,
and retention deadline. Restoring one atomically activates a new workspace
generation. The per-sandbox checkpoint budget is 512 MiB.

`destroy` accepts `{ operationId, discardWorkspace? }`. It normally takes a
final checkpoint before destruction. `discardWorkspace: true` deliberately
skips it. The result contains either its checkpoint id or a closed skip reason:
`discarded`, `no-space`, `too-large`, `corrupt`, `timeout`, or
`commands-unsettled`.

Portable guest-file access is available on a session with the corresponding
workspace permission:

```ts
readFile({ path, maxBytes? }): Promise<Uint8Array>
writeFile({ operationId, path, data }): Promise<void>
```

Paths must be absolute and below `/workspace`; `..`, NUL/control characters,
symlink escapes, and every path containing the daemon-reserved `.sandboxd`
component are rejected. A file payload is capped at 512 KiB, below the 1 MiB
RPC message limit. Reads check the guest file size before requesting its bytes.
Writes use the normal durable operation envelope (the idempotency parameters
include path, size, and a SHA-256 digest, never file contents) and install via
temporary-file-plus-rename. File contents and paths are not recorded in
telemetry.

### `Command`

```ts
interface Command {
  inspect(): Promise<CommandInfo>;
  wait(): Promise<CommandInfo>;
  readOutput(request?: { maxBytes?: number }): Promise<CommandOutput>;
  followOutput(): Promise<ReadableStream<CommandOutputEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}
```

`CommandInfo` contains command and session ids, state, optional exit and reason
codes, optional cancellation cause, and creation/start/end timestamps. It does
not return argv, environment data, or cwd.

`wait` resolves from durable command state after a terminal event. It does not
require output consumption. `readOutput` returns retained stdout and stderr
text plus `retention: "complete" | "truncated" | "unknown"`; `maxBytes` is
optional and capped at 8 MiB. `followOutput` is best-effort live following and
emits `{ kind: "stdout" | "stderr", text }`. The daemon's exact sequenced
spool is an internal advantage, not part of this public output interface. An
idle follower is closed after ten minutes; callers can recover retained output
with `readOutput`.

`cancel` is a mutation and requires `command.cancel`. It uses the same
operation-id replay rules as other mutations.

## Permissions, sturdy refs, and fencing

The closed permission vocabulary is:

```text
inspect, exec, command.read, command.cancel,
workspace.read, workspace.write, lifecycle
```

Every public method checks its required permission. Session methods map in the
expected way: inspection and exposed-port lookup require `inspect`, command
launch requires `exec`, command discovery requires `command.read`, workspace
methods require their corresponding read/write permission, and start, stop,
destroy, and metadata updates require `lifecycle`. Command inspection, waiting, and output
require `command.read`; cancellation requires `command.cancel`.

Sturdy refs have the form `sr_<base64url of 32 random bytes>`. Only a hash is
stored, and refs are opaque to callers. A restored target carries the ref's
stored owner, permission subset, and fencing generation. It re-reads the
session's current generation before every method. Older-generation refs retain
only `inspect`, `command.read`, and `workspace.read`; attempts to use write
authority return `fenced`. This attenuation also applies to command refs.

## Mutations and idempotency

Every mutation carries a caller-chosen `operationId` of at most 128 printable
ASCII characters. This includes create, command launch and cancellation,
workspace upload/checkpoint/restore, lifecycle operations, and destroy.

Repeating the same operation id with the same canonical parameters replays its
recorded outcome. Reusing it with different parameters returns
`operation-conflict` and includes the operation id. `outcome-unknown` is never
safe for automatic retry. If a retained operation record outlives its result
artifact, its terminal error may include `details.artifactsExpired: true`.

## Error model

All daemon failures crossing Cap'n Web are sanitized into a strict
`SandboxdError` encoded as the thrown `Error.message`. `@sandboxd/client`
decodes this into `SandboxdClientError`, whose `wire` property contains:

```ts
{ code, message, retryable, details? }
```

Codes and messages are closed vocabularies. The codes are `invalid-argument`,
`invalid-reference`, `operation-conflict`, `fenced`, `not-found`,
`host-capacity`, `limit-exceeded`, `cursor-pruned`, `subscriber-lagged`,
`backend-failure`, `outcome-unknown`, and `invalid-state`. Messages are fixed
per code, preventing backend errors, paths, secrets, and request data from
escaping. `cursor-pruned`, `limit-exceeded`, and `operation-conflict` have
required structured details. Unknown thrown values become an opaque
`backend-failure`.

## Exposed ports

The wire shape is an authenticated-or-public HTTPS endpoint:

```ts
interface ExposedPort {
  displayName: string;
  guestPort: 8787;
  url: `https://${string}`;
  access: "sandboxd-authenticated" | "provider-authenticated" | "public";
  protocols: Array<"http" | "websocket">;
}
```

URLs cannot contain credentials. Port 8787 must be declared when the sandbox
is created, and callers cannot choose host addresses or ports. The fake backend
reports ingress as unsupported. The `smol-local` capability record advertises
predeclared loopback ingress, but the current `SessionTarget.exposedPort`
implementation still returns a non-retryable `backend-failure`; consumers
should therefore treat endpoint retrieval as not yet operational.

# Agent-facing sandbox capability API

Status: proposed next API revision. This is a companion to `SPEC.md`, which
continues to describe the currently implemented milestone-one protocol. The
wire API has no external users, so this revision may remove and rename methods
without a compatibility period.

## 1. Goal

An agent should be able to prepare a persistent sandbox for a repository,
describe what is installed there, and find and reuse that sandbox during a
later independent run. A later agent should also be able to discover commands
that are still running or whose retained output is useful.

The intended workflow is:

1. Authenticate and list sandboxes associated with a repository.
2. Open a suitable existing sandbox, or create a new one.
3. Materialize the repository in `/workspace`, install dependencies, and
   optionally install additional guest tooling.
4. Record a concise description of the prepared environment.
5. On a later run, find the sandbox by repository and description, open it,
   inspect its commands, and continue working.

This is a personal, single-principal deployment. The authenticated
`SandboxControl` is intentionally a collection capability over that
principal's sandboxes. A sandbox ID is sufficient to `open` a sandbox only
through that authenticated collection capability; an unauthenticated caller
still has no authority, and sturdy-reference restoration retains its existing
owner checks and opaque failure behavior.

## 2. Sandbox discovery and metadata

`SandboxControl` gains discovery and opening operations:

```ts
interface SandboxControl {
  create(req: CreateSandboxRequest): Promise<CreatedSandbox>;

  list(req?: ListSandboxesRequest): Promise<SandboxSummary[]>;
  open(sessionId: string): Promise<OpenedSandbox>;

  restore(ref: string): Promise<RestoredTarget>;
  capabilities(): Promise<BackendCapabilities>;
}

interface ListSandboxesRequest {
  repository?: string;
  /** Tentative sandboxd-owned discovery metadata. */
  labels?: Record<string, string>;
  states?: SandboxState[];
}

interface SandboxSummary {
  sessionId: string;
  displayName: string;
  description: string;
  repository?: string;
  /** Tentative sandboxd-owned discovery metadata. */
  labels?: Record<string, string>;
  state: SandboxState;
  createdAt: number;
  updatedAt: number;
  lastActivityAt?: number;
}

interface OpenedSandbox {
  session: SandboxSession;
  info: SandboxInfo;
}
```

`list` returns metadata, not sturdy references. Results contain only sandboxes
owned by the authenticated principal and are ordered by most recent activity. The
optional repository filter is an exact match on a normalized, secret-free
repository identity. Repository metadata must not contain embedded
credentials.

`open` returns a live, full-permission session capability. It fails without
revealing another principal's sandbox. `lastActivityAt` is distinct from
`updatedAt`: it records meaningful sandbox use such as command launch,
workspace mutation, lifecycle mutation, exposed-port access, or metadata
update. Passive discovery through `list` does not count as activity.

Creation may accept initial metadata, and a live session may update it:

```ts
interface SandboxMetadataRequest {
  operationId: string;
  description: string;
  repository?: string;
  /** Tentative sandboxd-owned discovery metadata. */
  labels?: Record<string, string>;
}

interface SandboxSession {
  updateMetadata(req: SandboxMetadataRequest): Promise<SandboxInfo>;
}
```

Metadata updates are idempotent mutations. Descriptions are agent- and
human-readable text, bounded by daemon policy, and are not executed or
interpreted as configuration. Examples include:

- `Wrangler app; npm ci complete; tests pass.`
- `Wrangler app with Playwright package and browser binaries under
  /workspace/.agent-tools.`

Updating metadata changes the existing sandbox. This revision does not define
`saveAs`, cloning, immutable sandbox versions, or description history.

### Tentative labels

Bounded string labels are a promising complement to the first-class
description and repository fields. They would let agents attach small,
filterable facts such as `runtime=node`, `framework=wrangler`, or
`browser=none` without parsing prose. They must not contain secrets or become
executable configuration.

Daytona supports native labels, while Tensorlake does not expose an equivalent
in its documented sandbox metadata. If adopted, labels are therefore
sandboxd-owned metadata rather than a required backend primitive. The exact
schema, limits, replacement/merge behavior, and list-filter semantics remain
**tentative** pending an explicit API decision. First-class `description` and
`repository` remain decided; labels do not replace either one.

## 3. Commands and reconnection

Remove the deprecated `SandboxSession.exec` alias. There are no external users
requiring a compatibility period. `startCommand` is the only command-creation
method.

Retain the distinction between starting and reopening a command:

```ts
interface SandboxSession {
  startCommand(req: ExecRequest): Promise<StartedCommand>;
  listCommands(req?: ListCommandsRequest): Promise<CommandInfo[]>;
  command(commandId: string): Promise<Command>;
}

interface StartedCommand {
  command: Command;
  commandRef: string;
  info: CommandInfo;
}

interface ListCommandsRequest {
  states?: CommandState[];
  limit?: number;
}
```

`StartedCommand` is one atomic creation response, not another remote object:

- `command` is the live capability used for `inspect`, `wait`, output, and
  `cancel`;
- `commandRef` is the durable reference for restoration by a later process;
- `info` is the initial durable state without another round trip.

`listCommands` requires `command.read`, returns only commands belonging to the
session, and is ordered newest first. Its daemon-bounded `limit` prevents an
unbounded response. It returns metadata rather than command capabilities; the
session capability supplies authority when the caller subsequently invokes
`command(commandId)`.

Command identity, discovery, terminal state, cancellation, and mutation
idempotency are durable control-plane concerns. Command output is telemetry,
not a system of record. The portable API provides an authoritative retained
snapshot plus a best-effort low-latency stream:

```ts
interface Command {
  inspect(): Promise<CommandInfo>;
  wait(): Promise<CommandInfo>;
  readOutput(req?: { maxBytes?: number }): Promise<CommandOutput>;
  followOutput(): Promise<ReadableStream<CommandOutputEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}

interface CommandOutput {
  stdout: string;
  stderr: string;
  retention: "complete" | "truncated" | "unknown";
}

type CommandOutputEvent =
  | { kind: "stdout"; text: string }
  | { kind: "stderr"; text: string };
```

`readOutput` is the authoritative currently retained view and is bounded by
sandboxd policy even when the caller requests a larger `maxBytes`. The
`retention` field distinguishes known completeness, known truncation, and a
backend that does not expose its retention boundary.

`followOutput` is a convenience for responsive clients. Across disconnection,
provider failure, or control-plane restart it may omit or repeat text. A client
reconnecting to a command, or observing that it became terminal, calls
`readOutput` again rather than concatenating subscriptions and assuming
exactly-once delivery. Terminal outcome belongs to `CommandInfo`, not to an
output event.

The portable contract deliberately does not promise contiguous sequence
numbers, cursor resumption, byte-for-byte fidelity, persistence before
publication, or stable cross-stream ordering. The smol backend may retain its
exact durable event spool internally; that is an implementation advantage, not
a requirement imposed on cloud backends.

## 4. Workspace and installed tools

The workspace is the repository working tree at `/workspace`. Workspace
upload, download, generation switching, checkpointing, and restoration cover
that tree only. They do not represent or checkpoint the whole VM.

An agent may install its own tooling in a persistent sandbox. Changes in the
machine's image-backed writable layer survive later commands, ordinary
stop/start, and daemon reconnection. Reopening the same persistent sandbox is
therefore the primary reuse mechanism.

The persistence boundaries must remain explicit:

- repository files, uncommitted changes, `node_modules`, and tools deliberately
  placed below `/workspace` are included in workspace transfer/checkpoints;
- packages installed under `/usr`, `/opt`, a root home directory, or another
  image-overlay location persist in that sandbox but are not included in a
  workspace checkpoint;
- a trusted repository Dockerfile remains the reproducible path for required
  operating-system packages and tools that every new sandbox should have.

For large project-local tools such as browser binaries, an agent may use a
repository-local ignored directory such as `/workspace/.agent-tools` when the
tool supports relocating its cache. `.sandboxd` remains reserved and must not
be used for agent-managed tools.

## 5. Future full-filesystem snapshots and archives

A workspace checkpoint and a saved execution environment are different
artifacts. Preserve that distinction in future naming and capability
discovery:

- a **workspace checkpoint** contains the recoverable `/workspace` tree;
- an **environment snapshot** captures reusable filesystem/tooling state from
  which a new sandbox may be created; and
- an **archive** is cold retention of an existing inactive sandbox, optimized
  for storage rather than fast reuse.

Environment snapshots could eventually support the earlier “save this prepared
sandbox” workflow, including tools installed outside `/workspace`, if a backend
can provide truthful independent-copy and recovery semantics. This revision
does not add snapshot or archive methods, promise portability across backends,
or change workspace checkpoint behavior.

## 6. No fork-based saved sandboxes

Do not use smolvm 1.7.7 `fork` or `forkBatch` to implement `saveAs` or durable
sandbox versions.

Those primitives are designed for many sibling branches from a prepared
golden, especially rollout and evaluation workloads. Their present semantics
do not match an evolving chain of reusable agent environments:

- a source must have been created forkable;
- the source becomes a frozen backing golden after forking;
- clones are leaves and cannot themselves be forked;
- clone disks depend on the golden and the golden must outlive them; and
- image-backed execution uses a writable workload overlay keyed by machine
  name, so tools installed into the golden's image overlay are not inherited
  by clone execution under its new name.

Agents may reinstall tooling, keep reusing the same persistent sandbox, or
propose a Dockerfile change when the environment should be reproducible.
Forking may be reconsidered independently for disposable parallel work, but it
is not part of this agent-discovery revision.

## 7. Exposed ports

Replace the application-specific `preview` vocabulary with `exposePort`
vocabulary. The portable result is an HTTPS endpoint, not a host-loopback port
mapping. It is not inherently a web preview.

The creation request uses an action name because a backend may require ports to
be declared when it creates the sandbox. The session exposes an accessor for
the resulting endpoint:

```ts
interface CreateSandboxRequest {
  operationId: string;
  ttlSeconds?: number;
  exposePorts?: Array<{ guestPort: 8787 }>;
}

interface SandboxSession {
  exposedPort(guestPort: 8787): Promise<ExposedPort>;
}

interface ExposedPort {
  displayName: string;
  guestPort: 8787;
  url: string;
  access: "sandboxd-authenticated" | "provider-authenticated" | "public";
  protocols: Array<"http" | "websocket">;
}
```

The plural `exposePorts` leaves room for more than one daemon-approved port in
a later protocol. Milestone one continues to permit only guest port 8787 and
at most one entry. `exposedPort` is deliberately not named `exposePort`: the
base contract does not imply that every backend can add a new mapping
dynamically. Backend capabilities may advertise dynamic exposure separately.

The preferred cloud result is a stable, sandboxd-owned HTTPS URL. The Worker
authenticates the caller, proxies HTTP or WebSocket traffic to the provider,
and supplies provider credentials without disclosing them to the agent. A
backend-native authenticated URL or an explicitly public URL may be returned
when policy calls for it. A local smol adapter may still use loopback
internally, but loopback address and port are not part of the portable API.

Raw TCP tunneling is backend-specific and is not advertised through
`ExposedPort`. If it is needed later it should be a separate tunnel capability,
not another interpretation of an HTTPS endpoint.

Rename the existing protocol elements as follows:

| Current name | Next name |
|---|---|
| `ports` in `CreateSandboxRequest` | `exposePorts` |
| `SandboxSession.preview()` | `SandboxSession.exposedPort(guestPort)` |
| `PreviewInfo` | `ExposedPort` |
| `SandboxInfo.hasPreview` | `SandboxInfo.exposedPorts` |

`SandboxInfo.exposedPorts` is a list of guest ports, not a boolean, so an agent
can discover which accessor calls are valid without probing.

Capability discovery may retain `ingress` as the technical category because
it describes backend behavior, but user-facing methods and types use exposed
port terminology. It reports dynamic exposure, supported protocols, endpoint
access modes, and any separate raw-tunnel support without changing the
portable result shape.

## 8. Browser architecture deferred

This revision does not decide where a browser runs. Future browsing and
screenshot support may use:

- a browser installed in the application sandbox;
- a separate purpose-built browser VM; or
- an external browser service.

The exposed-port API is compatible with all three choices. It only makes a
guest service reachable through an HTTPS endpoint and does not advertise
browser, screenshot, or wake-on-request behavior.

## 9. Cloudflare Workers control plane

The portable control plane is designed to run on Cloudflare Workers. A Durable
Object coordinates each sandbox (or another equivalently narrow ownership
unit) and durably stores:

- sandbox and command metadata;
- backend sandbox and process identifiers;
- permissions and restored-reference state;
- operation-ID deduplication and mutation outcomes; and
- description, repository identity, labels if adopted, and activity times.

Provider-owned output remains the normal source of truth for command
telemetry. `readOutput` fetches the provider's retained view on demand, while
`followOutput` transforms and streams the provider response directly to the
caller. The Durable Object does not need to stay alive continuously draining a
provider SSE or WebSocket connection after the caller disconnects.

If durable audit logs become desirable, they are a distinct opt-in feature
backed by suitable object storage. They do not strengthen the base command API
or require every backend to emulate an exactly-once event journal.

Caller-supplied `operationId` remains required for mutations. Cloud execution
makes retries and uncertain responses more likely, so adapters must use a
provider idempotency key, a sandboxd-assigned managed-process identity, or a
small guest launcher where necessary to close command-launch ambiguity. If a
backend cannot provide the guarantee truthfully, capability discovery must
report that limitation rather than silently allowing duplicate execution.

## 10. Possible subordinate capabilities

The session interface may eventually be divided into cohesive subordinate
capabilities rather than accumulating every method on one object:

```ts
interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  commands(): Promise<CommandControl>;
  workspace(): Promise<WorkspaceControl>;
  exposedPorts(): Promise<ExposedPortControl>;
  // lifecycle methods remain on the session
}
```

This would be more than cosmetic organization. Each returned object could
carry only its relevant permission subset, making authority attenuation
structural and keeping derived capabilities no more powerful than their
parent.

This grouping is a future design option, not part of the current proposed API
revision. Daytona favors subordinate process and filesystem services, while
Tensorlake places most runtime operations directly on its sandbox handle. The
evidence is mixed, so keep `SandboxSession` flat until a concrete authority
attenuation or ergonomics requirement justifies the extra objects.

## 11. Verification strategy

The portable contract is tested independently of any one provider. The same
adapter-conformance scenarios run first against the deterministic fake backend
and then, behind an explicit integration gate, against the Smol backend. Future
cloud adapters join that suite before their behavior is considered portable.

The quality pipeline is layered so inexpensive, deterministic failures surface
before live infrastructure is involved:

1. TypeScript compilation and Oxlint with the anti-slop rules enabled;
2. deterministic unit and protocol contract tests;
3. property and model tests for permissions, lifecycle transitions,
   idempotency, and bounded concurrency;
4. the shared fake-provider conformance suite;
5. opt-in live Smol conformance and integration tests; and
6. scheduled mutation and soak runs.

Fault injection uses named, deterministic failure points rather than timing or
random process interruption. Concurrency tests assert observable invariants
under controlled interleavings. Property tests print their seed and shrunk
counterexample on failure so a CI failure can be replayed exactly.

Mutation testing is a scheduled confidence check, not part of the fast local
gate. It runs Stryker only inside a disposable repository copy; mutation must
never rewrite the developer's working tree. A survived mutant identifies a
missing assertion or an intentionally equivalent change that should be
reviewed, rather than redefining the runtime contract.

Soak tests likewise remain opt-in and scheduled. They repeat bounded lifecycle,
retry, cancellation, and cleanup journeys and must use the fake backend unless
a job explicitly opts into disposable live infrastructure.

## 12. Proposed implementation order

1. Replace cursor-based public command events with `readOutput` and
   `followOutput`, retaining the exact smol spool behind the adapter.
2. Remove `exec`, rename `CreatedCommand` to `StartedCommand`, and add
   `listCommands` with permission and response-bound tests.
3. Add durable sandbox description/repository metadata and journal migration.
4. Add authenticated `list` and `open`, including ownership, filtering, and
   last-activity ordering tests. Resolve the remaining label schema decision.
5. Replace preview and loopback fields with the exposed-port HTTPS endpoint
   contract, then implement the authenticated Worker proxy boundary.
6. Separate Durable Object control-plane persistence from provider-owned
   command output in the cloud adapter architecture.
7. Update the client, test CLI, acceptance map, and `SPEC.md` once the revised
   interface is implemented.

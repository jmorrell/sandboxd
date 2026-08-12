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
  /** Tentative pending comparison with another provider API. */
  labels?: Record<string, string>;
  states?: SandboxState[];
}

interface SandboxSummary {
  sessionId: string;
  displayName: string;
  description: string;
  repository?: string;
  /** Tentative pending comparison with another provider API. */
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
  /** Tentative pending comparison with another provider API. */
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

The exact label schema, limits, replacement/merge behavior, and list-filter
semantics are deliberately **tentative** until at least one more provider API
has been reviewed. First-class `description` and `repository` remain decided;
labels do not replace either one.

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

- `command` is the live capability used for `inspect`, `wait`, `events`, and
  `cancel`;
- `commandRef` is the durable reference for restoration by a later process;
- `info` is the initial durable state without another round trip.

`listCommands` requires `command.read`, returns only commands belonging to the
session, and is ordered newest first. Its daemon-bounded `limit` prevents an
unbounded response. It returns metadata rather than command capabilities; the
session capability supplies authority when the caller subsequently invokes
`command(commandId)`.

The `Command` interface and the existing durable, cursor-based `CommandEvent`
stream remain unchanged:

```ts
interface Command {
  inspect(): Promise<CommandInfo>;
  wait(): Promise<CommandInfo>;
  events(req: { after: number }): Promise<ReadableStream<CommandEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}
```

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
vocabulary. The mechanism publishes a guest TCP port on a daemon-allocated
host loopback port; it is not inherently a web preview.

Port mappings are fixed when smolvm creates the machine, so the creation
request uses an action name while the session exposes an accessor for the
already-created mapping:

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
  localPort: number;
  localUrl: string;
  access: "loopback-unauthenticated";
  protocols: Array<"http" | "websocket" | "tcp">;
}
```

The plural `exposePorts` leaves room for more than one daemon-approved port in
a later protocol. Milestone one continues to permit only guest port 8787 and
at most one entry. `exposedPort` is deliberately not named `exposePort`: a verb
on an existing session would imply that a new mapping can be added
dynamically, which smolvm does not support.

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
port terminology.

## 8. Browser architecture deferred

This revision does not decide where a browser runs. Future browsing and
screenshot support may use:

- a browser installed in the application sandbox;
- a separate purpose-built browser VM; or
- an external browser service.

The exposed-port API is compatible with all three choices. It only makes a
guest service reachable through host loopback and does not advertise browser,
screenshot, authentication, or wake-on-request behavior.

## 9. Possible subordinate capabilities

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
revision. The next provider comparison should inform whether the additional
objects improve agent ergonomics enough to justify the extra indirection.

## 10. Proposed implementation order

1. Remove `exec`, rename `CreatedCommand` to `StartedCommand`, and add
   `listCommands` with permission and response-bound tests.
2. Add durable sandbox description/repository metadata and journal migration.
3. Add authenticated `list` and `open`, including ownership, filtering, and
   last-activity ordering tests. Keep labels tentative until the provider API
   comparison is complete.
4. Rename preview protocol fields and methods to exposed-port terminology.
5. Update the client, test CLI, acceptance map, and `SPEC.md` once the revised
   interface is implemented.

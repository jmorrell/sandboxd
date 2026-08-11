# sandboxd — milestone-one specification

Status: revision 5. Incorporates two codex review rounds (archived in
[reviews/](reviews/)), a user review of revision 3 (findings tagged
**[rev-1]**–**[rev-9]**, 2026-08-10), and product-model amendments from
managed-sandbox-platform (Tensorlake) learnings (**[TL-1]**–**[TL-13]**,
2026-08-10). Derived from
[SANDBOXD_BUILD_BRIEF.md](../pto-sandbox-exploration/SANDBOXD_BUILD_BRIEF.md),
[DURABILITY.md](../pto-sandbox-exploration/DURABILITY.md), and the measured
results in [SPIKE_A0_FINDINGS.md](../pto-sandbox-exploration/SPIKE_A0_FINDINGS.md).
Revision 2 incorporates two external reviews (archived in
[reviews/](reviews/)): a security/capability review (**[R1-n]**) and a
durability/correctness review (**[R2-n]**). Deviations from the build brief
are marked **[A0]** with the measured finding that motivated them.

## 1. Purpose

A thin, local, capability-oriented Node/TypeScript daemon around the
`smolmachines` SDK (`target: "local"`) on `debian-mbp`. It owns policy,
authentication, journaling, quotas, and cleanup; the SDK owns VM mechanics.
It is not a general sandbox platform.

Consumer sequence:

1. Milestone one: an automated acceptance suite plus a small test CLI.
2. Next (out of scope here): OpenCode v2 on the same host driving sandboxes
   through this protocol.
3. Later: a Cloudflare coordinator over an authenticated tunnel.

## 2. Threat model for milestone one [R1-8, R1-9]

Stated explicitly so the security boundaries are honest:

- **Trusted:** the daemon process, its config and state root, and any
  process running as the same UID on `debian-mbp`. Same-UID processes can
  read the dev grant; milestone one provides *no* isolation between
  applications running as `jmorrell`. Multi-user and remote hardening
  arrive with the coordinator/tunnel milestone.
- **Untrusted:** all guest code (assumed hostile root inside the VM), all
  RPC input (assumed malformed or malicious), and archive content.
- **Known accepted gaps, revisited at the tunnel milestone:** preview
  ports are plain loopback TCP reachable by any local user; per-command
  cancellation inside a hostile guest is cooperative (see §9.4); the
  journal, spools, and checkpoints may contain workspace secrets and are
  protected by `0700`/`0600` modes only — no at-rest encryption or
  secure erase in milestone one.

## 3. Facts that constrain the design [A0]

Measured behaviors of `smolmachines` 1.7.0 local transport:

- **F1.** The VM runs in-process (libkrun). Daemon exit — clean or SIGKILL —
  kills every guest. `Machine.connect(name)` restarts a `persistent: true`
  machine in ~300 ms with its disk intact.
- **F2.** Running commands die with the daemon or with `stop()`.
- **F3.** A background process started via `exec` dies with its exec
  session. A long-running process must be held by a live `execStream`.
- **F4.** `Machine.stop()` blocks while an `execStream` command is active.
- **F5.** `execStream` events are `{kind, data}` with no sequence numbers.
- **F6.** No general guest egress exists even with `resources.network:
  true` (only the agent image-pull path and DNS).
- **F7.** Guest memory is on-demand, invisible in daemon RSS; host
  `MemAvailable` is the real meter; reclaimed on `delete`.
- **F8.** Port mappings are fixed at `Machine.create`, bind loopback only.
- **F9.** `Machine.create({ name })` accepts a caller-chosen machine name.
- **F10.** Default local rootfs: minimal Alpine/busybox (`tar`, `nc`,
  `crane`, `crun`, no `httpd`). OCI images pull per-machine, in-guest,
  only with network enabled.

### 3.1 Product-model lessons from managed sandbox platforms [TL-1]

Managed platforms such as Tensorlake separate:

1. sandbox lifecycle and scheduling;
2. per-sandbox runtime operations;
3. persistent workspace storage;
4. VM snapshots and forks;
5. ingress and network policy;
6. application-level orchestration.

sandboxd adopts these conceptual boundaries without attempting to
reproduce a managed platform. Milestone one implements only the subset
required by its acceptance test.

The protocol must not conflate:

- stop/start with memory-preserving suspend/resume;
- workspace checkpoints with VM snapshots;
- VM snapshots with forks;
- command output streaming with PTY attachment;
- a preview URL with arbitrary port exposure;
- provider persistence with durable operation intent.

Unsupported features are reported through capability discovery (§6.4)
rather than approximated with weaker semantics.

## 4. Non-goals

No Tunnel/Tailscale, no smol cloud, no Cloudflare OS integration, no
GitHub/CI capabilities, no Wrangler remote bindings, no Dynamic Workers,
no arbitrary images/mounts/host paths, no arbitrary dynamic ports, no
PTYs, no hardened hostile multi-tenancy. Cut from revision 1 as
unexercised by the acceptance test **[R2-15]**: `SandboxControl.list()`,
HTTP-batch transport, periodic automatic checkpoints.

## 5. Architecture and repository layout

```text
sandboxd/
  package.json            # npm workspaces
  packages/
    protocol/             # runtime-neutral: zod schemas, interfaces, error codes
    daemon/               # Node daemon: RPC targets, backend, journal, policy
    client/               # test CLI ("sbx"): thin protocol consumer
  test/
    contract/             # backend-neutral SandboxSession contract suite
    integration/          # opt-in tests against real smolvm on debian-mbp
  reviews/                # archived external reviews of this spec
  SPEC.md
```

- `packages/protocol` imports nothing Node- or SDK-specific. Zod schemas
  are the single source of truth for wire validation; TS types derive
  from them.
- `packages/daemon` defines an internal `SandboxBackend` interface with
  two milestone-one implementations: `SmolLocalBackend` and a
  deterministic `FakeBackend` (in-memory + tempdir) so the contract suite
  runs without KVM. The fake doubles as the future smol-cloud adapter's
  harness.
- **Test seams are constructor-injected, never RPC** **[R2-15]**: a
  `Clock` (controllable in tests; drives expiry/retention), a
  `FaultInjector` (drop-response-after-commit, crash-at-labeled-point),
  and backend inspection hooks (enumerate machines/disks/ports) used by
  acceptance steps 9, 12, and 14.
- Runtime: Node ≥ 24; SQLite via `node:sqlite`; RPC via `capnweb` over
  `ws`.

sandboxd contains two conceptual planes **[TL-5]**:

```text
Control plane                     Session runtime plane
  authentication                    command execution
  sandbox creation and lifecycle    command status and output
  quotas, expiry, refs, fencing     workspace transfer, preview discovery
```

These are initially served by one daemon and one Cap'n Web endpoint;
the separation is semantic, not a deployment requirement. A future
fixed guest-side runtime agent may implement process supervision,
files, PTYs, and service inspection — its presence never moves
authorization into the guest: sandboxd remains the policy-enforcement
point.

## 6. Protocol

All concrete targets extend `RpcTarget`; internal state uses `#private`
fields; helpers live in module functions. Every pass-by-value input is
zod-validated with bounds before use.

```ts
interface Bootstrap {
  // The ONLY ambient methods. Everything else requires a live capability.
  authenticate(grant: string): Promise<SandboxControl>;
}

interface SandboxControl {
  create(req: CreateSandboxRequest): Promise<CreatedSandbox>;
  restore(ref: string): Promise<RestoredTarget>;             // [R1-1]
  capabilities(): Promise<BackendCapabilities>;              // static object
}

interface CreatedSandbox { session: SandboxSession; sessionRef: string; info: SandboxInfo; }
interface CreatedCommand { command: Command; commandRef: string; info: CommandInfo; }

type RestoredTarget =                       // discriminated: refs are opaque to callers
  | { kind: "session"; session: SandboxSession; info: SandboxInfo }
  | { kind: "command"; command: Command; info: CommandInfo };

interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  exec(req: ExecRequest): Promise<CreatedCommand>;
  command(commandId: string): Promise<Command>;   // must belong to THIS session [R1-2]
  putWorkspace(req: PutWorkspaceRequest, archive: ReadableStream<Uint8Array>): Promise<WorkspaceRevision>;
  getWorkspace(): Promise<ReadableStream<Uint8Array>>;
  checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint>;                           // [TL-2]
  restoreWorkspaceCheckpoint(operationId: string, checkpointId: string): Promise<WorkspaceRevision>; // [R2-4, TL-2]
  preview(): Promise<PreviewInfo>;
  stop(operationId: string): Promise<void>;
  start(operationId: string): Promise<void>;
  destroy(req: { operationId: string; discardWorkspace?: boolean }): Promise<DestroyResult>;
}

interface Command {
  inspect(): Promise<CommandInfo>;
  events(opts: { after: number }): Promise<ReadableStream<CommandEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}
```

Key rules:

- **`restore` lives on `SandboxControl`, behind `authenticate`** **[R1-1]**.
  A sturdy ref alone is necessary but not sufficient: the restored
  target's stored `owner_id` must equal the authenticated principal.
  Every restore failure — unknown, malformed, wrong owner, expired,
  revoked — returns the single error `invalid-reference` **[R1-1,
  R1-12]**. A stale fencing generation is not a restore failure: the
  target restores read-only per §8.6/§8.7.
- **Closed permission set, checked at every public method** **[R1-2]**:
  `inspect`, `exec`, `command.read`, `command.cancel`, `workspace.read`,
  `workspace.write`, `lifecycle`. A ref's `policy_json` stores its subset;
  milestone one issues full-permission session refs and
  `command.read|command.cancel` command refs, but enforcement code ships
  now. Derived targets never exceed their parent
  (`session.command(id)` requires `command.read` and
  `command.session_id === session_id`).
- `CommandEvent` is a strict discriminated union **[rev-9]** —
  `{ sequence, kind: "stdout" | "stderr", data }` |
  `{ sequence, kind: "exit", exitCode }` |
  `{ sequence, kind: "error", reasonCode }` — no variant admits another
  variant's fields. `sequence` is daemon-assigned, contiguous, starting
  at 1 **[A0 F5]**. Error events carry closed `reasonCode`s, not free
  text **[R1-12]**.
- `BackendCapabilities` is structured per §6.4 **[TL-3]**; clients
  reject an unrecognized `protocolVersion` **[rev-9]**.

### 6.1 Errors and sanitization [R1-12]

One module owns every externally visible string: RPC errors, command
`error` events, `last_error`, journal `detail_json`, and log lines all
pass through it. It maps internal causes to a closed set
(`invalid-argument`, `invalid-reference`, `operation-conflict`, `fenced`,
`not-found` (non-ref resources only), `host-capacity`, `limit-exceeded`,
`cursor-pruned`, `subscriber-lagged`, `backend-failure`,
`outcome-unknown`), each `{ code, message, retryable, details? }` where
`details` is a small closed per-code schema (`cursor-pruned` →
`{ earliestRetainedSequence }`, `limit-exceeded` → `{ limit }`,
`operation-conflict` → `{ operationId }`); message templates are fixed.
`invalid-state` (operation not admissible in the resource's current
lifecycle state — e.g. `exec` on a stopped or destroying sandbox) joins
the closed set **[rev-1]**.
A second closed vocabulary covers command reason codes — `launch-failed`,
`timeout`, `canceled`, `daemon-restart`, `guest-stop`, `stream-lost` —
appearing in `CommandInfo.reasonCode` and terminal `error` events. A
third closed vocabulary, `SandboxReasonCode` **[TL-10]** — 
`backend-starting`, `image-unavailable`, `image-pull-failed`,
`host-capacity`, `guest-boot-failed`, `guest-agent-unavailable`,
`process-launch-failed`, `process-interrupted`, `preview-not-ready`,
`preview-unreachable`, `workspace-corrupt`, `backend-unavailable` —
appears as `SandboxInfo.stateReasonCode?` so callers (OpenCode
especially) can branch on structured conditions instead of a generic
backend failure; human-readable provider errors remain internal and
sanitized. All vocabularies live in `packages/protocol` and are
exhaustive.
Raw SDK errors, host paths, stack traces, env values,
and archive member names never leave the daemon; journal rows store
internal reason codes plus sanitized detail. Control characters are
escaped in all log output; grants and refs appear only as 6-char hash
prefixes.

### 6.2 Transport and RPC limits [R1-7, R1-8]

- Default listener: **Unix socket** `~/.local/state/sandboxd/rpc.sock` in
  a `0700` directory (Node `http.Server` + `ws` on the socket).
  Optional TCP mode binds `127.0.0.1:7411` only — non-loopback addresses
  are a startup error — and rejects any WebSocket upgrade or request
  bearing an `Origin` header (no browser clients).
- Limits: ≤ 16 concurrent connections, ≤ 32 in-flight calls per
  connection, ≤ 1 MiB per RPC message (workspace streams excluded,
  bounded separately), ≤ 8 concurrent workspace/checkpoint transfers
  globally, per-connection `authenticate` failures rate-limited (5,
  then 30 s lockout). Event streams idle-time-out after 10 min
  (resumable by cursor); transfer streams must progress ≥ 64 KiB per
  30 s or are aborted with `limit-exceeded` **[R1-7]**.

### 6.3 Wire completeness and versioning [rev-9]

Every referenced wire type — `CreateSandboxRequest`, `SandboxInfo`,
`ExecRequest`, `CommandInfo`, `DestroyResult`, `WorkspaceRevision`,
`WorkspaceCheckpoint`, `PreviewInfo`, `BackendCapabilities`,
`RestoredTarget`, `CommandEvent`, error `details` — receives a complete
zod schema in `packages/protocol` before any daemon code exists: exact
required/optional fields, closed state enumerations, integer bounds
(`sequence` and byte sizes are safe integers; binary payloads are
`Uint8Array`), strict unions (no cross-variant fields), and an explicit
enumeration of which `*Info` fields are client-visible. Schema
completeness is the merge gate for implementation step 1 (§17).
`protocolVersion` lives in `capabilities()` (§6.4).

`SandboxInfo` embeds `SandboxResourceInfo` **[TL-11]**:

```ts
interface SandboxResourceInfo {
  configured: { cpus: number; memoryMb: number; storageGb: number };
  observed?: {
    hostMemAvailableMb?: number;
    workspaceBytes?: number;
    retainedOutputBytes?: number;
    checkpointBytes?: number;
  };
}
```

### 6.4 Capability discovery [TL-3]

Capability discovery is structured so backend differences are explicit
claims, not absences. The contract suite asserts unsupported features
are `false`, never merely missing.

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
    guestEgress: "disabled";
    hostnameAllowlist: false; cidrAllowlist: false;
  };
  secrets: { injection: false };
  limits: {
    maxSandboxes: number; maxCommandSeconds: number;
    maxConcurrentCommandsPerSandbox: number;
  };
}
```

The milestone-one `smol-local` backend truthfully reports: `lifecycle:
{ persistentDisk: true, stopStart: true, memorySuspend: false,
vmSnapshot: false, fork: false }`; `process: { exec: true,
streamingOutput: true, outputReplay: true, stdin: false, signals: true,
pty: false, survivesDaemonRestart: false }`; `ingress: {
mode: "predeclared-loopback", http: true, websocket: true, rawTcp:
true, authenticated: false, wakeOnRequest: false }`; `network: {
guestEgress: "disabled", hostnameAllowlist: false, cidrAllowlist:
false }`.

## 7. Identity and naming

- IDs: `sbx_…`, `cmd_…` (crypto-random, opaque, never authority); caller
  supplies `operationId` (≤ 128 chars).
- `displayName`: `adjective-noun-suffix4` from curated in-repo word
  lists, crypto-random, 4-char base32 suffix, unique in the journal,
  persisted before `Machine.create`. smol machine name =
  `sbx-<displayName>` **[A0 F9]**.

## 8. Durability model

### 8.1 Journal

SQLite, WAL, single daemon writer. The whole state root
(`~/.local/state/sandboxd/`) is created `0700`, files `0600`, opened
`O_NOFOLLOW`; temp files are created exclusively and renamed into place
**[R1-11]**.

```text
sandboxes(session_id PK, display_name UNIQUE, machine_name UNIQUE, owner_id,
          state, fencing_generation, workspace_generation, cpus, memory_mb,
          storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
          created_at, expires_at, destroyed_at, last_error_code)
operations(owner_id, operation_id, kind, session_id, params_hash,
           fencing_generation, state, result_json, created_at, updated_at,
           PRIMARY KEY (owner_id, operation_id))            -- [R2-11]
commands(command_id PK, session_id, operation_id, argv_json, cwd,
         env_names_json,       -- names only; values are never persisted [rev-8]
         timeout_seconds, state, cancel_cause, exit_code, reason_code,
         next_sequence, spool_bytes, earliest_retained_sequence,
         created_at, started_at, ended_at)
command_output(command_id, sequence, kind, data BLOB, created_at,
               PRIMARY KEY (command_id, sequence))
sturdy_refs(ref_hash PK, kind, session_id, command_id NULL, owner_id,
            policy_json, fencing_generation, created_at, expires_at,
            revoked_at)
checkpoints(checkpoint_id PK, session_id, operation_id, content_digest,
            size_bytes, state, created_at, retained_until)   -- state: staging|committed|failed|deleted
events(seq PK AUTOINCREMENT, session_id, kind, detail_json, created_at)
operation_ledger(owner_id, operation_id, kind, session_id, params_hash,
                 terminal_outcome, created_at,
                 PRIMARY KEY (owner_id, operation_id))  -- compact, outlives artifacts [rev-6]
```

Operational bounds **[rev-8]**: schema versioning via `PRAGMA
user_version` with forward-only migrations; WAL mode with
`wal_autocheckpoint` plus an explicit TRUNCATE checkpoint after any
prune deleting > 64 MiB, followed by `PRAGMA incremental_vacuum`;
output replay reads in short paginated transactions (≤ 256 rows each)
so long-lived readers never pin the WAL; `create` and
workspace/checkpoint admission require ≥ 1 GiB free on the state
volume, else `host-capacity`; a write hitting a full volume fails its
whole operation (`host-capacity`), never half-commits. Environment
*values* are never persisted: the journal stores env names and the
canonical params hash (which covers the values); values live only in
daemon memory during launch — commands cannot survive a restart
(**F1/F2**), so replay never needs them.

### 8.2 Operations, idempotency, and replayed capabilities

Every mutation carries `operationId`. Acceptance inserts the operation
row — `(owner_id, operation_id)` key; recorded `kind`, `session_id`,
`fencing_generation`, canonical `params_hash` — in the same transaction
as the mutation's first state transition. Replay matching all recorded
fields returns the recorded result; any mismatch →
`operation-conflict` **[R2-11]**. States: `accepted → running →
succeeded | failed | outcome-unknown`; `outcome-unknown` is surfaced,
never auto-retried.

Idempotency outlives artifact retention **[rev-6]**: when operation
rows and artifacts are pruned at `retentionDays`, a compact
`operation_ledger` row (owner, operationId, kind, session, params hash,
terminal outcome) is retained for `ledgerRetentionDays` (default 90).
Replaying an operation whose artifacts are gone returns its recorded
terminal outcome with `details.artifactsExpired: true` — it never
re-executes; a params mismatch is still `operation-conflict`. Only
after ledger expiry may an operation ID be reused.

Capability-producing operations (`create`, `exec`) commit the resource
row, the sturdy-ref row, and the operation result in one transaction.
On replay after a lost response, the daemon **mints a fresh equivalent
sturdy ref** in a new transaction and returns it with a fresh live
handle; replay is semantically equivalent, not byte-identical **[R2-12]**.
On replay of `putWorkspace`, the incoming archive stream is cancelled
without reading **[R2-11]**.

### 8.3 Per-session operation mutex and linearization [R2-1, R2-10]

Each session has one daemon-side async mutex. Every external effect
(`Machine.*` call, workspace/checkpoint filesystem work) runs inside a
three-phase envelope executed under that mutex:

1. **Admit** (SQLite tx): validate fencing generation, record operation
   `running` + transitional resource state (`creating`, `starting`,
   `stopping`, `destroying`, `importing`, `checkpointing`).
2. **Effect**: the SDK/filesystem call.
3. **Resolve** (SQLite tx): record terminal operation state + resource
   state.

Fence advancement acquires the same mutex: admitted operations finish;
later calls from the old generation fail at admit, before any effect.
The generation check is inside the admit transaction's UPDATE … WHERE.
Incompatible operations (exec vs. import vs. lifecycle) serialize on
the same mutex; commands run concurrently after launch, but their
launch and terminal transactions go through it.

### 8.4 Recovery table [R2-1, R2-9]

Startup reconciliation runs these ordered passes; every repair updates
resource and operation rows in one transaction:

1. **Integrity**: journal readable; `staging` checkpoint rows whose
   finalized file (named by `checkpoint_id`) exists and digest-verifies
   are adopted `committed`; `staging` rows with missing, partial, or
   mismatched files are `failed` and their `.tmp` files deleted
   **[R2-4]**.
2. **Commands**: `accepted`/`running` commands → terminal `interrupted`
   with `reason_code = "daemon-restart"` (**F1/F2** make survival
   impossible); `cancel_requested` commands → the terminal state their
   recorded `cancel_cause` requested (`canceled` or `timeout`) — the
   kill was durably requested before the crash and the restart
   guarantees the process is dead **[rev-3]**. Both insert the terminal
   `error` event row at `next_sequence` in the same transaction (§9.3)
   **[R2-8]**; the held operation → `succeeded` if launch was durable,
   else `outcome-unknown`.
3. **Transitional sandboxes** (probe the backend before deciding):
   - `creating`: `Machine.connect(machine_name)`; if it exists and the
     journal row is complete → `ready`; otherwise delete any discovered
     machine, release the port, mark `failed`. Never leak a machine.
   - `starting` → probe: running → `ready`; else remain `stopped`.
   - `stopping` → probe: stopped → `stopped`; running → retry stop.
   - `importing`/`checkpointing` → operation `outcome-unknown`; the
     sandbox returns to its base state (`ready` or `stopped`); the
     `/workspace` symlink is re-pointed (idempotent rename) at the
     journal's `workspace_generation` before any unreferenced generation
     directory is deleted **[R2-1, R2-3]**.
   - `destroying` → re-run destroy (idempotent).
4. **Expiry before reconnect** **[R2-9]**: overdue `ready`/`stopped` rows
   go to `expired → destroying` without restarting the VM.
5. **Reconnect** remaining `ready` rows via `Machine.connect`; failure →
   `failed` + `last_error_code` (machine record retained for GC).
   `stopped` rows stay stopped.
6. **GC**: release ports of terminal rows; delete machines/disks still
   present for `failed` or terminal rows (mark → delete → finalize,
   journaled) **[R2-9]**; revoke expired refs; prune spools/checkpoints/
   journal tombstones per §13.

### 8.5 Sandbox lifecycle

```text
creating -> ready <-> (stopping -> stopped -> starting) -> destroying -> destroyed
creating -> failed;  ready|stopped -> expired -> destroying;  any -> failed
```

Expiry is journal-clock-based (`Clock` injectable), default TTL 4 h, max
24 h, sweeper interval 60 s.

**Lifecycle terminology [TL-4]**: milestone-one sandboxes have one
lifecycle mode, **persistent** — the guest filesystem survives
`stop()`, daemon restart, and subsequent `start()` where the backend
supports it; guest memory and running processes never survive.
`stop()` terminates guest execution while retaining the persistent
disk. `start()` reconnects or reboots the persistent machine from
disk. `destroy()` removes the machine and its disk. Expiry *destroys*
the sandbox; it is not an inactivity-triggered suspend. Future
backends may add `ephemeral` (expiry terminates and deletes),
`memory-suspendable`, `snapshot-capable`, and `forkable` modes —
exposed through `BackendCapabilities` (§6.4), never by changing the
semantics of existing operations.

**Destruction order** **[R1-4, rev-1]**: one admit transaction moves
the row to `destroying`. That state — checked at every admit under the
session mutex — is what blocks all other mutations (`invalid-state`)
from that instant, which enforces R1-4's "revoke write authority before
external teardown" without touching `revoked_at`: only replay of the
same destroy (and reads, per retention) succeed. Then: cancel/settle
commands (§9.4), final workspace checkpoint per the policy below,
`Machine.delete`, port release, resolve transaction recording
`DestroyResult.finalCheckpoint: checkpointId | { skipped: reasonCode }`.
Refs are fully invalidated (`revoked_at`) only at `destroyed`, and
read-capable retention refs at retention expiry (§8.6).

**Final-checkpoint policy [rev-4]**: storage for one final checkpoint
per sandbox is reserved *outside* the explicit-checkpoint budget (§13).
Explicit `destroy` defaults to **safe**: if commands cannot settle or
the final checkpoint fails (space, size, corruption, 120 s bound), the
destroy operation *fails* and the row returns to its base state —
`destroying → ready|stopped` is a legal, journaled compensating
transition. The caller may then retry with a **new** operationId and
`discardWorkspace: true` to skip the checkpoint deliberately (same
params-hash rules as any operation). **Expiry** is best-effort: it
attempts the checkpoint, journals `final-checkpoint-failed` on failure,
and proceeds to deletion — abandoned sandboxes must not accumulate
because their workspaces cannot be archived.

**Teardown honesty [rev-2]**: `Machine.delete` is never called while a
stream is live, and until A1 spike #3 demonstrates a forced-teardown
API the spec claims none. If a stream survives the SIGKILL escalation
(§9.4): a `stop` fails truthfully (sandbox stays `ready`); a `destroy`
resolves `outcome-unknown` with the row parked at `destroying`, and
completing teardown requires a daemon restart — recovery pass 3
finishes the job, which **F1** guarantees is possible (the VM died with
the daemon). The 30 s bound on `Machine.delete` is a timer on the
daemon's promise, not an abort of the native call: at 30 s the
operation resolves `outcome-unknown`, a late return is ignored, and
reconciliation decides the final state. Destroy is idempotent,
including on missing machines.

### 8.6 Sturdy references

`sr_<base64url(32 bytes)>`; stored as SHA-256 hash with owner, kind,
policy, fencing generation, expiry, revocation. `revoked_at` means
**complete invalidation** **[rev-1]** — set only when the sandbox
reaches `destroyed` (write-capable refs), at retention expiry
(read-capable refs), or by explicit full revocation; it is never used
to express partial loss of write authority, which is always dynamic
(generation comparison at admit, §8.7). Restore constructs a fresh
attenuated target after validating hash → owner → revocation → expiry;
all failures are `invalid-reference` **[R1-1]**. A ref from an
older fencing generation restores *successfully* but attenuated to
read-only permissions per §8.7 — staleness is indistinguishable at
restore time from a deliberately read-only grant, and write calls on
the restored target fail `fenced` at admit. Refs never appear in logs
beyond a 6-char hash prefix.

### 8.7 Fencing [R1-3]

`fence advance` (dev CLI) runs under the session mutex and increments
the generation. No `revoked_at` is written **[rev-1]**: authority loss
is dynamic — every target, live or later restored, whose ref carries an
older generation is attenuated to its read subset (`inspect`,
`command.read`, `events`, `workspace.read`) at each admit, so write
authority of **all** older session *and command* refs ends atomically
with the generation bump. Old refs may still restore
read-only targets (`inspect`, `events`) per policy; they can never
regain `exec`, `cancel`, workspace-write, or lifecycle authority.
`cancel` is a write. Restored targets re-read the generation at every
admit, so a stale in-memory target cannot mutate after a transfer.

## 9. Command execution

### 9.1 Validation

argv non-empty, no NULs anywhere, each arg ≤ 8 KiB, total ≤ 128 KiB; env
≤ 64 entries, names `[A-Z_][A-Z0-9_]*` ≤ 128 B, values ≤ 8 KiB, no NULs,
and names must not collide with a fixed denylist (`LD_*`, `ENV`,
`BASH_ENV`, `SHELLOPTS`, `IFS`, `PS4`, `PATH`) **[R1-10]**; cwd is an
absolute path, lexically normalized, required to be `/workspace` or
below, resolved in-guest immediately before exec with symlink-escape
rejection; `timeoutSeconds ≤ 1800`.

### 9.2 Launch handshake [R2-2]

The command journals as `accepted`, then launches under a shim held by
`execStream` **[A0 F3]**. The shim (fixed daemon-owned text; user argv
passed only as positional parameters) runs with a minimal daemon-owned
environment, creates a new process group (`setsid`), writes
`<pgid> <bootId>` to `/run/sbx/<commandId>.pid`, prints a handshake line
`SBX-LAUNCHED <commandId>` to stdout, applies the user environment, and
`exec`s the user argv. The daemon marks the command `running` only after
the handshake line arrives (the line is consumed, not spooled); if the
stream ends before the handshake, the command is `failed`
(`launch-failed`), never `outcome-unknown`.

### 9.3 Terminal truth [R2-8]

Exactly one transaction commits: the terminal `exit`/`error` event, the
command's terminal state + `ended_at` + `exit_code`/`reason_code`, and
any dependent operation transition. Stream closure without a durably
observed exit → `interrupted` (known cause) or `outcome-unknown`; never
inferred success. The `exec` *operation* succeeds when durable identity
+ launch are committed, independent of the command's eventual exit.
Terminal states: `succeeded`, `failed`, `canceled`, `interrupted`,
`timeout`, plus non-terminal `accepted`, `running`, and
`cancel_requested` with `cancel_cause: "user" | "timeout" | "stop" |
"destroy"` — the cause decides which terminal state a settled or
recovered cancellation commits **[rev-3]**.

### 9.4 Cancellation and stop-order [R1-5, R2-2]

`cancel` marks `cancel_requested`, then (outside SQLite, under the
session mutex) reads the pidfile with a strict parser — bounded decimal
pgid + matching bootId, rejected otherwise — and signals the process
group: SIGTERM, 5 s, SIGKILL, via SDK exec with argv (never shell
interpolation). `canceled` is committed only when the held stream
settles. If signaling fails or the stream survives SIGKILL, the command
stays `cancel_requested` — the spec deliberately claims **no** stronger
mechanism: whole-VM stop is unavailable while a stream is live (**F4**),
so the honest completion path is the daemon-restart teardown of §8.5
**[rev-2]**. The pidfile lives in the guest and is forgeable; per-command
cancel is explicitly cooperative (§2) **[R1-5]**. A forged pidfile can at
worst kill other guest processes in the same (single-tenant, disposable)
VM.

**Timeouts [rev-3]**: the deadline is `started_at + timeoutSeconds` on
the injectable `Clock`, armed when `running` commits. On expiry the
daemon runs the same escalation with `cancel_cause = "timeout"`:
`cancel_requested` → SIGTERM → 5 s → SIGKILL → terminal `timeout`
committed only when the stream settles (§9.3), with a terminal `error`
event carrying `reasonCode: "timeout"`. A timed-out stream that will
not settle follows the same unkillable path as cancellation. Timers are
never persisted: a restart interrupts or terminalizes every non-settled
command anyway (§8.4 pass 2), so deadlines exist only for commands this
daemon process launched.

`stop(sandbox)`: cancel all running commands; wait ≤ 10 s for streams to
settle; if any stream is still live, **fail the stop operation** with
`limit-exceeded` and leave the sandbox truthfully `ready` — never call
`Machine.stop` with an active stream **[A0 F4, R2-2]**. The failed stop
operation is terminal and replays its recorded failure (§8.2); a
subsequent stop with a **new** operationId escalates: SIGKILL the
process groups, wait another 10 s; commands whose streams end without
exit events become `interrupted` (`guest-stop`). If a stream survives
even that, the second stop also fails truthfully and teardown falls to
§8.5's daemon-restart path **[rev-2]**.

### 9.5 Durable sequenced output [R2-6, R2-7]

The spool writer allocates `sequence`, inserts `command_output`, and
updates `spool_bytes`/`next_sequence` in one transaction; publication to
subscribers happens only after commit. Subscriber registration happens
under the writer's lock and captures the committed high-water sequence:
replay from SQLite through the high-water mark, then live events above
it, deduplicated by sequence — no gap, no duplicate.

Batching: flush ≤ 50 ms or 64 KiB. Spool cap 8 MiB/command: oldest
stdout/stderr rows are pruned, `earliest_retained_sequence` advances,
and the terminal event row is never pruned. `events({ after })` with
`after + 1 < earliest_retained_sequence` fails with `cursor-pruned`
carrying `earliestRetainedSequence`; callers resume from there
**[R2-6]**. Slow subscribers get per-subscriber bounded queues (1 MiB);
overflow errors that subscriber's stream with `subscriber-lagged`.

### 9.6 Aggregate limits [R1-7]

Per sandbox: ≤ 8 concurrent running commands, ≤ 16 event subscribers,
≤ 100 commands/hour, ≤ 64 MiB total retained spool (oldest terminal
commands' output pruned first). Global: ≤ 256 MiB spool, ≤ 4 GiB
checkpoint store, ≤ 8 concurrent transfers, RPC limits per §6.2.
Terminal command output is GC'd with its sandbox's retention (§13).

## 10. Workspace: generations, transfer, checkpoints

### 10.1 Generations [R2-3]

`/workspace` in the guest is a symlink to the active generation
directory `/ws/gen-<n>` — **sealed during import, writable after
activation** (the active generation is precisely where commands write)
**[rev-5]**. The journal's `workspace_generation` is authoritative, and
only the journal is trustworthy: hostile guest root can rewrite the
symlink, mutate or delete `/ws/gen-*`, or plant look-alike directories.
The daemon therefore verifies and repairs the pointer (readlink
compared to the journal, idempotent re-rename) after each command
settles, before every export/checkpoint/import — deterministic there,
since the tree is quiescent — and during recovery. Durability protects
the workspace against *infrastructure* interruption; a guest that
destroys its own files has destroyed them, and checkpoints are the
recovery path for that. Import/restore build
`/ws/gen-<n+1>` fully, then commit: admit tx (`importing`) → build →
atomic symlink replacement (rename) → resolve tx recording the new
generation → delete older generations. A crash leaves either the old or
the new generation authoritative per the journal, never a half state;
recovery (§8.4) deletes unreferenced build directories. Workspace
mutation **and `getWorkspace`/checkpoint export** require **no running
commands** and serialize on the session mutex against exec launch, so
every archive the daemon produces is a consistent snapshot of a
quiescent tree **[R2-3, R2-5]**.

### 10.2 Transfer [R1-6]

`PutWorkspaceRequest` declares `{ operationId, archiveSha256,
compressedSizeBytes, expandedSizeBytes, gzip }` up front so the
idempotency hash is complete before streaming **[R2-11]**; the trusted
parser fails the import if actual expansion exceeds the declaration. Bounds: ≤ 512 MiB compressed, ≤ 2 GiB expanded total,
≤ 512 MiB per file, ≤ 64 KiB PAX/extended metadata per entry, ≤ 100k
entries, path ≤ 1 KiB, depth ≤ 64. The declared expanded size is
reserved against the sandbox's storage quota at admit
(`expandedSizeBytes`); over-reservation fails fast with
`limit-exceeded` **[R1-6]**.

The daemon **parses the tar stream itself in a trusted component**
(streaming parser, never extracting on the host): verifies the declared
digest and size, walks every header, and rejects absolute paths, `..`
after normalization, control bytes/newlines in names, duplicate
conflicting entries, devices, FIFOs, sparse files, entries exceeding
per-file/total expansion bounds, and link targets escaping the
workspace root **[R1-6]**. Only the validated, content-addressed byte
stream is then written into the guest; immediately before extraction
the guest temp file's SHA-256 is recomputed in-guest and compared to
the declared digest, then extracted (`tar -x` into the new generation
dir, 120 s bound) — in-guest `tar -t` is not the validator, and the
digest recheck closes the guest-side TOCTOU **[R1-6]**.
`getWorkspace` streams the in-guest tar back under the same size bounds.

### 10.3 Checkpoints [R2-4, R2-5]

A `WorkspaceCheckpoint` contains only a recoverable representation of
`/workspace` **[TL-2]**. It does not preserve guest memory, running
processes, open file descriptors, network connections, or
operating-system state. Future `VmSnapshot` and `fork()` capabilities,
if a backend supports them, are separate protocol operations with
separate durability and security semantics.

`checkpointWorkspace` requires no running commands and holds the
session mutex through archive creation **[R2-5]**. Flow: admit (`staging` row) →
`getWorkspace` into `checkpoints/<sessionId>/<checkpointId>.tar.gz.tmp`
→ hash → `fsync` file → rename → `fsync` dir → resolve tx (`committed`
+ digest + size). Recovery handles temporaries and orphans (§8.4,
pass 1).
`restoreWorkspaceCheckpoint` materializes a committed checkpoint as a new
workspace generation via §10.1; it is the documented recovery path for
"checkpoint and recover uncommitted state" **[R2-4]**. Automatic
checkpoints happen only before destroy **[R2-15]**; explicit ones any
time the no-running-commands precondition holds.

## 11. Preview

`create` may declare `ports: [{ guest: 8787 }]` (only 8787). The daemon
allocates a host port from 42000–42099 and passes it to
`Machine.create` **[A0 F8]**. No caller-supplied addresses or ports.

Milestone one implements exactly one ingress mode **[TL-7]**:
**`predeclared-loopback`** — the port is fixed at sandbox creation,
loopback-bound, and unauthenticated (an accepted same-UID/local-user
gap per §2 **[R1-9]**). It is not a general port-exposure API.

```ts
interface PreviewInfo {
  displayName: string;
  guestPort: 8787;
  localUrl: string;
  access: "loopback-unauthenticated";   // stated so callers never assume publishable
  protocols: ("http" | "websocket" | "tcp")[];
}
```

Future ingress modes are `authenticated-session` (a route bound to a
sandbox session, guest port, protocol, audience, and expiry — the
tunnel-milestone replacement) and `explicitly-public`, which requires a
distinct authority and is never implied by exposing a port. Future
optional ingress capabilities — HTTP forwarding, WebSocket upgrades,
gRPC, raw TCP tunnels, wake-on-request for a stopped or suspended
sandbox — are each independently discoverable (§6.4). A backend must
not advertise `authenticated: true` when it returns only an
unguessable or loopback URL.

## 12. Authentication and host safety

- Transport per §6.2 (Unix socket default).
- Dev grant: exactly 43 base64url chars (32 bytes), generated at first
  start into `~/.local/state/sandboxd/dev-grant` (0600). `authenticate`
  rejects any other length before a fixed-size constant-time compare
  **[R1-8]**, rate-limited per §6.2. Grants/refs never logged (§6.1).
- Config file is daemon-owned; nothing in it is settable via RPC.
- Resource policy: ≤ 2 concurrent non-destroyed sandboxes; per sandbox
  cpus ≤ 2, memoryMb ≤ 3072, storageGb ≤ 10. Admission reserves
  configured maxima, not current usage **[rev-7]**:
  `hostTotalMb − hostReserveMb (4096) − Σ memoryMb(admitted, non-destroyed)
  ≥ requested memoryMb`, else `host-capacity`. Because guest memory is
  demand-allocated **[A0 F7]**, idle guests would otherwise admit past
  what their limits promise; current `MemAvailable ≥ 2048 MiB` remains a
  secondary live-pressure check.
- Guest networking is not plumbed at all **[A0 F6]**, under a
  **default-deny invariant [TL-8]**: absence of a network-policy field
  means no egress; unsupported policy mechanisms fail closed; a backend
  must never interpret an unsupported allowlist as unrestricted access;
  DNS availability alone does not imply internet access; preview
  ingress grants no outbound access; provider image-pull behavior is
  not guest application egress. Future policies may add hostname and
  CIDR allowlists — typed capability services remain preferred for
  credentialed Git, database, Cloudflare, and third-party operations.
  Secret injection into the guest is unsupported in milestone one, and
  provider support for injected secrets must never implicitly enable it
  through the portable protocol. Milestone one asserts unreachability
  (where the platform permits meaningful testing) of: DNS, direct IPv4
  and IPv6 addresses, loopback/private/link-local/metadata ranges,
  redirect targets, other sandboxes, and host services; the same matrix
  becomes the egress-policy regression suite when allowlists arrive.
- State root `0700` throughout **[R1-11]**; daemon runs as `jmorrell`
  (systemd hardening deferred); project code never executes on the host.

## 13. Retention and artifact lifecycle [R2-13]

Precedence at destruction (and expiry, same path): VM + disks deleted
immediately; preview port released immediately; write refs revoked at
`destroying` (§8.5), read refs at `destroyed`; command spools and
journal rows tombstoned and deleted after `retentionDays` (default 7);
checkpoints kept `retentionDays` then deleted, with the per-sandbox
byte budget (512 MiB) enforced at creation time — explicit checkpoints
that would exceed it fail with `limit-exceeded` rather than silently
evicting **[R2-13]**. The final-checkpoint reserve (§8.5) sits outside
this budget, so one final checkpoint per sandbox is always storable
within the global bound **[rev-4]**. `operation_ledger` rows outlive
every other artifact (`ledgerRetentionDays`, default 90) so idempotency
does not silently expire with the artifacts **[rev-6]**.

### 13.1 Structured measurements [TL-11]

The `events` journal emits structured records (not log lines) for:
creation and development-ready latency; stop/start duration; command
wall time and output bytes; workspace size; checkpoint size and
duration; preview readiness; cleanup duration and failures. Live
observed values surface through `SandboxResourceInfo` (§6.3). No
billing — the purpose is empirical backend comparison (PLAN.md's
measurement list) and OpenCode-facing status. Filesystem deletion is mark (journal) → unlink →
finalize (journal); crash between phases is repaired by recovery pass 6.
All intervals run on the injectable `Clock`.

## 14. Dev image strategy [A0 F6, F10; R2-14]

Milestone one runs on the SDK's default local rootfs and **does not
claim a pinned guest image**: the pin is the exact `smolmachines`
version in the lockfile (which bundles the rootfs), recorded in
`BackendCapabilities.backend.version`. Digest-pinned custom dev images
(needed for the OpenCode toolchain milestone, since guests cannot
install packages) are A1 spike #1; the config key for an image pin
ships only when that spike lands.

Image evaluation measures both **time to guest boot** and **time to
development-ready** **[TL-9]** — development-ready meaning the guest
can execute the fixture's tests and start its pinned Wrangler version
without depending on guest egress. Compare: default bundled rootfs;
digest-pinned OCI development image; persistent prepared-machine
restart; future VM snapshot/fork if a backend supports it. Record image
digest, backend version, architecture, boot latency, ready latency,
disk growth, and idle memory as structured measurements (§13.1). The
eventual development image should contain Node and package tooling,
pinned Wrangler, git, rg, archive/hash utilities, the command shim (or
guest runtime agent), and fixture dependencies where practical.

## 15. A1 spike questions

1. `Machine.create({ image })` locally: support, pull semantics, digest
   pinning (§14).
2. Host-reboot workspace durability (needs a reboot window).
3. `execStream` failure-mode map (guest OOM, stop from another path, SDK
   errors) → terminal command states (§9.3); includes whether
   `Machine.delete` can block on SDK-internal state with no live stream
   (§8.5).
4. SDK file-write throughput for ~100 MiB archives (validates §10.2
   bounds).
5. Evaluate a fixed guest-side sandbox agent for runtime ergonomics
   **[TL-6]**: start/inspect/signal/wait for processes, captured
   stdout/stderr replay, stdin, service status, eventual PTYs, bounded
   file operations. Because the VM dies with sandboxd (**F1**), the
   agent cannot make commands survive daemon restart on the local
   backend — its value is consistent runtime semantics, detachment from
   individual RPC handlers, and long-running services such as
   `wrangler dev`. Compare: (1) the milestone-one execStream shim,
   (2) a small fixed guest supervisor, (3) any runtime agent already
   supplied by `smolmachines` (the guest ships `smolvm-agent` — see
   A0 findings). Do not implement a custom supervisor unless the A2
   Wrangler/OpenCode requirements justify it.

## 16. Acceptance test

The brief's 14-step acceptance test, amended:

- Step 2 (authenticate): also asserts `capabilities()` reflects the
  running backend and config **[R2-15]**.

- Step 8 (reconnect/resume): resume is from any **retained** cursor;
  a deliberately pruned cursor must produce `cursor-pruned` with the
  earliest retained sequence **[R2-6]**.
- Step 9 (lost response): driven by the injected `FaultInjector`;
  replay returns a *fresh equivalent* sturdy ref/handle **[R2-12]**.
- Step 10 (daemon restart): previously running commands are
  `interrupted`/`reason_code="daemon-restart"`, never still-running or
  succeeded **[A0 F1/F2]**; workspace generation pointer is intact.
- Step 12 (expiry): via the controllable `Clock`.
- Step 14 (retention): verified with backend inspection hooks —
  machines/disks enumerated through the SDK, ports probed, refs
  rejected, spools/checkpoints/journal rows checked against §13 —
  rather than "RPC targets released" **[R2-13, R2-15]**.
- New step 15: cancellation truth — cancel a busy-looping command
  (verify `cancel_requested → canceled` only after stream settle), then
  a SIGTERM-ignoring command (verify SIGKILL path), then verify `stop`
  with an unkillable stream fails truthfully; the new-operationId retry
  escalates, and if the stream still survives, the retry also fails,
  `destroy` parks at `destroying`/`outcome-unknown`, and a daemon
  restart completes teardown **[R2-2, rev-2]**.
- New step 17: timeout truth — a normal timeout (terminal `timeout` +
  `error` event only after stream settle) and a SIGTERM-ignoring
  timeout (SIGKILL path), both driven by the injected `Clock`
  **[rev-3]**.
- New step 18: safe-destroy policy — a destroy whose final checkpoint
  cannot fit fails and returns the sandbox to its base state; retry
  with `discardWorkspace: true` succeeds; an expiring sandbox in the
  same condition is deleted best-effort with `final-checkpoint-failed`
  journaled **[rev-4]**.
- New step 16: workspace generation crash-safety — crash (fault
  injection) mid-import and mid-checkpoint; recovery must leave the
  journal-selected generation authoritative and no orphan files
  **[R2-3, R2-4]**.

Contract suite runs on `FakeBackend` everywhere and on
`SmolLocalBackend` on debian-mbp (`SANDBOXD_IT=1`).

The backend-neutral contract suite additionally asserts **[TL-12]**:
capability claims match observed behavior; stop/start preserves files
but not processes when `memorySuspend: false`; a workspace checkpoint
never claims process preservation; output replay follows the
advertised cursor semantics; unsupported PTY/snapshot/fork operations
fail explicitly (never degrade silently); preview authentication
matches the advertised `access` mode; disabled egress is actually
disabled (§12 matrix); expiry follows the advertised lifecycle mode;
and backend IDs / provider machine IDs never act as authorization. A
future Tensorlake (or smol cloud) adapter would likely run in the
coordinator or an OpenCode plugin rather than inside the Debian
sandboxd process — it must nevertheless pass this same portable suite.

## 17. Implementation order

1. `protocol` package: schemas, error codes, interfaces.
2. Journal + operation envelope (§8.3) + recovery table on `FakeBackend`;
   contract tests from day one.
3. Names, sturdy refs, fencing.
4. Cap'n Web targets on the Unix socket; restore-after-disconnect tests.
5. A1 spike #3 **first** — the execStream failure-mode map and
   `Machine.delete`/`Machine.stop` blocking behavior gate the teardown
   semantics **[rev-2]** — then `SmolLocalBackend`: shim handshake exec,
   durable spool, cancellation, timeout, stop-order.
6. Workspace generations + trusted tar validator + checkpoints/restore.
7. Preview port allocation.
8. Expiry sweeper + full startup reconciliation.
9. Acceptance suite on debian-mbp; A1 spikes interleaved.
10. Only then: OpenCode adapter work (next spec).

## 18. Deferred

Grouped by plane **[TL-13]**:

- **Runtime:** guest supervisor/agent, stdin, PTYs, SSH-like access.
- **Lifecycle:** memory-preserving suspend/resume, VM snapshots, forks,
  prepared pools, periodic checkpoints.
- **Ingress:** authenticated previews, public previews, WebSocket/gRPC
  policy, raw TCP tunnels, wake-on-request.
- **Network:** hostname/CIDR allowlists, capability-service routing.
- **Backends:** smol cloud and Tensorlake contract adapters.
- **Transport/auth:** Cloudflare Tunnel, coordinator-issued grants,
  multi-principal auth, HTTP batch.
- **Host:** systemd hardening, checkpoint replication off-host.
- **Protocol surface:** `list()`, OpenCode adapter (next spec),
  Wrangler-in-guest (A2).
- **Orchestration** (hosted Git, versioned shared volumes, application
  workflows, queues, retries, multi-host scheduling): intentionally
  outside sandboxd unless a concrete coding-agent requirement
  demonstrates otherwise.

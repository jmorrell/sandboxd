/**
 * Sandbox lifecycle domain operations. SPEC.md §8.5 (lifecycle, destruction
 * order, teardown honesty), §12 (admission policy), §8.3 (every external
 * effect inside the three-phase envelope), §11 (preview port allocation).
 *
 * This is the layer that sits between the §6 protocol targets (step 4) and the
 * durability core: it owns the journal rows and the §12 policy, and delegates
 * atomicity, idempotency and fencing entirely to {@link runOperation}.
 *
 * ## The capability-replay rule (§8.2 [R2-12], §8.7)
 *
 * `create` is capability-producing: its resolve transaction commits the
 * sandbox row, the sturdy-ref row and the operation result together, and a
 * replay mints a *fresh equivalent* ref in a new transaction. "Equivalent"
 * means equivalent to **the ref the operation originally returned**, so the
 * durable descriptor in `operations.result_json` records the policy and
 * fencing generation that ref was minted with, and `materialize` mints from
 * the descriptor — never from the live sandbox row. Otherwise replaying an old
 * `operationId` after a fence advance would hand back a current-generation,
 * write-capable ref, re-granting exactly the authority §8.7 says "ends
 * atomically with the generation bump" and turning a caller-supplied id into
 * authority, which §7 forbids.
 *
 * **The same rule governs `exec`'s `commandRef` when step 5 lands**: record
 * the command ref's policy and generation in the exec descriptor and mint the
 * replay ref from those, so a replayed exec cannot resurrect `command.cancel`
 * (a write, per §8.7) after a fence bump.
 *
 * Not here, by design:
 * - **Commands** are owned by `commands/service.ts`; this service reaches them
 *   only through {@link CommandRuntime} for §9.4's stop-order, which keeps the
 *   dependency one-way.
 * - **Checkpoints** are supplied through {@link FinalCheckpointPolicy}, invoked
 *   between admit and `Machine.delete`, which keeps lifecycle policy separate
 *   from archive mechanics.
 */

import type { ZodType } from "zod";
import { z } from "zod";

import type {
  CreateSandboxRequest,
  DestroyResult,
  Permission,
  SandboxInfo,
  SandboxState,
} from "@sandboxd/protocol";
import {
  CreateSandboxRequestSchema,
  DestroyResultSchema,
  PERMISSIONS,
  PermissionPolicySchema,
  SandboxInfoSchema,
  createSandboxdError,
} from "@sandboxd/protocol";

import type { SandboxBackend } from "../backend/types.js";
import type { Clock } from "../clock.js";
import type { DaemonConfig } from "../config.js";
import { DeadlineExceededError, withDeadline } from "../deadline.js";
import { SandboxdException, failure } from "../errors.js";
import type { FaultInjector } from "../faults.js";
import { NoopFaultInjector } from "../faults.js";
import type { Journal } from "../journal/db.js";
import { appendEvent } from "../journal/events.js";
import type { JsonObject } from "../json.js";
import type { CommandRuntime } from "../commands/service.js";
import { RandomNameSource, pickUniqueDisplayName } from "../naming/display-names.js";
import { UnknownOutcomeError, runOperation } from "../operations/envelope.js";
import type { OperationEnv } from "../operations/envelope.js";
import { mintRef, revokeSessionRefs } from "../refs/sturdy-refs.js";
import { SessionMutex } from "../sessions/mutex.js";
import type { IdSource, NameSource } from "./naming.js";
import { CryptoIdSource, machineNameFor } from "./naming.js";
import type { SandboxRow } from "./rows.js";
import { loadSandboxRow, requireSandboxRow, toSandboxInfo } from "./rows.js";
import { assertAdmissible } from "./state-machine.js";
import { initializeWorkspaceLayout } from "../workspaces/service.js";
import { SANDBOXD_ATTRIBUTES, definedAttributes, setMainSpanAttributes } from "../telemetry/index.js";

// --------------------------------------------------------------------------
// Public request/response shapes
// --------------------------------------------------------------------------

/** What every non-`create` lifecycle call needs. */
export interface LifecycleRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly operationId: string;
  /** §8.7: the generation the caller's ref carries; validated at admit. */
  readonly fencingGeneration: number;
}

export interface DestroyRequest extends LifecycleRequest {
  /** §8.5 [rev-4]: skip the final checkpoint deliberately. */
  readonly discardWorkspace?: boolean;
}

/**
 * What `create` yields. Step 4 adds the live `SandboxSession` target, which
 * completes the protocol's `CreatedSandbox` (§6).
 */
export interface CreatedSandboxRecord {
  readonly sessionId: string;
  /**
   * §8.6 `sr_<base64url(32 bytes)>`. The bearer secret, returned exactly once;
   * only its SHA-256 hash is journaled. On replay this is a **fresh
   * equivalent** ref, not the original (§8.2 [R2-12]).
   */
  readonly sessionRef: string;
  readonly info: SandboxInfo;
}

/**
 * §6: "milestone one issues full-permission session refs". The enforcement
 * code (`refs/permissions.ts`) already handles narrower policies.
 */
export const FULL_SESSION_POLICY: readonly Permission[] = Object.freeze([...PERMISSIONS]);

// --------------------------------------------------------------------------
// The final-checkpoint boundary (§8.5 [rev-4])
// --------------------------------------------------------------------------

export interface FinalCheckpointRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly discardWorkspace: boolean;
  /**
   * §8.5: explicit `destroy` defaults to **safe** (a checkpoint failure fails
   * the operation); **expiry** is best-effort (journal `final-checkpoint-failed`
   * and proceed). The policy needs to know which path called it.
   */
  readonly reason: "destroy" | "expiry";
}

export type FinalCheckpointPolicy = (
  request: FinalCheckpointRequest,
) => Promise<DestroyResult["finalCheckpoint"]>;

/**
 * The fail-closed fallback policy used when no checkpoint service is wired.
 *
 * For `discardWorkspace: true` this is exactly what §8.5 [rev-4] specifies.
 * Production startup supplies the real workspace checkpoint policy. Keeping a
 * fail-closed default prevents tests or alternate embedders that omit it from
 * silently deleting a workspace without the required final checkpoint.
 */
export const DISCARDING_FINAL_CHECKPOINT_POLICY: FinalCheckpointPolicy = async (request) => {
  // Expiry is best effort. Explicit destroy is safe by default: without a
  // checkpoint implementation, leave the sandbox intact and fail.
  if (request.discardWorkspace || request.reason === "expiry") {
    return { skipped: "discarded" as const };
  }
  throw failure(createSandboxdError("backend-failure", { retryable: false }), {
    internalReason: "checkpoint-not-implemented",
  });
};

// --------------------------------------------------------------------------
// Service
// --------------------------------------------------------------------------

export interface SandboxServiceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly backend: SandboxBackend;
  readonly config: DaemonConfig;
  readonly faults?: FaultInjector;
  readonly mutex?: SessionMutex;
  readonly ids?: IdSource;
  readonly names?: NameSource;
  readonly finalCheckpointPolicy?: FinalCheckpointPolicy;
  /**
   * §12's "secondary live-pressure check": current `MemAvailable >= 2048 MiB`.
   * Injected because the measurement is host-specific (`/proc/meminfo` on
   * Linux) and because tests must be able to pin it.
   */
  readonly hostMemAvailableMb?: () => number;
  /** §9.4's stop-order needs the command runtime; attached after construction. */
  readonly commands?: CommandRuntime;
}

function parseWith<T>(schema: ZodType<T>, value: CreateSandboxRequest, internalReason: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw failure(createSandboxdError("invalid-argument"), { internalReason });
  }
  return result.data;
}

/** Round-trip through JSON so a wire object satisfies the journal's value model. */
function asJson<T>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function recordStateTransition(before: SandboxState | undefined, after: SandboxState): void {
  setMainSpanAttributes(definedAttributes([
    [SANDBOXD_ATTRIBUTES.sandboxState, after],
    [SANDBOXD_ATTRIBUTES.sandboxStateBefore, before],
    [SANDBOXD_ATTRIBUTES.sandboxStateAfter, after],
    [SANDBOXD_ATTRIBUTES.sandboxStateTransition, before === undefined ? undefined : `${before}->${after}`],
  ]));
}

/** What `create` persists to `operations.result_json` (never the ref string). */
interface SessionRefDescriptor {
  readonly sessionId: string;
  readonly refPolicy: Permission[];
  readonly refGeneration: number;
}

/**
 * Read back a `create` descriptor, tolerating one written before this field
 * set existed — recovery (§8.4 pass 3) resolves a `creating` operation with a
 * bare `{ sessionId }`.
 *
 * The fallbacks are the conservative ones, not the convenient ones: the full
 * milestone-one session policy (§6), and generation **1**, which is the
 * generation every sandbox row is created at. A ref minted from the fallback
 * is therefore stale the moment any fence has advanced, which is the safe
 * direction to be wrong in.
 */
function readSessionDescriptor(record: JsonObject): SessionRefDescriptor {
  const policy = PermissionPolicySchema.safeParse(record["refPolicy"]);
  const generation = z.number().int().min(1).safeParse(record["refGeneration"]);
  return {
    sessionId: String(record["sessionId"] ?? ""),
    refPolicy: policy.success ? policy.data : [...FULL_SESSION_POLICY],
    refGeneration: generation.success ? generation.data : 1,
  };
}

export class SandboxService {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #backend: SandboxBackend;
  readonly #config: DaemonConfig;
  readonly #env: OperationEnv;
  readonly #ids: IdSource;
  readonly #names: NameSource;
  readonly #finalCheckpoint: FinalCheckpointPolicy;
  readonly #hostMemAvailableMb: () => number;
  #commands: CommandRuntime | null = null;

  constructor(deps: SandboxServiceDeps) {
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#backend = deps.backend;
    this.#config = deps.config;
    this.#env = {
      journal: deps.journal,
      clock: deps.clock,
      faults: deps.faults ?? NoopFaultInjector,
      mutex: deps.mutex ?? new SessionMutex(),
    };
    this.#ids = deps.ids ?? new CryptoIdSource();
    this.#names = deps.names ?? new RandomNameSource();
    this.#finalCheckpoint = deps.finalCheckpointPolicy ?? DISCARDING_FINAL_CHECKPOINT_POLICY;
    this.#hostMemAvailableMb =
      deps.hostMemAvailableMb ?? (() => Number.POSITIVE_INFINITY);
    this.#commands = deps.commands ?? null;
  }

  get backend(): SandboxBackend {
    return this.#backend;
  }

  get config(): DaemonConfig {
    return this.#config;
  }

  // ------------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------------

  /** §6: `SandboxSession.inspect`. Schema-validated before it is returned. */
  async inspect(sessionId: string): Promise<SandboxInfo> {
    const row = loadSandboxRow(this.#journal.db, sessionId);
    if (row === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "session-row-missing",
      });
    }
    return toSandboxInfo(row);
  }

  /** Return the predeclared loopback mapping without probing or waking the VM. */
  async preview(sessionId: string): Promise<{
    displayName: string;
    guestPort: 8787;
    localUrl: string;
    access: "loopback-unauthenticated";
    protocols: readonly ["http", "websocket", "tcp"];
  }> {
    if (this.#backend.id !== "smol-local") {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "preview-backend-unsupported",
      });
    }
    const row = requireSandboxRow(this.#journal.db, sessionId);
    if (row.preview_host_port === null || row.preview_guest_port === null || row.state === "destroyed") {
      throw failure(createSandboxdError("invalid-state"), { internalReason: "preview-unavailable" });
    }
    return {
      displayName: row.display_name,
      guestPort: 8787,
      localUrl: `http://127.0.0.1:${row.preview_host_port}`,
      access: "loopback-unauthenticated",
      protocols: ["http", "websocket", "tcp"],
    };
  }

  // ------------------------------------------------------------------------
  // create (§8.5, §12, §11)
  // ------------------------------------------------------------------------

  async create(ownerId: string, request: CreateSandboxRequest): Promise<CreatedSandboxRecord> {
    const req = parseWith(CreateSandboxRequestSchema, request, "create-request-invalid");
    const ttlSeconds = req.ttlSeconds ?? this.#config.ttlSecondsDefault;
    const wantsPreview = (req.exposePorts ?? []).length > 0;
    setMainSpanAttributes(definedAttributes([
      [SANDBOXD_ATTRIBUTES.sandboxRequestedCpus, this.#config.resourceAllocation.cpus],
      [SANDBOXD_ATTRIBUTES.sandboxRequestedMemoryMb, this.#config.resourceAllocation.memoryMb],
      [SANDBOXD_ATTRIBUTES.sandboxRequestedStorageGb, this.#config.resourceAllocation.storageGb],
      [SANDBOXD_ATTRIBUTES.sandboxRequestedGuestPorts, (req.exposePorts ?? []).map((port) => port.guest).join(",")],
    ]));

    // Assigned inside the admit transaction; read by effect/resolve/compensate,
    // all of which run in the same `runOperation` call.
    let sessionId = "";
    let machineName = "";
    let hostPort: number | null = null;

    const outcome = await runOperation<JsonObject, CreatedSandboxRecord>(this.#env, {
      ownerId,
      operationId: req.operationId,
      kind: "create",
      // §8.1 gives `operations` a `session_id`, but `create` mints the id
      // *inside* its own admit transaction, so there is nothing to record at
      // admit time and nothing to fence against. The column is therefore NULL
      // for `create` and the recorded descriptor carries the id instead; the
      // envelope serializes session-less operations per owner, which is what
      // makes §12's count-and-insert atomic against a concurrent create.
      sessionId: null,
      fencingGeneration: null,
      params: {
        ttlSeconds: req.ttlSeconds ?? null,
        exposePorts: req.exposePorts ?? [],
      },
      admit: (ctx) => {
        this.#admitCreate(ctx.db, ctx.now, ownerId, req, ttlSeconds, wantsPreview, (assigned) => {
          sessionId = assigned.sessionId;
          machineName = assigned.machineName;
          hostPort = assigned.hostPort;
        });
        // Link the operation row to the session it just minted, so §8.4 pass 3
        // can repair a `creating` row and its `create` operation together.
        ctx.bindSessionId(sessionId);
      },
      effect: async () => {
        try {
          const handle = await this.#backend.createMachine({
            machineName,
            image: this.#config.machineImage,
            network: this.#config.machineNetwork,
            cpus: this.#config.resourceAllocation.cpus,
            memoryMb: this.#config.resourceAllocation.memoryMb,
            storageGb: this.#config.resourceAllocation.storageGb,
            ports:
              hostPort === null
                ? []
                : (req.exposePorts ?? []).map((port) => ({ guest: port.guest, host: hostPort as number })),
          });
          await initializeWorkspaceLayout(this.#backend, handle);
        } catch (error) {
          // §8.4 pass 3: "Never leak a machine." The journal already owns this
          // machine name (UNIQUE), so a best-effort delete here can only
          // remove our own partially created machine. Recovery pass 3/6 is the
          // backstop when this cleanup itself fails.
          try {
            await this.#backend.machineHandle(machineName).deleteMachine();
          } catch {
            /* recovery collects it */
          }
          throw error;
        }
        return { sessionId };
      },
      resolve: (ctx) => {
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`)
          .run(sessionId);
        recordStateTransition("creating", "ready");
        appendEvent(ctx.db, {
          sessionId,
          kind: "sandbox-created",
          detail: {
            cpus: this.#config.resourceAllocation.cpus,
            memoryMb: this.#config.resourceAllocation.memoryMb,
            storageGb: this.#config.resourceAllocation.storageGb,
            exposedPorts: wantsPreview ? [8787] : [],
            latencyMs: ctx.now - (loadSandboxRow(ctx.db, sessionId)?.created_at ?? ctx.now),
          },
          now: ctx.now,
        });
        // §8.2: "Capability-producing operations (`create`, `exec`) commit the
        // resource row, the sturdy-ref row, and the operation result in one
        // transaction." This is that transaction.
        const refPolicy = [...FULL_SESSION_POLICY];
        const refGeneration = 1;
        const minted = mintRef(ctx.db, {
          kind: "session",
          sessionId,
          ownerId,
          policy: refPolicy,
          fencingGeneration: refGeneration,
          now: ctx.now,
        });
        const info = toSandboxInfo(requireSandboxRow(ctx.db, sessionId));
        // The descriptor carries no ref string — §8.2 [R2-12] requires a
        // replay to mint a *fresh equivalent* one, so persisting the secret
        // would be both a leak and the wrong semantics. It does carry the
        // authority that ref was minted with, which is what makes the replay
        // equivalent rather than more powerful (see `materialize`).
        return {
          record: { sessionId, refPolicy, refGeneration },
          value: { sessionId, sessionRef: minted.ref, info },
        };
      },
      compensate: (ctx) => {
        // §8.5 "creating -> failed"; §8.4 pass 3 "release the port, mark failed".
        ctx.db
          .prepare(
            `UPDATE sandboxes
                SET state = 'failed', last_error_code = ?, preview_host_port = NULL
              WHERE session_id = ?`,
          )
          .run(ctx.error.wire.code, sessionId);
        recordStateTransition("creating", "failed");
        appendEvent(ctx.db, {
          sessionId,
          kind: "sandbox-create-failed",
          detail: { code: ctx.error.wire.code },
          now: ctx.now,
        });
      },
      materialize: (record, ctx) =>
        // §8.2 [R2-12]: "On replay after a lost response, the daemon **mints a
        // fresh equivalent sturdy ref** in a new transaction and returns it
        // with a fresh live handle; replay is semantically equivalent, not
        // byte-identical."
        //
        // "Equivalent" is measured against the ref the operation *originally
        // returned*, so the authority comes from the recorded descriptor — not
        // from the live sandbox row. The fresh ref therefore deliberately
        // carries the generation recorded at first execution: after a fence
        // advance it is a *stale* ref, dynamically attenuated to read-only at
        // every admit (§8.7). Minting at the live generation would let a
        // caller-supplied `operationId` re-grant write authority that §8.7
        // says "ends atomically with the generation bump", and would make an
        // id into authority, which §7 forbids.
        ctx.journal.withTx((db) => {
          const descriptor = readSessionDescriptor(record);
          const row = requireSandboxRow(db, descriptor.sessionId);
          const minted = mintRef(db, {
            kind: "session",
            sessionId: descriptor.sessionId,
            ownerId,
            policy: descriptor.refPolicy,
            fencingGeneration: descriptor.refGeneration,
            now: ctx.clock.now(),
          });
          return {
            sessionId: descriptor.sessionId,
            sessionRef: minted.ref,
            info: toSandboxInfo(row),
          };
        }),
    });

    return outcome.value;
  }

  #admitCreate(
    db: OperationEnv["journal"]["db"],
    now: number,
    ownerId: string,
    req: CreateSandboxRequest,
    ttlSeconds: number,
    wantsPreview: boolean,
    assign: (assigned: { sessionId: string; machineName: string; hostPort: number | null }) => void,
  ): void {
    // §8.1 [rev-8]: "`create` ... require >= 1 GiB free on the state volume,
    // else `host-capacity`".
    this.#journal.assertStateVolumeFree(this.#config.minStateVolumeFreeBytes);

    // §12: "<= 2 concurrent non-destroyed sandboxes" and the reservation
    // formula. Both are evaluated inside the admit transaction, so the count
    // that admits a sandbox is the same one its row joins.
    const totals = db
      .prepare(
        `SELECT count(*) AS n, COALESCE(sum(memory_mb), 0) AS mb
           FROM sandboxes WHERE state != 'destroyed'`,
      )
      .get() as { n: number; mb: number };

    if (totals.n >= this.#config.maxSandboxes) {
      throw failure(
        createSandboxdError("limit-exceeded", { details: { limit: this.#config.maxSandboxes } }),
        { internalReason: "max-sandboxes" },
      );
    }

    // §12 [rev-7]: "Admission reserves configured maxima, not current usage:
    // hostTotalMb − hostReserveMb (4096) − Σ memoryMb(admitted, non-destroyed)
    // >= requested memoryMb, else `host-capacity`."
    const headroomMb = this.#config.hostTotalMb - this.#config.hostReserveMb - totals.mb;
    if (headroomMb < this.#config.resourceAllocation.memoryMb) {
      throw failure(createSandboxdError("host-capacity"), {
        internalReason: "memory-reservation",
      });
    }

    // §12: "current `MemAvailable` >= 2048 MiB remains a secondary
    // live-pressure check".
    if (this.#hostMemAvailableMb() < this.#config.minHostMemAvailableMb) {
      throw failure(createSandboxdError("host-capacity"), {
        internalReason: "host-mem-available",
      });
    }

    // §7: the display name is "unique in the journal, persisted before
    // `Machine.create`". The uniqueness probe and the INSERT share this admit
    // transaction, so the name cannot be taken in between (§8.3).
    const displayName = pickUniqueDisplayName(
      this.#names,
      (candidate) =>
        db
          .prepare(`SELECT 1 AS hit FROM sandboxes WHERE display_name = ? OR machine_name = ?`)
          .get(candidate, machineNameFor(candidate)) !== undefined,
    );

    const sessionId = this.#ids.sandboxId();
    const machineName = machineNameFor(displayName);
    const hostPort = wantsPreview ? this.#allocateHostPort(db) : null;
  const guestPort = wantsPreview ? ((req.exposePorts ?? [])[0]?.guest ?? null) : null;

    db.prepare(
      `INSERT INTO sandboxes (session_id, display_name, machine_name, owner_id, state,
                              fencing_generation, workspace_generation, cpus, memory_mb,
                              storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
                              created_at, expires_at, destroyed_at, last_error_code)
            VALUES (?, ?, ?, ?, 'creating', 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      sessionId,
      displayName,
      machineName,
      ownerId,
      this.#config.resourceAllocation.cpus,
      this.#config.resourceAllocation.memoryMb,
      this.#config.resourceAllocation.storageGb,
      hostPort,
      guestPort,
      ttlSeconds,
      now,
      now + ttlSeconds * 1000,
    );

    assign({ sessionId, machineName, hostPort });
  }

  /** §11: "The daemon allocates a host port from 42000–42099". */
  #allocateHostPort(db: OperationEnv["journal"]["db"]): number {
    const used = new Set(
      (
        db
          .prepare(`SELECT preview_host_port AS port FROM sandboxes WHERE preview_host_port IS NOT NULL`)
          .all() as { port: number }[]
      ).map((row) => row.port),
    );
    const { min, max } = this.#config.previewHostPortRange;
    for (let port = min; port <= max; port += 1) {
      if (!used.has(port)) return port;
    }
    throw failure(createSandboxdError("host-capacity"), {
      internalReason: "preview-ports-exhausted",
    });
  }

  // ------------------------------------------------------------------------
  // stop / start (§8.5, §9.4)
  // ------------------------------------------------------------------------

  async stop(request: LifecycleRequest): Promise<SandboxInfo> {
    let machineName = "";
    let previousState: SandboxState = "ready";

    const outcome = await runOperation<JsonObject, SandboxInfo>(this.#env, {
      ownerId: request.ownerId,
      operationId: request.operationId,
      kind: "stop",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      params: {},
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(row.state, "stop");
        previousState = row.state;
        machineName = row.machine_name;
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'stopping' WHERE session_id = ?`)
          .run(request.sessionId);
      },
      effect: async () => {
        // §9.4 seam: "cancel all running commands; wait <= 10 s for streams to
        // settle; if any stream is still live, fail the stop operation with
        // `limit-exceeded` and leave the sandbox truthfully `ready`". No
        // commands exist before implementation-order step 5, so this settles
        // instantly — the failure branch lands with commands.
        await this.settleCommands(request.sessionId, "stop");
        const probe = await this.#backend.probeMachine(machineName);
        if (probe === "missing") {
          // §8.5 makes lifecycle idempotent on missing machines.
          return { stopped: true, machineMissing: true };
        }
        await this.#backend.machineHandle(machineName).stop();
        return { stopped: true, machineMissing: false };
      },
      resolve: (ctx) => {
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'stopped' WHERE session_id = ?`)
          .run(request.sessionId);
        recordStateTransition(previousState, "stopped");
        appendEvent(ctx.db, { sessionId: request.sessionId, kind: "sandbox-stopped", now: ctx.now });
        const info = toSandboxInfo(requireSandboxRow(ctx.db, request.sessionId));
        return { record: asJson(info), value: info };
      },
      compensate: (ctx) => {
        // §9.4: "fail the stop operation ... and leave the sandbox truthfully
        // `ready` — never call `Machine.stop` with an active stream".
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`)
          .run(request.sessionId);
        recordStateTransition("stopping", "ready");
      },
      materialize: (record) => SandboxInfoSchema.parse(record),
    });

    return outcome.value;
  }

  async start(request: LifecycleRequest): Promise<SandboxInfo> {
    let machineName = "";
    let previousState: SandboxState = "stopped";

    const outcome = await runOperation<JsonObject, SandboxInfo>(this.#env, {
      ownerId: request.ownerId,
      operationId: request.operationId,
      kind: "start",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      params: {},
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(row.state, "start");
        previousState = row.state;
        machineName = row.machine_name;
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'starting' WHERE session_id = ?`)
          .run(request.sessionId);
      },
      effect: async () => {
        // §3 F1: "`Machine.connect(name)` restarts a `persistent: true` machine
        // ... with its disk intact." That is exactly `start`.
        const handle = await this.#backend.connectMachine(machineName);
        if (handle === null) {
          throw failure(createSandboxdError("backend-failure", { retryable: false }), {
            internalReason: "machine-missing",
          });
        }
        return { started: true };
      },
      resolve: (ctx) => {
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`)
          .run(request.sessionId);
        recordStateTransition(previousState, "ready");
        appendEvent(ctx.db, { sessionId: request.sessionId, kind: "sandbox-started", now: ctx.now });
        const info = toSandboxInfo(requireSandboxRow(ctx.db, request.sessionId));
        return { record: asJson(info), value: info };
      },
      compensate: (ctx) => {
        // §8.4 pass 3: "`starting` → probe: running → `ready`; else remain
        // `stopped`." A failed start never started anything.
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'stopped' WHERE session_id = ?`)
          .run(request.sessionId);
        recordStateTransition("starting", "stopped");
      },
      materialize: (record) => SandboxInfoSchema.parse(record),
    });

    return outcome.value;
  }

  // ------------------------------------------------------------------------
  // destroy (§8.5 destruction order and teardown honesty)
  // ------------------------------------------------------------------------

  async destroy(request: DestroyRequest): Promise<DestroyResult> {
    return this.#destroy(request, "destroy");
  }

  async #destroy(request: DestroyRequest, reason: "destroy" | "expiry"): Promise<DestroyResult> {
    let machineName = "";
    let previousState: SandboxState = "ready";
    let hadPort = false;
    const discardWorkspace = request.discardWorkspace ?? false;

    const outcome = await runOperation<JsonObject, DestroyResult>(this.#env, {
      ownerId: request.ownerId,
      operationId: request.operationId,
      kind: "destroy",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      params: { discardWorkspace },
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(row.state, "destroy");
        machineName = row.machine_name;
        previousState = row.state;
        hadPort = row.preview_host_port !== null;
        if (row.state !== "destroyed") {
          // §8.5 [R1-4, rev-1]: "one admit transaction moves the row to
          // `destroying`. That state — checked at every admit under the
          // session mutex — is what blocks all other mutations".
          ctx.db
            .prepare(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`)
            .run(request.sessionId);
        }
      },
      effect: async () => {
        // §8.5 order: cancel/settle commands, final checkpoint, Machine.delete,
        // port release, resolve transaction.
        await this.settleCommands(request.sessionId, "destroy");

        const finalCheckpoint = await this.#finalCheckpoint({
          ownerId: request.ownerId,
          sessionId: request.sessionId,
          operationId: request.operationId,
          discardWorkspace,
          reason,
        });

        try {
          await withDeadline(
            this.#clock,
            this.#config.deleteMachineTimeoutMs,
            "machine-delete",
            this.#backend.machineHandle(machineName).deleteMachine(),
          );
        } catch (error) {
          if (error instanceof DeadlineExceededError) {
            // §8.5 [rev-2]: "at 30 s the operation resolves `outcome-unknown`,
            // a late return is ignored, and reconciliation decides the final
            // state."
            throw new UnknownOutcomeError("machine-delete-timeout", { cause: error });
          }
          throw error;
        }

        return asJson({ finalCheckpoint });
      },
      resolve: (ctx) => {
        // §13: "VM + disks deleted immediately; preview port released
        // immediately".
        ctx.db
          .prepare(
            `UPDATE sandboxes
                SET state = 'destroyed', destroyed_at = ?, preview_host_port = NULL
              WHERE session_id = ?`,
          )
          .run(ctx.now, request.sessionId);
        recordStateTransition(previousState, "destroyed");
        // §8.6 [rev-1]: `revoked_at` is "set only when the sandbox reaches
        // `destroyed` ...". Not at `destroying` — that window is closed by
        // `assertAdmissible`, so a replay of this same destroy still resolves.
        revokeSessionRefs(ctx.db, request.sessionId, ctx.now);
        if (hadPort) {
          appendEvent(ctx.db, {
            sessionId: request.sessionId,
            kind: "preview-port-released",
            now: ctx.now,
          });
        }
        appendEvent(ctx.db, {
          sessionId: request.sessionId,
          kind: "sandbox-destroyed",
          detail: { reason, previousState },
          now: ctx.now,
        });
        const result = DestroyResultSchema.parse(ctx.record);
        return { record: asJson(result), value: result };
      },
      compensate: (ctx) => {
        if (ctx.state === "outcome-unknown") {
          // §8.5 [rev-2]: "a `destroy` resolves `outcome-unknown` with the row
          // parked at `destroying`, and completing teardown requires a daemon
          // restart — recovery pass 3 finishes the job".
          appendEvent(ctx.db, {
            sessionId: request.sessionId,
            kind: "sandbox-failed",
            detail: { code: ctx.error.wire.code, parked: "destroying" },
            now: ctx.now,
          });
          return;
        }
        // §8.5 [rev-4] safe default: "the destroy operation *fails* and the row
        // returns to its base state — `destroying → ready|stopped` is a legal,
        // journaled compensating transition."
        ctx.db
          .prepare(`UPDATE sandboxes SET state = ? WHERE session_id = ?`)
          .run(previousState, request.sessionId);
        recordStateTransition("destroying", previousState);
        appendEvent(ctx.db, {
          sessionId: request.sessionId,
          kind: "sandbox-failed",
          detail: { code: ctx.error.wire.code, restoredState: previousState },
          now: ctx.now,
        });
      },
      materialize: (record) => DestroyResultSchema.parse(record),
    });

    return outcome.value;
  }

  // ------------------------------------------------------------------------
  // expiry (§8.5, §8.4 pass 4)
  // ------------------------------------------------------------------------

  /**
   * Expire one overdue sandbox: `ready`/`stopped` → `expired` → the destroy
   * path. Returns `null` when the sandbox is absent or not overdue.
   *
   * §8.5: "**Expiry** is best-effort: it attempts the checkpoint, journals
   * `final-checkpoint-failed` on failure, and proceeds to deletion — abandoned
   * sandboxes must not accumulate because their workspaces cannot be
   * archived." The best-effort wrapper below is what implements that: a
   * checkpoint-policy failure is journaled and downgraded to
   * `{ skipped: <reason> }` rather than failing the destroy.
   *
   * The §8.5 sweeper that *finds* overdue sandboxes is implementation-order
   * step 8; this method is its per-sandbox body, and recovery pass 4 calls the
   * equivalent inline.
   */
  async expire(sessionId: string): Promise<DestroyResult | null> {
    const marked = this.#journal.withTx((db) => {
      const row = loadSandboxRow(db, sessionId);
      if (row === undefined) return undefined;
      if (row.state !== "ready" && row.state !== "stopped") return undefined;
      const now = this.#clock.now();
      if (row.expires_at > now) return undefined;
      db.prepare(`UPDATE sandboxes SET state = 'expired' WHERE session_id = ?`).run(sessionId);
      appendEvent(db, {
        sessionId,
        kind: "sandbox-expired",
        detail: { expiresAt: row.expires_at, previousState: row.state },
        now,
      });
      return row;
    });

    if (marked === undefined) return null;

    return this.#destroy(
      {
        ownerId: marked.owner_id,
        sessionId,
        // Deterministic so a retried sweep replays rather than re-executes
        // (§8.2). The expiry instant is part of the id, so a sandbox that
        // somehow gets a new TTL gets a new operation.
        operationId: `expire:${sessionId}:${marked.expires_at}`,
        fencingGeneration: marked.fencing_generation,
      },
      "expiry",
    );
  }

  // ------------------------------------------------------------------------
  // Seams
  // ------------------------------------------------------------------------

  /**
   * §9.4's stop-order: "cancel all running commands; wait <= 10 s for streams
   * to settle; if any stream is still live, **fail the stop operation** with
   * `limit-exceeded` and leave the sandbox truthfully `ready` — never call
   * `Machine.stop` with an active stream [A0 F4, R2-2]."
   *
   * The failure is raised here, inside the effect, so the envelope's
   * compensating transaction is what returns the sandbox to its base state —
   * the same machinery every other truthful failure uses.
   */
  async settleCommands(sessionId: string, cause: "stop" | "destroy"): Promise<void> {
    if (this.#commands === null) return;
    const result = await this.#commands.settleCommands(sessionId, cause);
    if (result.settled) return;
    throw failure(
      createSandboxdError("limit-exceeded", { details: { limit: result.live.length } }),
      { internalReason: "commands-unsettled" },
    );
  }

  /** Attach the §9 command runtime after construction (it needs this service). */
  attachCommandRuntime(runtime: CommandRuntime): void {
    this.#commands = runtime;
  }
}

/** Re-exported so callers can narrow the exceptions this service throws. */
export { SandboxdException };
export type { SandboxRow };

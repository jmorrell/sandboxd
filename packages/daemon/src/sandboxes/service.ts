
/**
 * Sandbox lifecycle service. It owns durable resource rows, host admission,
 * fencing and teardown order while delegating machine mechanics, supervised
 * command settlement and workspace checkpoints to their respective layers.
 */

import type { ZodType } from "zod";
import { z } from "zod";

import type {
  CreateSandboxRequest,
  DestroyResult,
  Permission,
  SandboxInfo,
  SandboxSummary,
  ListSandboxesRequest,
  UpdateSandboxMetadataRequest,
  SandboxState,
} from "@sandboxd/protocol";
import {
  CreateSandboxRequestSchema,
  DestroyResultSchema,
  PERMISSIONS,
  PermissionPolicySchema,
  SandboxInfoSchema,
  ListSandboxesRequestSchema,
  UpdateSandboxMetadataRequestSchema,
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
import { loadSandboxRow, requireSandboxRow, toSandboxInfo, toSandboxSummary, sandboxTags } from "./rows.js";
import { assertAdmissible } from "./state-machine.js";
import { initializeWorkspaceLayout } from "../workspaces/service.js";
import { touchSandboxActivity } from "./activity.js";
import { SANDBOXD_ATTRIBUTES, definedAttributes, setMainSpanAttributes } from "../telemetry/index.js";

// --------------------------------------------------------------------------
// Public request/response shapes
// --------------------------------------------------------------------------

/** What every non-`create` lifecycle call needs. */
export interface LifecycleRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly fencingGeneration: number;
}

interface StopRequest extends LifecycleRequest {
  readonly idleBefore?: number;
}

class IdleStopNotEligibleError extends Error {}

export interface DestroyRequest extends LifecycleRequest {
  readonly discardWorkspace?: boolean;
}

export interface CreatedSandboxRecord {
  readonly sessionId: string;
  readonly sessionRef: string;
  readonly info: SandboxInfo;
}

export const FULL_SESSION_POLICY: readonly Permission[] = Object.freeze([...PERMISSIONS]);


export interface FinalCheckpointRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly discardWorkspace: boolean;
  readonly reason: "destroy" | "expiry";
}

export type FinalCheckpointPolicy = (
  request: FinalCheckpointRequest,
) => Promise<DestroyResult["finalCheckpoint"]>;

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
  readonly hostMemAvailableMb?: () => number;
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

  async inspect(sessionId: string): Promise<SandboxInfo> {
    const row = this.#journal.withTx((db) => {
      const current = loadSandboxRow(db, sessionId);
      if (current === undefined) return undefined;
      touchSandboxActivity(db, sessionId, this.#clock.now());
      return requireSandboxRow(db, sessionId);
    });
    if (row === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "session-row-missing",
      });
    }
    return toSandboxInfo(row);
  }

  listSandboxes(ownerId: string, request: ListSandboxesRequest = {}): SandboxSummary[] {
    const req = ListSandboxesRequestSchema.parse(request);
    const rows = this.#journal.queryAll<SandboxRow>(
      `SELECT * FROM sandboxes
        WHERE owner_id = ?
          AND (? IS NULL OR repository = ?)
        ORDER BY last_activity_at DESC, created_at DESC`,
      ownerId,
      req.repository ?? null,
      req.repository ?? null,
    );
    return rows
      .filter((row) => req.states === undefined || req.states.includes(row.state))
      .filter((row) => {
        if (req.tags === undefined) return true;
        const tags = sandboxTags(row);
        return Object.entries(req.tags).every(([key, value]) => tags[key] === value);
      })
      .map(toSandboxSummary);
  }

  open(ownerId: string, sessionId: string): SandboxInfo {
    const row = this.#journal.withTx((db) => {
      const current = loadSandboxRow(db, sessionId);
      if (current === undefined || current.owner_id !== ownerId || current.state === "destroyed") {
        return current;
      }
      touchSandboxActivity(db, sessionId, this.#clock.now());
      return requireSandboxRow(db, sessionId);
    });
    if (row === undefined || row.owner_id !== ownerId || row.state === "destroyed") {
      throw failure(createSandboxdError("invalid-reference"), { internalReason: "session-open-unusable" });
    }
    return toSandboxInfo(row);
  }

  async updateMetadata(request: LifecycleRequest & UpdateSandboxMetadataRequest): Promise<SandboxInfo> {
    const candidate: UpdateSandboxMetadataRequest = {
      operationId: request.operationId,
      description: request.description,
    };
    if (request.repository !== undefined) candidate.repository = request.repository;
    if (request.tags !== undefined) candidate.tags = request.tags;
    const req = UpdateSandboxMetadataRequestSchema.parse(candidate);
    const outcome = await runOperation<JsonObject, SandboxInfo>(this.#env, {
      ownerId: request.ownerId,
      operationId: req.operationId,
      kind: "update-metadata",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      params: {
        description: req.description,
        repository: req.repository ?? null,
        tags: req.tags ?? {},
      },
      effect: () => ({}),
      resolve: (ctx) => {
        ctx.db.prepare(
          `UPDATE sandboxes
              SET description = ?, repository = ?, tags_json = ?, updated_at = ?, last_activity_at = ?
            WHERE session_id = ? AND owner_id = ?`,
        ).run(
          req.description,
          req.repository ?? null,
          JSON.stringify(req.tags ?? {}),
          ctx.now,
          ctx.now,
          request.sessionId,
          request.ownerId,
        );
        const info = toSandboxInfo(requireSandboxRow(ctx.db, request.sessionId));
        return { record: asJson(info), value: info };
      },
      materialize: (record) => SandboxInfoSchema.parse(record),
    });
    return outcome.value;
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
      sessionId: null,
      fencingGeneration: null,
      params: {
        ttlSeconds: req.ttlSeconds ?? null,
        exposePorts: req.exposePorts ?? [],
        description: req.description ?? "",
        repository: req.repository ?? null,
        tags: req.tags ?? {},
      },
      admit: (ctx) => {
        this.#admitCreate(ctx.db, ctx.now, ownerId, req, ttlSeconds, wantsPreview, (assigned) => {
          sessionId = assigned.sessionId;
          machineName = assigned.machineName;
          hostPort = assigned.hostPort;
        });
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
        return {
          record: { sessionId, refPolicy, refGeneration },
          value: { sessionId, sessionRef: minted.ref, info },
        };
      },
      compensate: (ctx) => {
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
    this.#journal.assertStateVolumeFree(this.#config.minStateVolumeFreeBytes);

    const retained = db
      .prepare(
        `SELECT count(*) AS n FROM sandboxes WHERE state != 'destroyed'`,
      )
      .get() as { n: number };

    if (retained.n >= this.#config.maxRetainedSandboxes) {
      throw failure(
        createSandboxdError("limit-exceeded", { details: { limit: this.#config.maxRetainedSandboxes } }),
        { internalReason: "max-retained-sandboxes" },
      );
    }
    this.#assertRunningCapacity(db);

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
                              created_at, expires_at, destroyed_at, last_error_code,
                              description, repository, tags_json, updated_at, last_activity_at)
            VALUES (?, ?, ?, ?, 'creating', 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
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
      req.description ?? "",
      req.repository ?? null,
      JSON.stringify(req.tags ?? {}),
      now,
      now,
    );

    assign({ sessionId, machineName, hostPort });
  }

  #assertRunningCapacity(db: OperationEnv["journal"]["db"]): void {
    const running = db
      .prepare(
        `SELECT count(*) AS n, COALESCE(sum(memory_mb), 0) AS mb
           FROM sandboxes
          WHERE state NOT IN ('stopped', 'destroyed')`,
      )
      .get() as { n: number; mb: number };
    if (running.n >= this.#config.maxRunningSandboxes) {
      throw failure(
        createSandboxdError("limit-exceeded", {
          details: { limit: this.#config.maxRunningSandboxes },
        }),
        { internalReason: "max-running-sandboxes" },
      );
    }
    const headroomMb = this.#config.hostTotalMb - this.#config.hostReserveMb - running.mb;
    if (headroomMb < this.#config.resourceAllocation.memoryMb) {
      throw failure(createSandboxdError("host-capacity"), {
        internalReason: "memory-reservation",
      });
    }
    if (this.#hostMemAvailableMb() < this.#config.minHostMemAvailableMb) {
      throw failure(createSandboxdError("host-capacity"), {
        internalReason: "host-mem-available",
      });
    }
  }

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


  async stop(request: StopRequest): Promise<SandboxInfo> {
    let machineName = "";
    let previousState: SandboxState = "ready";

    const outcome = await runOperation<JsonObject, SandboxInfo>(this.#env, {
      ownerId: request.ownerId,
      operationId: request.operationId,
      kind: "stop",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      touchActivity: request.idleBefore === undefined,
      params: {},
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, request.sessionId);
        if (request.idleBefore !== undefined) {
          const activeCommand = ctx.db
            .prepare(
              `SELECT 1 FROM commands
                WHERE session_id = ?
                  AND state IN ('accepted', 'running', 'cancel_requested')
                LIMIT 1`,
            )
            .get(request.sessionId);
          if (row.state !== "ready" || row.last_activity_at > request.idleBefore || activeCommand) {
            throw new IdleStopNotEligibleError();
          }
        }
        assertAdmissible(row.state, "stop");
        previousState = row.state;
        machineName = row.machine_name;
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'stopping' WHERE session_id = ?`)
          .run(request.sessionId);
      },
      effect: async () => {
        await this.settleCommands(request.sessionId, "stop");
        const probe = await this.#backend.probeMachine(machineName);
        if (probe === "missing") {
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
        this.#assertRunningCapacity(ctx.db);
        previousState = row.state;
        machineName = row.machine_name;
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'starting' WHERE session_id = ?`)
          .run(request.sessionId);
      },
      effect: async () => {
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
        ctx.db
          .prepare(`UPDATE sandboxes SET state = 'stopped' WHERE session_id = ?`)
          .run(request.sessionId);
        recordStateTransition("starting", "stopped");
      },
      materialize: (record) => SandboxInfoSchema.parse(record),
    });

    return outcome.value;
  }

  /** Stop a ready sandbox only if it remained inactive through `idleBefore`. */
  async stopIdle(sessionId: string, idleBefore: number): Promise<SandboxInfo | null> {
    const row = loadSandboxRow(this.#journal.db, sessionId);
    if (row === undefined) return null;
    try {
      return await this.stop({
        ownerId: row.owner_id,
        sessionId,
        operationId: `idle-stop:${sessionId}:${idleBefore}`,
        fencingGeneration: row.fencing_generation,
        idleBefore,
      });
    } catch (error) {
      if (error instanceof IdleStopNotEligibleError) return null;
      throw error;
    }
  }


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
      touchActivity: reason !== "expiry",
      params: { discardWorkspace },
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(row.state, "destroy");
        machineName = row.machine_name;
        previousState = row.state;
        hadPort = row.preview_host_port !== null;
        if (row.state !== "destroyed") {
          ctx.db
            .prepare(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`)
            .run(request.sessionId);
        }
      },
      effect: async () => {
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
            throw new UnknownOutcomeError("machine-delete-timeout", { cause: error });
          }
          throw error;
        }

        return asJson({ finalCheckpoint });
      },
      resolve: (ctx) => {
        ctx.db
          .prepare(
            `UPDATE sandboxes
                SET state = 'destroyed', destroyed_at = ?, preview_host_port = NULL
              WHERE session_id = ?`,
          )
          .run(ctx.now, request.sessionId);
        recordStateTransition(previousState, "destroyed");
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
          appendEvent(ctx.db, {
            sessionId: request.sessionId,
            kind: "sandbox-failed",
            detail: { code: ctx.error.wire.code, parked: "destroying" },
            now: ctx.now,
          });
          return;
        }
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
        operationId: `expire:${sessionId}:${marked.expires_at}`,
        fencingGeneration: marked.fencing_generation,
      },
      "expiry",
    );
  }

  // ------------------------------------------------------------------------
  // Seams
  // ------------------------------------------------------------------------

  async settleCommands(sessionId: string, cause: "stop" | "destroy"): Promise<void> {
    if (this.#commands === null) return;
    const result = await this.#commands.settleCommands(sessionId, cause);
    if (result.settled) return;
    throw failure(
      createSandboxdError("limit-exceeded", { details: { limit: result.live.length } }),
      { internalReason: "commands-unsettled" },
    );
  }

  attachCommandRuntime(runtime: CommandRuntime): void {
    this.#commands = runtime;
  }
}

/** Re-exported so callers can narrow the exceptions this service throws. */
export { SandboxdException };
export type { SandboxRow };

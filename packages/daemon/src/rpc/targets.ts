import { RpcTarget } from "capnweb";

import type {
  BackendCapabilities,
  ArchiveStream,
  CommandOutput,
  CommandOutputEvent,
  CommandInfo,
  DestroyResult,
  ExecRequest,
  PutWorkspaceRequest,
  ExposedPort,
  SandboxInfo,
  SandboxSummary,
  ListSandboxesRequest,
  UpdateSandboxMetadataRequest,
  WorkspaceRevision,
  WorkspaceCheckpoint,
  FileReadRequest,
  FileWriteRequest,
} from "@sandboxd/protocol";
import {
  CommandIdSchema,
  CreateSandboxRequestSchema,
  DestroySandboxRequestSchema,
  ExecRequestSchema,
  ReadOutputRequestSchema,
  PutWorkspaceRequestSchema,
  CheckpointIdSchema,
  OperationIdSchema,
  SturdyRefSchema,
  SandboxIdSchema,
  ListSandboxesRequestSchema,
  UpdateSandboxMetadataRequestSchema,
  FileReadRequestSchema,
  FileWriteRequestSchema,
  createSandboxdError,
} from "@sandboxd/protocol";

import { authenticateGrant } from "../auth/grant.js";
import type { Clock } from "../clock.js";
import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import type { CommandService } from "../commands/service.js";
import { FULL_SESSION_POLICY, type SandboxService } from "../sandboxes/service.js";
import type { WorkspaceService } from "../workspaces/service.js";
import type { JsonValue } from "../json.js";
import { SANDBOXD_ATTRIBUTES, definedAttributes } from "../telemetry/index.js";
import type { RpcSessionTelemetry } from "../telemetry/index.js";
import type { CommandTarget } from "../targets/command-target.js";
import type { RestoreDeps } from "../targets/restore.js";
import { restoreTarget } from "../targets/restore.js";
import { SessionTarget } from "../targets/session-target.js";
import type { CallLimiter } from "./call-limiter.js";
import { SandboxdRpcError, guard, toRpcError } from "./wire-errors.js";

// --------------------------------------------------------------------------
// Shared context
// --------------------------------------------------------------------------

/**
 * The state one connection owns. Both limits are per-connection:
 * "per-connection `authenticate` failures rate-limited (5, then 30 s
 * lockout)" and "<= 32 in-flight calls per connection". Every target a
 * connection hands out carries the same instance, so authority derived from a
 * connection stays accounted to it.
 */
export interface RpcConnectionState {
  readonly auth: AuthRateLimiter;
  readonly calls: CallLimiter;
  readonly telemetry: RpcSessionTelemetry;
}

export interface RpcContext {
  readonly journal: Journal;
  readonly service: SandboxService;
  readonly commands: CommandService;
  readonly workspaces: WorkspaceService;
  readonly clock: Clock;
  readonly capabilities: BackendCapabilities;
  /** The expected dev grant. Never logged, never returned. */
  readonly grant: string;
}

/** Validate a pass-by-value input, mapping any rejection to `invalid-argument`. */
function validate<T>(
  schema: import("zod").ZodType<T>,
  value: JsonValue,
  internalReason: string,
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw failure(createSandboxdError("invalid-argument"), { internalReason });
  }
  return result.data;
}

// --------------------------------------------------------------------------
// authentication rate limiting
// --------------------------------------------------------------------------

/**
 * Five authentication failures cause a 30-second lockout.
 *
 * Per *connection*, so one instance is created per session and handed to that
 * connection's {@link BootstrapTarget}. Driven by the injected `Clock` so
 * the acceptance suite can test the lockout without sleeping.
 */
export const AUTH_FAILURE_LIMIT = 5;
export const AUTH_LOCKOUT_MS = 30_000;

export class AuthRateLimiter {
  readonly #clock: Clock;
  readonly #limit: number;
  readonly #lockoutMs: number;
  #failures = 0;
  #lockedUntil = 0;

  constructor(clock: Clock, limit = AUTH_FAILURE_LIMIT, lockoutMs = AUTH_LOCKOUT_MS) {
    this.#clock = clock;
    this.#limit = limit;
    this.#lockoutMs = lockoutMs;
  }

  get lockedUntil(): number {
    return this.#lockedUntil;
  }

  get failures(): number {
    return this.#failures;
  }

  isLocked(): boolean {
    return this.#clock.now() < this.#lockedUntil;
  }

  /** Throw when the connection is in lockout. */
  assertNotLocked(): void {
    if (!this.isLocked()) return;
    // The same code every other credential failure produces:
    // a locked-out caller learns nothing a wrong grant would not already tell
    // them, and certainly not that its *previous* guesses were the reason.
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "auth-rate-limited",
    });
  }

  recordFailure(): void {
    this.#failures += 1;
    if (this.#failures >= this.#limit) {
      this.#lockedUntil = this.#clock.now() + this.#lockoutMs;
      this.#failures = 0;
    }
  }

  recordSuccess(): void {
    this.#failures = 0;
  }
}

// --------------------------------------------------------------------------
// Bootstrap
// --------------------------------------------------------------------------

/**
 * Bootstrap is the only ambient target. Everything else requires a live
 * capability returned after authentication.
 *
 * One instance per connection, because the rate limiter it holds is
 * per-connection state.
 */
export class BootstrapTarget extends RpcTarget {
  readonly #ctx: RpcContext;
  readonly #connection: RpcConnectionState;

  constructor(ctx: RpcContext, connection: RpcConnectionState) {
    super();
    this.#ctx = ctx;
    this.#connection = connection;
  }

  authenticate(grant: string): Promise<SandboxControlTarget> {
    return guard(this.#connection.calls, {
      capability: "Bootstrap",
      method: "authenticate",
      session: this.#connection.telemetry,
    }, () => {
      this.#connection.auth.assertNotLocked();
      let ownerId: string;
      try {
        ownerId = authenticateGrant(this.#ctx.grant, grant);
      } catch (error) {
        this.#connection.auth.recordFailure();
        throw error;
      }
      this.#connection.auth.recordSuccess();
      return new SandboxControlTarget(this.#ctx, this.#connection, ownerId);
    });
  }
}

// --------------------------------------------------------------------------
// SandboxControl
// --------------------------------------------------------------------------

/** The response containing a live session, its sturdy ref, and its state. */
export interface CreatedSandboxResponse {
  readonly session: SessionRpcTarget;
  readonly sessionRef: string;
  readonly info: SandboxInfo;
}

export interface OpenedSandboxResponse {
  readonly session: SessionRpcTarget;
  readonly info: SandboxInfo;
}

interface DestroyTargetRequest {
  operationId: string;
  discardWorkspace?: boolean;
}

/** Discriminated because sturdy refs are opaque to callers. */
export type RestoredTargetResponse =
  | { readonly kind: "session"; readonly session: SessionRpcTarget; readonly info: SandboxInfo }
  | { readonly kind: "command"; readonly command: CommandRpcTarget; readonly info: CommandInfo };

export class SandboxControlTarget extends RpcTarget {
  readonly #ctx: RpcContext;
  readonly #connection: RpcConnectionState;
  readonly #ownerId: string;

  constructor(ctx: RpcContext, connection: RpcConnectionState, ownerId: string) {
    super();
    this.#ctx = ctx;
    this.#connection = connection;
    this.#ownerId = ownerId;
  }

  create(request: JsonValue): Promise<CreatedSandboxResponse> {
    return guard(this.#connection.calls, controlCall("create", this.#ownerId, this.#connection.telemetry), async () => {
      const req = validate<Parameters<SandboxService["create"]>[1]>(
        CreateSandboxRequestSchema,
        request,
        "create-request-invalid",
      );
      const created = await this.#ctx.service.create(this.#ownerId, req);
      return {
        session: new SessionRpcTarget(
          this.#ctx,
          this.#connection,
          sessionTargetFor(this.#ctx, created.sessionRef, this.#ownerId),
        ),
        sessionRef: created.sessionRef,
        info: created.info,
      };
    });
  }

  listSandboxes(request?: JsonValue): Promise<SandboxSummary[]> {
    return guard(this.#connection.calls, controlCall("listSandboxes", this.#ownerId, this.#connection.telemetry), () => {
      const req = validate<ListSandboxesRequest>(
        ListSandboxesRequestSchema,
        request ?? {},
        "list-sandboxes-request-invalid",
      );
      return this.#ctx.service.listSandboxes(this.#ownerId, req);
    });
  }

  open(sessionId: JsonValue): Promise<OpenedSandboxResponse> {
    return guard(this.#connection.calls, controlCall("open", this.#ownerId, this.#connection.telemetry), () => {
      const id = validate<string>(SandboxIdSchema, sessionId, "session-id-invalid");
      const info = this.#ctx.service.open(this.#ownerId, id);
      const generation = this.#ctx.journal.queryOne<{ fencing_generation: number }>(
        `SELECT fencing_generation FROM sandboxes WHERE session_id = ? AND owner_id = ?`,
        id,
        this.#ownerId,
      )?.fencing_generation;
      if (generation === undefined) {
        throw failure(createSandboxdError("invalid-reference"), { internalReason: "session-open-unusable" });
      }
      return {
        session: new SessionRpcTarget(this.#ctx, this.#connection, new SessionTarget(
          targetContext(this.#ctx),
          { ownerId: this.#ownerId, sessionId: id, policy: [...FULL_SESSION_POLICY], refGeneration: generation },
        )),
        info,
      };
    });
  }

  /**
   * `restore` lives behind `authenticate`; the restored
   * target's stored `owner_id` must equal the authenticated principal, and
   * every failure returns the single error `invalid-reference`.
   */
  restore(ref: JsonValue): Promise<RestoredTargetResponse> {
    return guard(this.#connection.calls, controlCall("restore", this.#ownerId, this.#connection.telemetry), () => {
      const restored = restoreTarget(
        targetContext(this.#ctx),
        asRestoreRef(ref),
        this.#ownerId,
      );
      if (restored.kind === "session") {
        return {
          kind: "session" as const,
          session: new SessionRpcTarget(this.#ctx, this.#connection, restored.session),
          info: restored.info,
        };
      }
      return {
        kind: "command" as const,
        command: new CommandRpcTarget(this.#ctx, this.#connection, restored.command),
        info: restored.info,
      };
    });
  }

  /** Return the static capability object validated at startup. */
  capabilities(): Promise<BackendCapabilities> {
    return guard(
      this.#connection.calls,
      controlCall("capabilities", this.#ownerId, this.#connection.telemetry),
      () => this.#ctx.capabilities,
    );
  }
}

function controlCall(method: string, ownerId: string, session: RpcSessionTelemetry) {
  return {
    capability: "SandboxControl" as const,
    method,
    session,
    attributes: { [SANDBOXD_ATTRIBUTES.ownerId]: ownerId },
  };
}

/**
 * Materialize the domain target for a freshly minted session ref.
 *
 * `create` returns both a live capability and a sturdy ref. The live target
 * must carry exactly the ref's authority;
 * otherwise the two would disagree about what the caller may do. Restoring the
 * ref the daemon just minted is the way to guarantee they cannot diverge.
 */
function targetContext(ctx: RpcContext): RestoreDeps {
  return {
    journal: ctx.journal,
    service: ctx.service,
    commands: ctx.commands,
    workspaces: ctx.workspaces,
    now: ctx.clock.now(),
  };
}

function sessionTargetFor(ctx: RpcContext, sessionRef: string, ownerId: string): SessionTarget {
  const restored = restoreTarget(targetContext(ctx), sessionRef, ownerId);
  /* c8 ignore next 3 -- a session ref cannot restore to a command target */
  if (restored.kind !== "session") {
    throw new SandboxdRpcError(createSandboxdError("backend-failure"));
  }
  return restored.session;
}

// --------------------------------------------------------------------------
// SandboxSession
// --------------------------------------------------------------------------

export class SessionRpcTarget extends RpcTarget {
  readonly #ctx: RpcContext;
  readonly #connection: RpcConnectionState;
  readonly #target: SessionTarget;

  constructor(ctx: RpcContext, connection: RpcConnectionState, target: SessionTarget) {
    super();
    this.#ctx = ctx;
    this.#connection = connection;
    this.#target = target;
  }

  inspect(): Promise<SandboxInfo> {
    return guard(this.#connection.calls, sessionCall("inspect", this.#target, this.#connection.telemetry), () =>
      this.#target.inspect());
  }

  updateMetadata(request: JsonValue): Promise<SandboxInfo> {
    return guard(this.#connection.calls, sessionCall("updateMetadata", this.#target, this.#connection.telemetry), () => {
      const req = validate<UpdateSandboxMetadataRequest>(
        UpdateSandboxMetadataRequestSchema,
        request,
        "update-metadata-request-invalid",
      );
      return this.#target.updateMetadata(req);
    });
  }

  exposedPort(guestPort: JsonValue): Promise<ExposedPort> {
    return guard(this.#connection.calls, sessionCall("exposedPort", this.#target, this.#connection.telemetry), () => {
      if (guestPort !== 8787) {
        throw failure(createSandboxdError("invalid-argument"), {
          internalReason: "guest-port-invalid",
        });
      }
      return this.#target.exposedPort(8787);
    });
  }

  stop(operationId: JsonValue): Promise<SandboxInfo> {
    return guard(this.#connection.calls, sessionCall("stop", this.#target, this.#connection.telemetry), () =>
      this.#target.stop(asOperationId(operationId)));
  }

  start(operationId: JsonValue): Promise<SandboxInfo> {
    return guard(this.#connection.calls, sessionCall("start", this.#target, this.#connection.telemetry), () =>
      this.#target.start(asOperationId(operationId)));
  }

  destroy(request: JsonValue): Promise<DestroyResult> {
    return guard(this.#connection.calls, sessionCall("destroy", this.#target, this.#connection.telemetry), () => {
      const req = validate<{ operationId: string; discardWorkspace?: boolean | undefined }>(
        DestroySandboxRequestSchema,
        request,
        "destroy-request-invalid",
      );
      const destroyRequest: DestroyTargetRequest = {
        operationId: req.operationId,
      };
      if (req.discardWorkspace !== undefined) {
        destroyRequest.discardWorkspace = req.discardWorkspace;
      }
      return this.#target.destroy(destroyRequest);
    });
  }

  /** Requires command-read permission and a command in this session. */
  command(commandId: JsonValue): Promise<CommandRpcTarget> {
    return guard(this.#connection.calls, sessionCall("command", this.#target, this.#connection.telemetry), async () => {
      const id = validate<string>(CommandIdSchema, commandId, "command-id-invalid");
      return new CommandRpcTarget(this.#ctx, this.#connection, await this.#target.command(id));
    });
  }

  startCommand(request: JsonValue): Promise<StartedCommandResponse> {
    return guard(this.#connection.calls, sessionCall("startCommand", this.#target, this.#connection.telemetry), async () => {
      const req = validate<ExecRequest>(ExecRequestSchema, request, "exec-request-invalid");
      const created = await this.#target.startCommand(req);
      const command = await this.#target.command(created.commandId);
      return {
        command: new CommandRpcTarget(this.#ctx, this.#connection, command),
        commandRef: created.commandRef,
        info: created.info,
      };
    });
  }

  listCommands(): Promise<CommandInfo[]> {
    return guard(this.#connection.calls, sessionCall("listCommands", this.#target, this.#connection.telemetry), () =>
      this.#target.listCommands());
  }

  putWorkspace(request: JsonValue, archive: ArchiveStream): Promise<WorkspaceRevision> {
    return guard(this.#connection.calls, sessionCall("putWorkspace", this.#target, this.#connection.telemetry), () => {
      const req = validate<PutWorkspaceRequest>(
        PutWorkspaceRequestSchema,
        request,
        "put-workspace-request-invalid",
      );
      return this.#target.putWorkspace(req, archive);
    });
  }

  getWorkspace(): Promise<ArchiveStream> {
    return guard(this.#connection.calls, sessionCall("getWorkspace", this.#target, this.#connection.telemetry), () =>
      this.#target.getWorkspace());
  }

  checkpointWorkspace(operationId: JsonValue): Promise<WorkspaceCheckpoint> {
    return guard(this.#connection.calls, sessionCall("checkpointWorkspace", this.#target, this.#connection.telemetry), () =>
      this.#target.checkpointWorkspace(asOperationId(operationId)));
  }

  restoreWorkspaceCheckpoint(operationId: JsonValue, checkpointId: JsonValue): Promise<WorkspaceRevision> {
    return guard(this.#connection.calls, sessionCall("restoreWorkspaceCheckpoint", this.#target, this.#connection.telemetry), () => this.#target.restoreWorkspaceCheckpoint(
      asOperationId(operationId),
      validate<string>(CheckpointIdSchema, checkpointId, "checkpoint-id-invalid"),
    ));
  }

  readFile(request: JsonValue): Promise<Uint8Array> {
    return guard(this.#connection.calls, sessionCall("readFile", this.#target, this.#connection.telemetry), () => {
      const req = validate<FileReadRequest>(FileReadRequestSchema, request, "file-read-request-invalid");
      return this.#target.readFile(req);
    });
  }

  writeFile(request: JsonValue): Promise<void> {
    return guard(this.#connection.calls, sessionCall("writeFile", this.#target, this.#connection.telemetry), () => {
      const req = validate<FileWriteRequest>(FileWriteRequestSchema, request, "file-write-request-invalid");
      return this.#target.writeFile(req);
    });
  }
}

function sessionCall(method: string, target: SessionTarget, session: RpcSessionTelemetry) {
  return {
    capability: "SandboxSession" as const,
    method,
    session,
    attributes: definedAttributes([
      [SANDBOXD_ATTRIBUTES.ownerId, target.ownerId],
      [SANDBOXD_ATTRIBUTES.sessionId, target.sessionId],
    ]),
  };
}

/** A live command capability, its sturdy ref, and initial state. */
export interface StartedCommandResponse {
  readonly command: CommandRpcTarget;
  readonly commandRef: string;
  readonly info: CommandInfo;
}

/** Validate bounded caller-supplied operation ids before use. */
function asOperationId(value: JsonValue): string {
  const parsed = OperationIdSchema.safeParse(value);
  if (!parsed.success) {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: "operation-id-invalid",
    });
  }
  return parsed.data;
}

function asRestoreRef(value: JsonValue): string {
  const parsed = SturdyRefSchema.safeParse(value);
  if (!parsed.success) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "ref-malformed",
    });
  }
  return parsed.data;
}

// --------------------------------------------------------------------------
// Command
// --------------------------------------------------------------------------

export class CommandRpcTarget extends RpcTarget {
  readonly #ctx: RpcContext;
  readonly #connection: RpcConnectionState;
  readonly #target: CommandTarget;

  constructor(ctx: RpcContext, connection: RpcConnectionState, target: CommandTarget) {
    super();
    this.#ctx = ctx;
    this.#connection = connection;
    this.#target = target;
  }

  inspect(): Promise<CommandInfo> {
    return guard(this.#connection.calls, commandCall("inspect", this.#target, this.#connection.telemetry), () =>
      this.#target.inspect());
  }

  /** Wait for terminal state without requiring the caller to drain events. */
  wait(): Promise<CommandInfo> {
    return guard(this.#connection.calls, commandCall("wait", this.#target, this.#connection.telemetry), () =>
      this.#target.wait());
  }

  readOutput(request: JsonValue): Promise<CommandOutput> {
    return guard(this.#connection.calls, commandCall("readOutput", this.#target, this.#connection.telemetry), async () => {
      const req = validate<{ maxBytes?: number | undefined }>(
        ReadOutputRequestSchema,
        request ?? {},
        "read-output-request-invalid",
      );
      return this.#target.readOutput(req.maxBytes);
    });
  }

  followOutput(): Promise<ReadableStream<CommandOutputEvent>> {
    return guard(this.#connection.calls, commandCall("followOutput", this.#target, this.#connection.telemetry), async () => {
      const subscription = await this.#target.followOutput();
      return toReadableStream(subscription, this.#ctx);
    });
  }

  /** Cancellation is a write, so a stale ref is fenced. */
  cancel(operationId: JsonValue): Promise<CommandInfo> {
    return guard(this.#connection.calls, commandCall("cancel", this.#target, this.#connection.telemetry), () =>
      this.#target.cancel(asOperationId(operationId)),
    );
  }
}

function commandCall(method: string, target: CommandTarget, session: RpcSessionTelemetry) {
  return {
    capability: "Command" as const,
    method,
    session,
    attributes: definedAttributes([
      [SANDBOXD_ATTRIBUTES.ownerId, target.ownerId],
      [SANDBOXD_ATTRIBUTES.sessionId, target.sessionId],
      [SANDBOXD_ATTRIBUTES.commandId, target.commandId],
    ]),
  };
}

/**
 * Bridge a subscription onto a `ReadableStream`, with 10-minute
 * idle timeout on the injected `Clock`.
 *
 * Idling out does not remove retained output. A client can call `readOutput`
 * after the best-effort follower closes instead of holding a daemon subscriber
 * open indefinitely.
 */
function toReadableStream(
  subscription: { events: AsyncIterable<CommandOutputEvent>; cancel(): void },
  ctx: RpcContext,
): ReadableStream<CommandOutputEvent> {
  const iterator = subscription.events[Symbol.asyncIterator]();
  let idleTimer: ReturnType<Clock["setTimer"]> | null = null;
  let idledOut = false;

  const armIdle = (): void => {
    if (idleTimer !== null) ctx.clock.clearTimer(idleTimer);
    idleTimer = ctx.clock.setTimer(EVENT_STREAM_IDLE_TIMEOUT_MS, () => {
      idledOut = true;
      subscription.cancel();
    });
  };

  return new ReadableStream<CommandOutputEvent>({
    start: () => {
      armIdle();
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done === true || idledOut) {
          if (idleTimer !== null) ctx.clock.clearTimer(idleTimer);
          controller.close();
          return;
        }
        armIdle();
        controller.enqueue(next.value);
      } catch (thrown) {
        if (idleTimer !== null) ctx.clock.clearTimer(idleTimer);
        controller.error(toRpcError(thrown));
      }
    },
    cancel: () => {
      if (idleTimer !== null) ctx.clock.clearTimer(idleTimer);
      subscription.cancel();
    },
  });
}

/** Best-effort output streams idle out after ten minutes. */
export const EVENT_STREAM_IDLE_TIMEOUT_MS = 600_000;

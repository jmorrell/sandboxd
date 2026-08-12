/**
 * The concrete Cap'n Web targets. SPEC.md §6, §6.2, §12.
 *
 * §6: "All concrete targets extend `RpcTarget`; internal state uses
 * `#private` fields; helpers live in module functions. Every pass-by-value
 * input is zod-validated with bounds before use."
 *
 * Each class here is a thin, authority-preserving shell over the step-3 domain
 * targets: the RPC layer adds validation, sanitization (`guard`) and capability
 * plumbing, and adds **no** authority of its own. Every permission check still
 * happens in `targets/session-target.ts` and every fencing comparison still
 * happens at admit (§8.7), which is what keeps "the daemon remains the
 * policy-enforcement point" (§5) true when the transport changes.
 *
 * ## Methods deliberately absent
 *
 * `SandboxSession.preview` is not defined yet. Cap'n Web answers
 * a call to an undefined method with an error, which `sanitizeOutgoingError`
 * turns into an opaque `backend-failure` — so an unimplemented feature is not
 * silently approximated (§3.1 [TL-1]) and its absence is discoverable through
 * `capabilities()` (§6.4), which reports preview ingress separately.
 */

import { RpcTarget } from "capnweb";

import type {
  BackendCapabilities,
  ArchiveStream,
  CommandEvent,
  CommandInfo,
  DestroyResult,
  ExecRequest,
  PutWorkspaceRequest,
  PreviewInfo,
  SandboxInfo,
  WorkspaceRevision,
  WorkspaceCheckpoint,
} from "@sandboxd/protocol";
import {
  CommandEventsOptionsSchema,
  CommandIdSchema,
  CreateSandboxRequestSchema,
  DestroySandboxRequestSchema,
  ExecRequestSchema,
  PutWorkspaceRequestSchema,
  CheckpointIdSchema,
  createSandboxdError,
} from "@sandboxd/protocol";

import { authenticateGrant } from "../auth/grant.js";
import type { Clock } from "../clock.js";
import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import type { CommandService } from "../commands/service.js";
import type { SandboxService } from "../sandboxes/service.js";
import type { WorkspaceService } from "../workspaces/service.js";
import type { CommandTarget } from "../targets/command-target.js";
import type { RestoreDeps } from "../targets/restore.js";
import { restoreTarget } from "../targets/restore.js";
import type { SessionTarget } from "../targets/session-target.js";
import type { CallLimiter } from "./call-limiter.js";
import { SandboxdRpcError, guard, toRpcError } from "./wire-errors.js";

// --------------------------------------------------------------------------
// Shared context
// --------------------------------------------------------------------------

/**
 * The state one connection owns. §6.2 makes both of these per-connection:
 * "per-connection `authenticate` failures rate-limited (5, then 30 s
 * lockout)" and "<= 32 in-flight calls per connection". Every target a
 * connection hands out carries the same instance, so authority derived from a
 * connection stays accounted to it.
 */
export interface RpcConnectionState {
  readonly auth: AuthRateLimiter;
  readonly calls: CallLimiter;
}

export interface RpcContext {
  readonly journal: Journal;
  readonly service: SandboxService;
  readonly commands: CommandService;
  readonly workspaces: WorkspaceService;
  readonly clock: Clock;
  readonly capabilities: BackendCapabilities;
  /** The expected dev grant (§12). Never logged, never returned. */
  readonly grant: string;
}

/** Validate a pass-by-value input, mapping any rejection to `invalid-argument`. */
function validate<T>(
  schema: { safeParse: (value: unknown) => { success: boolean; data?: unknown } },
  value: unknown,
  internalReason: string,
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw failure(createSandboxdError("invalid-argument"), { internalReason });
  }
  return result.data as T;
}

// --------------------------------------------------------------------------
// §6.2 authentication rate limiting
// --------------------------------------------------------------------------

/**
 * §6.2: "per-connection `authenticate` failures rate-limited (5, then 30 s
 * lockout)".
 *
 * Per *connection*, so one instance is created per session and handed to that
 * connection's {@link BootstrapTarget}. Driven by the injected `Clock` (§5) so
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
    // The same code every other credential failure produces (§6.1 [R1-12]):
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
// Bootstrap (§6)
// --------------------------------------------------------------------------

/**
 * §6: "The ONLY ambient methods. Everything else requires a live capability."
 *
 * One instance per connection, because the rate limiter it holds is
 * per-connection state (§6.2).
 */
export class BootstrapTarget extends RpcTarget {
  readonly #ctx: RpcContext;
  readonly #connection: RpcConnectionState;

  constructor(ctx: RpcContext, connection: RpcConnectionState) {
    super();
    this.#ctx = ctx;
    this.#connection = connection;
  }

  authenticate(grant: unknown): Promise<SandboxControlTarget> {
    return guard(this.#connection.calls, () => {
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
// SandboxControl (§6)
// --------------------------------------------------------------------------

/** §6: `CreatedSandbox { session, sessionRef, info }`. */
export interface CreatedSandboxResponse {
  readonly session: SessionRpcTarget;
  readonly sessionRef: string;
  readonly info: SandboxInfo;
}

/** §6: `RestoredTarget`, discriminated because refs are opaque to callers. */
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

  create(request: unknown): Promise<CreatedSandboxResponse> {
    return guard(this.#connection.calls, async () => {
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

  /**
   * §6 [R1-1]: `restore` lives here, behind `authenticate`; the restored
   * target's stored `owner_id` must equal the authenticated principal, and
   * every failure returns the single error `invalid-reference`.
   */
  restore(ref: unknown): Promise<RestoredTargetResponse> {
    return guard(this.#connection.calls, () => {
      const restored = restoreTarget(
        targetContext(this.#ctx),
        ref,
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

  /** §6.4: a static object, validated once at startup. */
  capabilities(): Promise<BackendCapabilities> {
    return guard(this.#connection.calls, () => this.#ctx.capabilities);
  }
}

/**
 * Materialize the domain target for a freshly minted session ref.
 *
 * `create` returns both a live capability and a sturdy ref (§6
 * `CreatedSandbox`), and the live one must carry exactly the ref's authority —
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
// SandboxSession (§6)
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
    return guard(this.#connection.calls, () => this.#target.inspect());
  }

  preview(): Promise<PreviewInfo> {
    return guard(this.#connection.calls, () => this.#target.preview());
  }

  stop(operationId: unknown): Promise<SandboxInfo> {
    return guard(this.#connection.calls, () => this.#target.stop(asOperationId(operationId)));
  }

  start(operationId: unknown): Promise<SandboxInfo> {
    return guard(this.#connection.calls, () => this.#target.start(asOperationId(operationId)));
  }

  destroy(request: unknown): Promise<DestroyResult> {
    return guard(this.#connection.calls, () => {
      const req = validate<{ operationId: string; discardWorkspace?: boolean }>(
        DestroySandboxRequestSchema,
        request,
        "destroy-request-invalid",
      );
      return this.#target.destroy({
        operationId: req.operationId,
        ...(req.discardWorkspace === undefined
          ? {}
          : { discardWorkspace: req.discardWorkspace }),
      });
    });
  }

  /** §6 [R1-2]: requires `command.read` and `command.session_id === session_id`. */
  command(commandId: unknown): Promise<CommandRpcTarget> {
    return guard(this.#connection.calls, async () => {
      const id = validate<string>(CommandIdSchema, commandId, "command-id-invalid");
      return new CommandRpcTarget(this.#ctx, this.#connection, await this.#target.command(id));
    });
  }

  /** §6: `exec(req: ExecRequest)` → `CreatedCommand`. Requires `exec` (§6). */
  exec(request: unknown): Promise<CreatedCommandResponse> {
    return guard(this.#connection.calls, async () => {
      const req = validate<ExecRequest>(ExecRequestSchema, request, "exec-request-invalid");
      const created = await this.#target.exec(req);
      const command = await this.#target.command(created.commandId);
      return {
        command: new CommandRpcTarget(this.#ctx, this.#connection, command),
        commandRef: created.commandRef,
        info: created.info,
      };
    });
  }

  /** Start a managed command; `exec` remains a temporary PoC alias. */
  startCommand(request: unknown): Promise<CreatedCommandResponse> {
    return guard(this.#connection.calls, async () => {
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

  putWorkspace(request: unknown, archive: ArchiveStream): Promise<WorkspaceRevision> {
    return guard(this.#connection.calls, () => {
      const req = validate<PutWorkspaceRequest>(
        PutWorkspaceRequestSchema,
        request,
        "put-workspace-request-invalid",
      );
      return this.#target.putWorkspace(req, archive);
    });
  }

  getWorkspace(): Promise<ArchiveStream> {
    return guard(this.#connection.calls, () => this.#target.getWorkspace());
  }

  checkpointWorkspace(operationId: unknown): Promise<WorkspaceCheckpoint> {
    return guard(this.#connection.calls, () =>
      this.#target.checkpointWorkspace(asOperationId(operationId)));
  }

  restoreWorkspaceCheckpoint(operationId: unknown, checkpointId: unknown): Promise<WorkspaceRevision> {
    return guard(this.#connection.calls, () => this.#target.restoreWorkspaceCheckpoint(
      asOperationId(operationId),
      validate<string>(CheckpointIdSchema, checkpointId, "checkpoint-id-invalid"),
    ));
  }
}

/** §6: `CreatedCommand { command, commandRef, info }`. */
export interface CreatedCommandResponse {
  readonly command: CommandRpcTarget;
  readonly commandRef: string;
  readonly info: CommandInfo;
}

/** Operation ids are caller-supplied and bounded by §7; validate before use. */
function asOperationId(value: unknown): string {
  if (typeof value !== "string") {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: "operation-id-invalid",
    });
  }
  // The domain target re-validates with `OperationIdSchema`; this only rejects
  // the non-string case the schema cannot express as a bound.
  return value;
}

// --------------------------------------------------------------------------
// Command (§6)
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
    return guard(this.#connection.calls, () => this.#target.inspect());
  }

  /** Wait for terminal state without requiring the caller to drain events. */
  wait(): Promise<CommandInfo> {
    return guard(this.#connection.calls, () => this.#target.wait());
  }

  /**
   * §6: `events(opts: { after: number })`.
   *
   * Cap'n Web serializes `ReadableStream` with automatic flow control, so the
   * §9.5 subscriber queue and the transport's backpressure are complementary
   * rather than redundant: the queue bounds what the daemon buffers for a
   * subscriber that stops reading, and `subscriber-lagged` is what a caller
   * sees when it does.
   *
   * §6.2: "Event streams idle-time-out after 10 min (resumable by cursor)".
   */
  events(options: unknown): Promise<ReadableStream<CommandEvent>> {
    return guard(this.#connection.calls, async () => {
      const opts = validate<{ after: number }>(
        CommandEventsOptionsSchema,
        options,
        "events-options-invalid",
      );
      const subscription = await this.#target.events(opts.after);
      return toReadableStream(subscription, this.#ctx);
    });
  }

  /** §6, §9.4. `cancel` is a write (§8.7), so a stale ref is `fenced`. */
  cancel(operationId: unknown): Promise<CommandInfo> {
    return guard(this.#connection.calls, () =>
      this.#target.cancel(asOperationId(operationId)),
    );
  }
}

/**
 * Bridge a §9.5 subscription onto a `ReadableStream`, with §6.2's 10-minute
 * idle timeout on the injected `Clock`.
 *
 * Idling out is not data loss: §9.5 makes every event durable and
 * `events({ after })` resumable from any retained cursor, so a client that
 * goes quiet reconnects where it left off rather than holding a daemon
 * subscriber open indefinitely.
 */
function toReadableStream(
  subscription: { events: AsyncIterable<CommandEvent>; cancel(): void },
  ctx: RpcContext,
): ReadableStream<CommandEvent> {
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

  return new ReadableStream<CommandEvent>({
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

/** §6.2: "Event streams idle-time-out after 10 min (resumable by cursor)". */
export const EVENT_STREAM_IDLE_TIMEOUT_MS = 600_000;

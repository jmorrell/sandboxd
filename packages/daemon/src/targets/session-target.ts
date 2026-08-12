/**
 * The session target's *semantics*, without the RPC. SPEC.md §6, §8.6, §8.7.
 *
 * §6 defines `SandboxSession` as a capability: an object whose mere possession
 * conveys authority, bounded by the policy of the ref it came from. This class
 * is that object minus its transport — step 4 wraps it in a `capnweb`
 * `RpcTarget`, and nothing about authority moves when it does.
 *
 * Two rules from the spec shape every method:
 *
 * - §6 [R1-2]: "Closed permission set, **checked at every public method**".
 *   There is no path through this class that skips {@link #require}.
 * - §8.7: "Restored targets re-read the generation at every admit, so a stale
 *   in-memory target cannot mutate after a transfer." The target holds the
 *   generation its *ref* carried and re-reads the *live* one per call; a fence
 *   bump therefore de-authorizes an already-constructed target instantly,
 *   without anyone writing `revoked_at` [rev-1].
 *
 * `preview` remains deliberately absent until the preview slice lands. The
 * implemented command and workspace methods below each retain their own
 * permission in {@link SESSION_PERMISSIONS}.
 */

import type {
  ArchiveStream,
  CommandInfo,
  DestroyResult,
  ExecRequest,
  Permission,
  ExposedPort,
  PutWorkspaceRequest,
  SandboxInfo,
  WorkspaceRevision,
  WorkspaceCheckpoint,
} from "@sandboxd/protocol";
import { CheckpointIdSchema, OperationIdSchema, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import type { CommandService, StartedCommandRecord } from "../commands/service.js";
import { requireCommandRow } from "../commands/rows.js";
import { currentGeneration, requirePermission } from "../refs/permissions.js";
import type { SandboxService } from "../sandboxes/service.js";
import { CommandTarget } from "./command-target.js";
import type { WorkspaceService } from "../workspaces/service.js";

/**
 * Which permission each §6 method requires. Listed in full — including the
 * methods this build does not implement — so the mapping is reviewable against
 * §6's closed set in one place.
 */
export const SESSION_PERMISSIONS = Object.freeze({
  inspect: "inspect",
  startCommand: "exec",
  command: "command.read",
  putWorkspace: "workspace.write",
  getWorkspace: "workspace.read",
  checkpointWorkspace: "workspace.read",
  restoreWorkspaceCheckpoint: "workspace.write",
  exposedPort: "inspect",
  stop: "lifecycle",
  start: "lifecycle",
  destroy: "lifecycle",
} as const) satisfies Readonly<Record<string, Permission>>;

export interface TargetContext {
  readonly journal: Journal;
  readonly service: SandboxService;
  /** §9's runtime. Absent only in tests that exercise lifecycle alone. */
  readonly commands?: CommandService;
  readonly workspaces?: WorkspaceService;
}

export interface SessionTargetState {
  readonly ownerId: string;
  readonly sessionId: string;
  /** The ref's stored `policy_json` subset (§8.1, §8.6). */
  readonly policy: readonly Permission[];
  /** The generation the ref was minted under (§8.7). */
  readonly refGeneration: number;
}

interface DestroyTargetRequest {
  ownerId: string;
  sessionId: string;
  operationId: string;
  fencingGeneration: number;
  discardWorkspace?: boolean;
}

function validOperationId(operationId: string): string {
  const parsed = OperationIdSchema.safeParse(operationId);
  if (!parsed.success) {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: "operation-id-invalid",
    });
  }
  return parsed.data;
}

export class SessionTarget {
  readonly #ctx: TargetContext;
  readonly #state: SessionTargetState;

  constructor(ctx: TargetContext, state: SessionTargetState) {
    this.#ctx = ctx;
    this.#state = state;
  }

  get sessionId(): string {
    return this.#state.sessionId;
  }

  get ownerId(): string {
    return this.#state.ownerId;
  }

  /** The ref's stored policy, before attenuation. */
  get policy(): readonly Permission[] {
    return this.#state.policy;
  }

  get refGeneration(): number {
    return this.#state.refGeneration;
  }

  /**
   * The live generation, re-read per call (§8.7). A missing row means the
   * sandbox was pruned (§13); the target is then unusable, which is a ref
   * failure like any other.
   */
  liveGeneration(): number {
    const generation = currentGeneration(this.#ctx.journal, this.#state.sessionId);
    if (generation === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "session-row-missing",
      });
    }
    return generation;
  }

  /** What this target may do *right now*, after §8.7 attenuation. */
  effectivePolicy(): Permission[] {
    const live = this.liveGeneration();
    return this.#state.policy.filter((permission) => {
      try {
        requirePermission({
          policy: this.#state.policy,
          refGeneration: this.#state.refGeneration,
          currentGeneration: live,
          permission,
        });
        return true;
      } catch {
        return false;
      }
    });
  }

  #require(permission: Permission): void {
    requirePermission({
      policy: this.#state.policy,
      refGeneration: this.#state.refGeneration,
      currentGeneration: this.liveGeneration(),
      permission,
    });
  }

  // ---- §6 SandboxSession -------------------------------------------------

  async inspect(): Promise<SandboxInfo> {
    this.#require(SESSION_PERMISSIONS.inspect);
    return this.#ctx.service.inspect(this.#state.sessionId);
  }

  async exposedPort(_guestPort: 8787): Promise<ExposedPort> {
    this.#require(SESSION_PERMISSIONS.exposedPort);
    throw failure(createSandboxdError("backend-failure", { retryable: false }), {
      internalReason: "https-ingress-unsupported",
    });
  }

  async stop(operationId: string): Promise<SandboxInfo> {
    this.#require(SESSION_PERMISSIONS.stop);
    return this.#ctx.service.stop({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      operationId: validOperationId(operationId),
      fencingGeneration: this.#state.refGeneration,
    });
  }

  async start(operationId: string): Promise<SandboxInfo> {
    this.#require(SESSION_PERMISSIONS.start);
    return this.#ctx.service.start({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      operationId: validOperationId(operationId),
      fencingGeneration: this.#state.refGeneration,
    });
  }

  async destroy(request: {
    operationId: string;
    discardWorkspace?: boolean;
  }): Promise<DestroyResult> {
    this.#require(SESSION_PERMISSIONS.destroy);
    const destroyRequest: DestroyTargetRequest = {
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      operationId: validOperationId(request.operationId),
      fencingGeneration: this.#state.refGeneration,
    };
    if (request.discardWorkspace !== undefined) {
      destroyRequest.discardWorkspace = request.discardWorkspace;
    }
    return this.#ctx.service.destroy(destroyRequest);
  }

  /** §6: `exec(req: ExecRequest)`. §9.1's bounds are the protocol schema's. */
  async startCommand(request: ExecRequest): Promise<StartedCommandRecord> {
    this.#require(SESSION_PERMISSIONS.startCommand);
    return this.#requireCommands().exec({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
      request,
    });
  }

  async listCommands(): Promise<CommandInfo[]> {
    this.#require(SESSION_PERMISSIONS.command);
    return this.#requireCommands().listCommands(this.#state.sessionId);
  }

  /** Public name for the single asynchronous managed-command path. */

  async putWorkspace(
    request: PutWorkspaceRequest,
    archive: ArchiveStream,
  ): Promise<WorkspaceRevision> {
    this.#require(SESSION_PERMISSIONS.putWorkspace);
    return this.#requireWorkspaces().putWorkspace({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
    }, request, archive);
  }

  async getWorkspace(): Promise<ArchiveStream> {
    this.#require(SESSION_PERMISSIONS.getWorkspace);
    return this.#requireWorkspaces().getWorkspace({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
    });
  }

  async checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint> {
    this.#require(SESSION_PERMISSIONS.checkpointWorkspace);
    return this.#requireWorkspaces().checkpointWorkspace({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
    }, validOperationId(operationId));
  }

  async restoreWorkspaceCheckpoint(
    operationId: string,
    checkpointId: string,
  ): Promise<WorkspaceRevision> {
    this.#require(SESSION_PERMISSIONS.restoreWorkspaceCheckpoint);
    const parsed = CheckpointIdSchema.safeParse(checkpointId);
    if (!parsed.success) {
      throw failure(createSandboxdError("invalid-argument"), { internalReason: "checkpoint-id-invalid" });
    }
    return this.#requireWorkspaces().restoreWorkspaceCheckpoint({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
    }, validOperationId(operationId), parsed.data);
  }

  #requireCommands(): CommandService {
    const commands = this.#ctx.commands;
    if (commands === undefined) {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "command-runtime-absent",
      });
    }
    return commands;
  }

  #requireWorkspaces(): WorkspaceService {
    const workspaces = this.#ctx.workspaces;
    if (workspaces === undefined) {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "workspace-runtime-absent",
      });
    }
    return workspaces;
  }

  /**
   * §6 [R1-2]: "`session.command(id)` requires `command.read` and
   * `command.session_id === session_id`".
   *
   * The derived target's policy is the intersection of this session's policy
   * with the command permissions — §6: "Derived targets never exceed their
   * parent." A session ref that lacks `command.cancel` therefore cannot mint a
   * command target that has it.
   */
  async command(commandId: string): Promise<CommandTarget> {
    this.#require(SESSION_PERMISSIONS.command);
    const row = requireCommandRow(this.#ctx.journal.db, commandId);
    if (row.session_id !== this.#state.sessionId) {
      // Same opaque answer as an unknown command: a caller must not be able to
      // probe for command ids belonging to another session (§6.1 [R1-12]).
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "command-session-mismatch",
      });
    }
    return new CommandTarget(this.#ctx, {
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      commandId,
      policy: derivedCommandPolicy(this.#state.policy),
      refGeneration: this.#state.refGeneration,
    });
  }
}

/**
 * §6: "milestone one issues ... `command.read|command.cancel` command refs".
 * Intersected with the parent so the derivation can only narrow.
 */
export function derivedCommandPolicy(parent: readonly Permission[]): Permission[] {
  const wanted: Permission[] = ["command.read", "command.cancel"];
  return wanted.filter((permission) => parent.includes(permission));
}

export { CommandTarget };

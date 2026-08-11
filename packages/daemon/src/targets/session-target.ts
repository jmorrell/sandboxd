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
 * ## Deliberately absent methods
 *
 * §6's `SandboxSession` also declares `exec`, `putWorkspace`, `getWorkspace`,
 * `checkpointWorkspace`, `restoreWorkspaceCheckpoint` and `preview`. They are
 * absent here rather than stubbed: a capability that answers `backend-failure`
 * is indistinguishable from a broken one, and §3.1 [TL-1] is explicit that
 * "Unsupported features are reported through capability discovery (§6.4)
 * rather than approximated with weaker semantics". They arrive with steps 5–7,
 * each already having a permission assigned in {@link SESSION_PERMISSIONS}.
 */

import type {
  DestroyResult,
  ExecRequest,
  Permission,
  SandboxInfo,
} from "@sandboxd/protocol";
import { OperationIdSchema, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import type { CommandService, CreatedCommandRecord } from "../commands/service.js";
import { requireCommandRow } from "../commands/rows.js";
import { currentGeneration, requirePermission } from "../refs/permissions.js";
import type { SandboxService } from "../sandboxes/service.js";
import { CommandTarget } from "./command-target.js";

/**
 * Which permission each §6 method requires. Listed in full — including the
 * methods this build does not implement — so the mapping is reviewable against
 * §6's closed set in one place.
 */
export const SESSION_PERMISSIONS = Object.freeze({
  inspect: "inspect",
  exec: "exec",
  command: "command.read",
  putWorkspace: "workspace.write",
  getWorkspace: "workspace.read",
  checkpointWorkspace: "workspace.read",
  restoreWorkspaceCheckpoint: "workspace.write",
  preview: "inspect",
  stop: "lifecycle",
  start: "lifecycle",
  destroy: "lifecycle",
} as const) satisfies Readonly<Record<string, Permission>>;

export interface TargetContext {
  readonly journal: Journal;
  readonly service: SandboxService;
  /** §9's runtime. Absent only in tests that exercise lifecycle alone. */
  readonly commands?: CommandService;
}

export interface SessionTargetState {
  readonly ownerId: string;
  readonly sessionId: string;
  /** The ref's stored `policy_json` subset (§8.1, §8.6). */
  readonly policy: readonly Permission[];
  /** The generation the ref was minted under (§8.7). */
  readonly refGeneration: number;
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
    return this.#ctx.service.destroy({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      operationId: validOperationId(request.operationId),
      fencingGeneration: this.#state.refGeneration,
      ...(request.discardWorkspace === undefined
        ? {}
        : { discardWorkspace: request.discardWorkspace }),
    });
  }

  /** §6: `exec(req: ExecRequest)`. §9.1's bounds are the protocol schema's. */
  async exec(request: ExecRequest): Promise<CreatedCommandRecord> {
    this.#require(SESSION_PERMISSIONS.exec);
    return this.#requireCommands().exec({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
      request,
    });
  }

  /** Public name for the single asynchronous managed-command path. */
  startCommand(request: ExecRequest): Promise<CreatedCommandRecord> {
    return this.exec(request);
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

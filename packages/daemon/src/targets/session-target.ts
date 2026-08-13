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
  UpdateSandboxMetadataRequest,
  FileReadRequest,
  FileWriteRequest,
} from "@sandboxd/protocol";
import {
  CheckpointIdSchema,
  FileReadRequestSchema,
  FileWriteRequestSchema,
  MAX_FILE_BYTES,
  OperationIdSchema,
  createSandboxdError,
} from "@sandboxd/protocol";
import { posix } from "node:path";

import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import type { CommandService, StartedCommandRecord } from "../commands/service.js";
import { requireCommandRow } from "../commands/rows.js";
import { currentGeneration, requirePermission } from "../refs/permissions.js";
import type { SandboxService } from "../sandboxes/service.js";
import { CommandTarget } from "./command-target.js";
import type { WorkspaceService } from "../workspaces/service.js";
import { FileTooLargeError } from "../backend/types.js";
import { requireSandboxRow } from "../sandboxes/rows.js";

/**
 * The permission required by each session method, kept together so the closed
 * mapping is easy to audit.
 */
export const SESSION_PERMISSIONS = Object.freeze({
  inspect: "inspect",
  updateMetadata: "lifecycle",
  startCommand: "exec",
  command: "command.read",
  putWorkspace: "workspace.write",
  getWorkspace: "workspace.read",
  checkpointWorkspace: "workspace.read",
  restoreWorkspaceCheckpoint: "workspace.write",
  readFile: "workspace.read",
  writeFile: "workspace.write",
  exposedPort: "inspect",
  stop: "lifecycle",
  start: "lifecycle",
  destroy: "lifecycle",
} as const) satisfies Readonly<Record<string, Permission>>;

export interface TargetContext {
  readonly journal: Journal;
  readonly service: SandboxService;
  /** Command runtime. Absent only in lifecycle-focused tests. */
  readonly commands?: CommandService;
  readonly workspaces?: WorkspaceService;
}

export interface SessionTargetState {
  readonly ownerId: string;
  readonly sessionId: string;
  /** The ref's stored `policy_json` subset. */
  readonly policy: readonly Permission[];
  /** The generation the ref was minted under. */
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
   * The live generation, re-read per call. A missing row means the
   * sandbox was pruned; the target is then unusable, which is a ref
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

  /** What this target may do *right now*, after attenuation. */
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

  // ---- SandboxSession -------------------------------------------------

  async inspect(): Promise<SandboxInfo> {
    this.#require(SESSION_PERMISSIONS.inspect);
    return this.#ctx.service.inspect(this.#state.sessionId);
  }

  async updateMetadata(request: UpdateSandboxMetadataRequest): Promise<SandboxInfo> {
    this.#require(SESSION_PERMISSIONS.updateMetadata);
    return this.#ctx.service.updateMetadata({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
      ...request,
    });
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

  /** Start a command after the RPC layer validates its bounded request. */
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

  async readFile(request: FileReadRequest): Promise<Uint8Array> {
    this.#require(SESSION_PERMISSIONS.readFile);
    const parsed = FileReadRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "file-read-request-invalid",
      });
    }
    const maxBytes = parsed.data.maxBytes ?? MAX_FILE_BYTES;
    const row = requireSandboxRow(this.#ctx.journal.db, this.#state.sessionId);
    const handle = this.#ctx.service.backend.machineHandle(row.machine_name);
    await this.#assertInsideWorkspace(handle, parsed.data.path);
    try {
      const data = await this.#requireWorkspaces().readFile({
        ownerId: this.#state.ownerId,
        sessionId: this.#state.sessionId,
        fencingGeneration: this.#state.refGeneration,
      }, parsed.data.path, maxBytes);
      // Backends are required to enforce the bound before returning. Keep the
      // check here as a defence against an adapter that races or regresses.
      if (data.byteLength > maxBytes) {
        throw failure(createSandboxdError("limit-exceeded", { details: { limit: maxBytes } }), {
          internalReason: "file-read-limit",
        });
      }
      return data;
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        throw failure(createSandboxdError("limit-exceeded", { details: { limit: maxBytes } }), {
          internalReason: "file-read-limit",
        });
      }
      throw error;
    }
  }

  async writeFile(request: FileWriteRequest): Promise<void> {
    this.#require(SESSION_PERMISSIONS.writeFile);
    const parsed = FileWriteRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "file-write-request-invalid",
      });
    }
    const row = requireSandboxRow(this.#ctx.journal.db, this.#state.sessionId);
    const handle = this.#ctx.service.backend.machineHandle(row.machine_name);
    const directory = posix.dirname(parsed.data.path);
    await this.#assertInsideWorkspace(handle, directory);
    await this.#requireWorkspaces().writeFile({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      fencingGeneration: this.#state.refGeneration,
    }, parsed.data);
  }

  /**
   * Resolve a guest path before touching it. This closes the symlink escape
   * that lexical `/workspace` validation alone cannot see. Backends resolve
   * the path without interpreting it as shell input.
   */
  async #assertInsideWorkspace(
    handle: import("../backend/types.js").MachineHandle,
    path: string,
  ): Promise<void> {
    let resolved: string;
    try {
      resolved = await handle.realpath(path);
    } catch {
      throw failure(createSandboxdError("not-found"), { internalReason: "file-path-missing" });
    }
    if (!resolved.startsWith("/workspace/") && resolved !== "/workspace") {
      throw failure(createSandboxdError("invalid-argument"), { internalReason: "file-path-escapes-workspace" });
    }
    if (resolved.split("/").includes(".sandboxd")) {
      throw failure(createSandboxdError("invalid-argument"), { internalReason: "file-path-reserved" });
    }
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
   * `session.command(id)` requires `command.read` and a command belonging to
   * this session.
   *
   * The derived target's policy is the intersection of this session's policy
   * with the command permissions. A session ref that lacks `command.cancel`
   * therefore cannot mint a
   * command target that has it.
   */
  async command(commandId: string): Promise<CommandTarget> {
    this.#require(SESSION_PERMISSIONS.command);
    const row = requireCommandRow(this.#ctx.journal.db, commandId);
    if (row.session_id !== this.#state.sessionId) {
      // Same opaque answer as an unknown command: a caller must not be able to
      // probe for command ids belonging to another session.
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
 * Command refs request read and cancel permissions, intersected with the
 * parent's policy so derivation can only narrow authority.
 */
export function derivedCommandPolicy(parent: readonly Permission[]): Permission[] {
  const wanted: Permission[] = ["command.read", "command.cancel"];
  return wanted.filter((permission) => parent.includes(permission));
}

export { CommandTarget };

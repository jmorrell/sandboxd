/**
 * The capability interfaces, transcribed from SPEC.md §6.
 *
 * These are pure TypeScript shapes: the concrete daemon targets extend
 * `RpcTarget` (§6), which lives in the daemon package, and every
 * pass-by-value input crossing these boundaries is validated with the zod
 * schema of the same name before use.
 *
 * `ReadableStream` is used as a *type only*; nothing in this package touches
 * a stream at runtime (see the `lib` note in tsconfig.json).
 */

import type { BackendCapabilities } from "./capabilities.js";
import type {
  CommandEvent,
  CommandEventsOptions,
  CommandInfo,
  ExecRequest,
} from "./schemas/command.js";
import type {
  CreateSandboxRequest,
  DestroySandboxRequest,
  DestroyResult,
  SandboxInfo,
} from "./schemas/sandbox.js";
import type { PreviewInfo } from "./schemas/preview.js";
import type {
  PutWorkspaceRequest,
  WorkspaceCheckpoint,
  WorkspaceRevision,
} from "./schemas/workspace.js";

/** A stream of raw archive bytes (`putWorkspace` / `getWorkspace`). */
export type ArchiveStream = ReadableStream<Uint8Array>;

/**
 * SPEC.md §6. The only ambient methods; everything else requires a live
 * capability.
 */
export interface Bootstrap {
  authenticate(grant: string): Promise<SandboxControl>;
}

/**
 * SPEC.md §6. `restore` lives here, behind `authenticate` [R1-1]: a sturdy
 * ref alone is necessary but not sufficient — the restored target's stored
 * `owner_id` must equal the authenticated principal, and every restore
 * failure returns the single error `invalid-reference`.
 */
export interface SandboxControl {
  create(req: CreateSandboxRequest): Promise<CreatedSandbox>;
  restore(ref: string): Promise<RestoredTarget>;
  /** Static object; see §6.4. */
  capabilities(): Promise<BackendCapabilities>;
}

export interface CreatedSandbox {
  session: SandboxSession;
  sessionRef: string;
  info: SandboxInfo;
}

export interface CreatedCommand {
  command: Command;
  commandRef: string;
  info: CommandInfo;
}

/** SPEC.md §6: discriminated, because refs are opaque to callers. */
export type RestoredTarget =
  | { kind: "session"; session: SandboxSession; info: SandboxInfo }
  | { kind: "command"; command: Command; info: CommandInfo };

/** SPEC.md §6. */
export interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  startCommand(req: ExecRequest): Promise<CreatedCommand>;
  /** @deprecated Use `startCommand`; retained during the PoC transition. */
  exec(req: ExecRequest): Promise<CreatedCommand>;
  /** Must belong to THIS session [R1-2]. */
  command(commandId: string): Promise<Command>;
  putWorkspace(
    req: PutWorkspaceRequest,
    archive: ArchiveStream,
  ): Promise<WorkspaceRevision>;
  getWorkspace(): Promise<ArchiveStream>;
  checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint>;
  restoreWorkspaceCheckpoint(
    operationId: string,
    checkpointId: string,
  ): Promise<WorkspaceRevision>;
  preview(): Promise<PreviewInfo>;
  stop(operationId: string): Promise<void>;
  start(operationId: string): Promise<void>;
  destroy(req: DestroySandboxRequest): Promise<DestroyResult>;
}

/** SPEC.md §6. */
export interface Command {
  inspect(): Promise<CommandInfo>;
  /** Wait until the command reaches a terminal state. */
  wait(): Promise<CommandInfo>;
  events(opts: CommandEventsOptions): Promise<ReadableStream<CommandEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}

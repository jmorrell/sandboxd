/**
 * The public capability interfaces.
 *
 * These are pure TypeScript shapes. Concrete daemon targets extend
 * `RpcTarget`, and every
 * pass-by-value input crossing these boundaries is validated with the zod
 * schema of the same name before use.
 *
 * `ReadableStream` is used as a *type only*; nothing in this package touches
 * a stream at runtime (see the `lib` note in tsconfig.json).
 */

import type { BackendCapabilities } from "./capabilities.js";
import type {
  CommandOutput,
  CommandOutputEvent,
  CommandInfo,
  ExecRequest,
} from "./schemas/command.js";
import type {
  CreateSandboxRequest,
  DestroySandboxRequest,
  DestroyResult,
  SandboxInfo,
  SandboxSummary,
  ListSandboxesRequest,
  UpdateSandboxMetadataRequest,
} from "./schemas/sandbox.js";
import type { ExposedPort } from "./schemas/preview.js";
import type {
  PutWorkspaceRequest,
  WorkspaceCheckpoint,
  WorkspaceRevision,
} from "./schemas/workspace.js";
import type { FileReadRequest, FileWriteRequest } from "./schemas/files.js";

/** A stream of raw archive bytes (`putWorkspace` / `getWorkspace`). */
export type ArchiveStream = ReadableStream<Uint8Array>;

/** The only ambient capability; everything else requires authentication. */
export interface Bootstrap {
  authenticate(grant: string): Promise<SandboxControl>;
}

/**
 * `restore` lives behind `authenticate`: a sturdy
 * ref alone is necessary but not sufficient — the restored target's stored
 * `owner_id` must equal the authenticated principal, and every restore
 * failure returns the single error `invalid-reference`.
 */
export interface SandboxControl {
  create(req: CreateSandboxRequest): Promise<CreatedSandbox>;
  listSandboxes(req?: ListSandboxesRequest): Promise<SandboxSummary[]>;
  open(sessionId: string): Promise<OpenedSandbox>;
  restore(ref: string): Promise<RestoredTarget>;
  /** Static capability description validated when the daemon starts. */
  capabilities(): Promise<BackendCapabilities>;
}

export interface OpenedSandbox {
  session: SandboxSession;
  info: SandboxInfo;
}

export interface CreatedSandbox {
  session: SandboxSession;
  sessionRef: string;
  info: SandboxInfo;
}

export interface StartedCommand {
  command: Command;
  commandRef: string;
  info: CommandInfo;
}

/** Discriminated because refs are opaque to callers. */
export type RestoredTarget =
  | { kind: "session"; session: SandboxSession; info: SandboxInfo }
  | { kind: "command"; command: Command; info: CommandInfo };

export interface SandboxSession {
  inspect(): Promise<SandboxInfo>;
  updateMetadata(req: UpdateSandboxMetadataRequest): Promise<SandboxInfo>;
  startCommand(req: ExecRequest): Promise<StartedCommand>;
  listCommands(): Promise<CommandInfo[]>;
  /** The command must belong to this session. */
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
  readFile(req: FileReadRequest): Promise<Uint8Array>;
  writeFile(req: FileWriteRequest): Promise<void>;
  exposedPort(guestPort: 8787): Promise<ExposedPort>;
  stop(operationId: string): Promise<SandboxInfo>;
  start(operationId: string): Promise<SandboxInfo>;
  destroy(req: DestroySandboxRequest): Promise<DestroyResult>;
}

export interface Command {
  inspect(): Promise<CommandInfo>;
  /** Wait until the command reaches a terminal state. */
  wait(): Promise<CommandInfo>;
  readOutput(req?: { maxBytes?: number }): Promise<CommandOutput>;
  followOutput(): Promise<ReadableStream<CommandOutputEvent>>;
  cancel(operationId: string): Promise<CommandInfo>;
}

/**
 * `@sandboxd/client` — the typed client library. SPEC.md §5, §6, §6.2.
 *
 * §5: "`packages/client` (test CLI "sbx"): thin protocol consumer". Thin is
 * the design goal: this package holds no policy, no journal knowledge and no
 * authority of its own — it opens a WebSocket, hands over a grant, and returns
 * typed stubs.
 *
 * ## The wire-error convention
 *
 * Every failure arrives as an `Error` whose `message` is
 * `JSON.stringify(SandboxdError)`. That convention is defined and validated in
 * `@sandboxd/protocol`, which both ends import — a message that is not a valid
 * protocol error is a protocol violation, never coerced into a
 * plausible-looking code.
 *
 * ## Typed surface
 *
 * The interfaces below mirror *what the daemon actually serves today*, not the
 * full §6 surface: `preview` lands with the preview slice. Typing it now would let
 * a caller compile against a method that is guaranteed to fail at runtime,
 * which is the "approximated with weaker semantics" failure §3.1 [TL-1] warns
 * about. `capabilities()` is how a caller discovers the difference (§6.4).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";

import type {
  BackendCapabilities,
  ArchiveStream,
  CommandOutput,
  CommandOutputEvent,
  CommandInfo,
  CreateSandboxRequest,
  DestroyResult,
  DestroySandboxRequest,
  ExecRequest,
  PutWorkspaceRequest,
  ExposedPort,
  SandboxInfo,
  WorkspaceRevision,
  WorkspaceCheckpoint,
  SandboxdError,
} from "@sandboxd/protocol";
import {
  BackendCapabilitiesSchema,
  PROTOCOL_VERSION,
  decodeWireError,
} from "@sandboxd/protocol";
import { newWebSocketRpcSession } from "capnweb";

// --------------------------------------------------------------------------
// The served surface
// --------------------------------------------------------------------------

export interface ClientCommand {
  inspect(): Promise<CommandInfo>;
  /** Wait until the command reaches a terminal state. */
  wait(): Promise<CommandInfo>;
  readOutput(request?: { maxBytes?: number }): Promise<CommandOutput>;
  followOutput(): Promise<ReadableStream<CommandOutputEvent>>;
  /** §6, §9.4. §8.7 makes this a write, so a stale ref is `fenced`. */
  cancel(operationId: string): Promise<CommandInfo>;
}

export interface ClientStartedCommand {
  command: ClientCommand;
  commandRef: string;
  info: CommandInfo;
}

export interface ClientSession {
  inspect(): Promise<SandboxInfo>;
  /** Start a managed command and return its handle after launch. */
  startCommand(request: ExecRequest): Promise<ClientStartedCommand>;
  listCommands(): Promise<CommandInfo[]>;
  stop(operationId: string): Promise<SandboxInfo>;
  start(operationId: string): Promise<SandboxInfo>;
  destroy(request: DestroySandboxRequest): Promise<DestroyResult>;
  command(commandId: string): Promise<ClientCommand>;
  putWorkspace(request: PutWorkspaceRequest, archive: ArchiveStream): Promise<WorkspaceRevision>;
  getWorkspace(): Promise<ArchiveStream>;
  checkpointWorkspace(operationId: string): Promise<WorkspaceCheckpoint>;
  restoreWorkspaceCheckpoint(operationId: string, checkpointId: string): Promise<WorkspaceRevision>;
  exposedPort(guestPort: 8787): Promise<ExposedPort>;
}

export interface ClientCreatedSandbox {
  session: ClientSession;
  sessionRef: string;
  info: SandboxInfo;
}

export type ClientRestoredTarget =
  | { kind: "session"; session: ClientSession; info: SandboxInfo }
  | { kind: "command"; command: ClientCommand; info: CommandInfo };

export interface ClientControl {
  create(request: CreateSandboxRequest): Promise<ClientCreatedSandbox>;
  restore(ref: string): Promise<ClientRestoredTarget>;
  capabilities(): Promise<BackendCapabilities>;
}

export interface ClientBootstrap {
  authenticate(grant: string): Promise<ClientControl>;
}

// --------------------------------------------------------------------------
// Errors
// --------------------------------------------------------------------------

/** A failure the daemon described with a protocol error (§6.1). */
export class SandboxdClientError extends Error {
  readonly wire: SandboxdError;

  constructor(wire: SandboxdError) {
    super(wire.message);
    this.name = "SandboxdClientError";
    this.wire = wire;
  }

  get code(): SandboxdError["code"] {
    return this.wire.code;
  }
}

/**
 * The protocol error behind a thrown value, or `null` if it is not one.
 *
 * The decoding lives in `@sandboxd/protocol` (see its error module's
 * wire-encoding section): the convention is part of the wire contract, so
 * having a second implementation here would be a way for the two ends to
 * disagree.
 */
export function asSandboxdError<T>(thrown: T): SandboxdError | null {
  if (thrown instanceof SandboxdClientError) return thrown.wire;
  return decodeWireError(thrown);
}

export { decodeWireError };

/**
 * Re-throw a caught RPC failure as a typed error. Anything that is not a
 * protocol error is left alone — silently relabelling it would hide a genuine
 * transport or client bug.
 */
export function rethrowTyped<T>(thrown: T): never {
  const wire = asSandboxdError(thrown);
  if (wire !== null) throw new SandboxdClientError(wire);
  throw thrown;
}

/** Run a call, converting protocol failures into {@link SandboxdClientError}. */
export async function typed<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (thrown) {
    rethrowTyped(thrown);
  }
}

// --------------------------------------------------------------------------
// Grant discovery (§12)
// --------------------------------------------------------------------------

export const GRANT_ENV_VAR = "SANDBOXD_GRANT";
export const STATE_ROOT_ENV_VAR = "SANDBOXD_STATE_ROOT";

export function defaultStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[STATE_ROOT_ENV_VAR];
  return configured === undefined ? `${env["HOME"] ?? "."}/.local/state/sandboxd` : configured;
}

export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultStateRoot(env), "rpc.sock");
}

/**
 * §12: the grant lives in `<stateRoot>/dev-grant` (0600). The environment
 * variable wins so a test or a script can point at another daemon without
 * touching the filesystem.
 */
export function readGrant(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[GRANT_ENV_VAR];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return readFileSync(join(defaultStateRoot(env), "dev-grant"), "utf8").trim();
}

// --------------------------------------------------------------------------
// Connection
// --------------------------------------------------------------------------

export interface ConnectOptions {
  /** Unix socket path (the §6.2 default listener). */
  readonly socketPath?: string;
  /** Or an explicit URL, e.g. `ws://127.0.0.1:7411` for §6.2's TCP mode. */
  readonly url?: string;
}

export interface SandboxdConnection {
  readonly url: string;
  /** The ambient bootstrap capability — `authenticate` and nothing else (§6). */
  readonly bootstrap: ClientBootstrap;
  authenticate(grant: string): Promise<ClientControl>;
  /** Fetch capabilities and reject an unrecognized protocol version (§6). */
  capabilities(control: ClientControl): Promise<BackendCapabilities>;
  close(): void;
}

/** `ws` speaks `ws+unix:<path>:/` for Unix-socket listeners. */
export function unixSocketUrl(socketPath: string): string {
  return `ws+unix:${socketPath}:/`;
}

export function connect(options: ConnectOptions = {}): SandboxdConnection {
  const url =
    options.url ?? unixSocketUrl(options.socketPath ?? defaultSocketPath());
  // `ws`'s WebSocket implements the browser-style surface Cap'n Web needs
  // (send/close/addEventListener); the cast bridges the two type packages,
  // not two behaviours.
  const socket = new NodeWebSocket(url);
  const rpcSocket = Object.assign(socket, {
    dispatchEvent: (_event: Event): boolean => true,
  });
  const bootstrap = newWebSocketRpcSession<ClientBootstrap>(
    rpcSocket,
  );
  const clientBootstrap = bootstrap as ClientBootstrap;

  return {
    url,
    bootstrap: clientBootstrap,
    authenticate: (grant: string) =>
      typed(async () => (await bootstrap.authenticate(grant)) as ClientControl),
    capabilities: (control: ClientControl) =>
      typed(async () => {
        const raw = await control.capabilities();
        const parsed = BackendCapabilitiesSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error("daemon returned malformed capabilities");
        }
        // §6 key rules: "clients reject an unrecognized `protocolVersion`".
        if (parsed.data.protocolVersion !== PROTOCOL_VERSION) {
          throw new Error(
            `unsupported protocolVersion ${String(parsed.data.protocolVersion)}; this client speaks ${PROTOCOL_VERSION}`,
          );
        }
        return parsed.data;
      }),
    close: () => {
      try {
        bootstrap[Symbol.dispose]?.();
      } catch {
        /* already disposed */
      }
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    },
  };
}

/**
 * `@sandboxd/client` is a thin protocol consumer. It holds no policy, journal
 * knowledge, or authority of its own: it opens a WebSocket, authenticates with
 * a grant, and returns typed capability stubs.
 *
 * ## The wire-error convention
 *
 * Every failure arrives as an `Error` whose `message` is
 * `JSON.stringify(SandboxdError)`. That convention is defined and validated in
 * `@sandboxd/protocol`, which both ends import — a message that is not a valid
 * protocol error is a protocol violation, never coerced into a
 * plausible-looking code.
 *
 * The interfaces below mirror what the daemon currently serves.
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
  SandboxSummary,
  ListSandboxesRequest,
  UpdateSandboxMetadataRequest,
  WorkspaceRevision,
  WorkspaceCheckpoint,
  SandboxdError,
  FileReadRequest,
  FileWriteRequest,
} from "@sandboxd/protocol";
import {
  BackendCapabilitiesSchema,
  PROTOCOL_VERSION,
  decodeWireError,
} from "@sandboxd/protocol";
import { RpcSession, type RpcStub } from "capnweb";

// --------------------------------------------------------------------------
// The served surface
// --------------------------------------------------------------------------

export interface ClientCommand {
  inspect(): Promise<CommandInfo>;
  /** Wait until the command reaches a terminal state. */
  wait(): Promise<CommandInfo>;
  readOutput(request?: { maxBytes?: number }): Promise<CommandOutput>;
  followOutput(): Promise<ReadableStream<CommandOutputEvent>>;
  /** Cancellation is a write, so a stale ref is fenced. */
  cancel(operationId: string): Promise<CommandInfo>;
}

export interface ClientStartedCommand {
  command: ClientCommand;
  commandRef: string;
  info: CommandInfo;
}

export interface ClientSession {
  inspect(): Promise<SandboxInfo>;
  updateMetadata(request: UpdateSandboxMetadataRequest): Promise<SandboxInfo>;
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
  readFile(request: FileReadRequest): Promise<Uint8Array>;
  writeFile(request: FileWriteRequest): Promise<void>;
  exposedPort(guestPort: 8787): Promise<ExposedPort>;
}

export interface ClientCreatedSandbox {
  session: ClientSession;
  sessionRef: string;
  info: SandboxInfo;
}

export interface ClientOpenedSandbox {
  session: ClientSession;
  info: SandboxInfo;
}

export type ClientRestoredTarget =
  | { kind: "session"; session: ClientSession; info: SandboxInfo }
  | { kind: "command"; command: ClientCommand; info: CommandInfo };

export interface ClientControl {
  create(request: CreateSandboxRequest): Promise<ClientCreatedSandbox>;
  listSandboxes(request?: ListSandboxesRequest): Promise<SandboxSummary[]>;
  open(sessionId: string): Promise<ClientOpenedSandbox>;
  restore(ref: string): Promise<ClientRestoredTarget>;
  capabilities(): Promise<BackendCapabilities>;
}

export interface ClientBootstrap {
  authenticate(grant: string): Promise<ClientControl>;
}

// --------------------------------------------------------------------------
// Errors
// --------------------------------------------------------------------------

/** A failure the daemon described with a protocol error. */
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
// Grant discovery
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
 * The grant lives in `<stateRoot>/dev-grant` with mode `0600`. The environment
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
  /** Unix socket path. */
  readonly socketPath?: string;
  /** Or an explicit URL, e.g. `ws://127.0.0.1:7411` for TCP mode. */
  readonly url?: string;
}

export interface SandboxdConnection {
  readonly url: string;
  /** The ambient bootstrap capability — `authenticate` and nothing else. */
  readonly bootstrap: ClientBootstrap;
  authenticate(grant: string): Promise<ClientControl>;
  /** Fetch capabilities and reject an unrecognized protocol version. */
  capabilities(control: ClientControl): Promise<BackendCapabilities>;
  close(): void;
}

type RemoteBootstrap = RpcStub<ClientBootstrap>;
type RemoteControl = Awaited<ReturnType<RemoteBootstrap["authenticate"]>>;
type RemoteCreatedSandbox = Awaited<ReturnType<RemoteControl["create"]>>;
type RemoteSession = RemoteCreatedSandbox["session"];
type RemoteStartedCommand = Awaited<ReturnType<RemoteSession["startCommand"]>>;
type RemoteCommand = RemoteStartedCommand["command"];

function wrapCommand(remote: RemoteCommand): ClientCommand {
  return {
    inspect: async () => remote.inspect(),
    wait: async () => remote.wait(),
    readOutput: async (request) => remote.readOutput(request),
    followOutput: async () => {
      const source = await remote.followOutput();
      if (!(source instanceof ReadableStream)) {
        throw new Error("daemon returned a malformed command output stream");
      }
      return source;
    },
    cancel: async (operationId) => remote.cancel(operationId),
  };
}

function wrapSession(remote: RemoteSession): ClientSession {
  return {
    inspect: async () => remote.inspect(),
    updateMetadata: async (request) => remote.updateMetadata(request),
    startCommand: async (request) => {
      const started = await remote.startCommand(request);
      return {
        command: wrapCommand(started.command),
        commandRef: started.commandRef,
        info: started.info,
      };
    },
    listCommands: async () => remote.listCommands(),
    stop: async (operationId) => remote.stop(operationId),
    start: async (operationId) => remote.start(operationId),
    destroy: async (request) => remote.destroy(request),
    command: async (commandId) => wrapCommand(await remote.command(commandId)),
    putWorkspace: async (request, archive) => remote.putWorkspace(request, archive),
    getWorkspace: async () => remote.getWorkspace(),
    checkpointWorkspace: async (operationId) => remote.checkpointWorkspace(operationId),
    restoreWorkspaceCheckpoint: async (operationId, checkpointId) =>
      remote.restoreWorkspaceCheckpoint(operationId, checkpointId),
    readFile: async (request) => remote.readFile(request),
    writeFile: async (request) => remote.writeFile(request),
    exposedPort: async (guestPort) => remote.exposedPort(guestPort),
  };
}

function wrapControl(remote: RemoteControl): ClientControl {
  return {
    create: async (request) => {
      const created = await remote.create(request);
      return {
        session: wrapSession(created.session),
        sessionRef: created.sessionRef,
        info: created.info,
      };
    },
    listSandboxes: async (request) => remote.listSandboxes(request),
    open: async (sessionId) => {
      const opened = await remote.open(sessionId);
      return { session: wrapSession(opened.session), info: opened.info };
    },
    restore: async (ref) => {
      const target = await remote.restore(ref);
      return target.kind === "session"
        ? { kind: "session", session: wrapSession(target.session), info: target.info }
        : { kind: "command", command: wrapCommand(target.command), info: target.info };
    },
    capabilities: async () => remote.capabilities(),
  };
}

class NodeWebSocketTransport {
  readonly encodingLevel = "string" as const;
  readonly #socket: NodeWebSocket;
  readonly #queue: string[] = [];
  readonly #sendQueue: string[] = [];
  #waiting: { resolve: (message: string) => void; reject: (error: Error) => void } | undefined;
  #error: Error | undefined;

  constructor(socket: NodeWebSocket) {
    this.#socket = socket;
    socket.on("open", () => this.#flushSends());
    socket.on("message", (data) => this.#receive(data.toString()));
    socket.on("error", (error) => this.#fail(error));
    socket.on("close", (code, reason) =>
      this.#fail(new Error(`Peer closed WebSocket: ${code} ${reason.toString()}`)),
    );
  }

  send(message: string): void {
    if (this.#socket.readyState === NodeWebSocket.CONNECTING) {
      this.#sendQueue.push(message);
      return;
    }
    try {
      this.#socket.send(message);
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  receive(): Promise<string> {
    const message = this.#queue.shift();
    if (message !== undefined) return Promise.resolve(message);
    if (this.#error !== undefined) return Promise.reject(this.#error);
    return new Promise<string>((resolve, reject) => {
      this.#waiting = { resolve, reject };
    });
  }

  abort(reason: Error | string): void {
    const message = reason instanceof Error ? reason.message : reason;
    try {
      this.#socket.close(3000, message.slice(0, 123));
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
    }
    this.#fail(reason instanceof Error ? reason : new Error(reason));
  }

  #receive(message: string): void {
    if (this.#error !== undefined) return;
    if (this.#waiting === undefined) {
      this.#queue.push(message);
      return;
    }
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting.resolve(message);
  }

  #flushSends(): void {
    while (this.#sendQueue.length > 0 && this.#error === undefined) {
      const message = this.#sendQueue.shift();
      if (message === undefined) return;
      this.send(message);
    }
  }

  #fail(error: Error): void {
    if (this.#error !== undefined) return;
    this.#error = error;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.reject(error);
  }
}

/** `ws` speaks `ws+unix:<path>:/` for Unix-socket listeners. */
export function unixSocketUrl(socketPath: string): string {
  return `ws+unix:${socketPath}:/`;
}

export function connect(options: ConnectOptions = {}): SandboxdConnection {
  const url =
    options.url ?? unixSocketUrl(options.socketPath ?? defaultSocketPath());
  const socket = new NodeWebSocket(url);
  const transport = new NodeWebSocketTransport(socket);
  const session = new RpcSession<ClientBootstrap>(transport);
  const bootstrap = session.getRemoteMain();
  const clientBootstrap: ClientBootstrap = {
    authenticate: (grant: string) =>
      typed(async () => wrapControl(await bootstrap.authenticate(grant))),
  };

  return {
    url,
    bootstrap: clientBootstrap,
    authenticate: clientBootstrap.authenticate,
    capabilities: (control: ClientControl) =>
      typed(async () => {
        const raw = await control.capabilities();
        const parsed = BackendCapabilitiesSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error("daemon returned malformed capabilities");
        }
        // A client must not guess at the semantics of an unknown version.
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

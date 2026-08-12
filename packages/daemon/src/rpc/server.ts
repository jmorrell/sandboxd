/**
 * The RPC listener. SPEC.md §6.2 [R1-7, R1-8], §12.
 *
 * "Default listener: **Unix socket** `~/.local/state/sandboxd/rpc.sock` in a
 * `0700` directory (Node `http.Server` + `ws` on the socket). Optional TCP
 * mode binds `127.0.0.1:7411` only — non-loopback addresses are a startup
 * error — and rejects any WebSocket upgrade or request bearing an `Origin`
 * header (no browser clients).
 *
 * Limits: <= 16 concurrent connections, <= 32 in-flight calls per connection,
 * <= 1 MiB per RPC message (workspace streams excluded, bounded separately),
 * <= 8 concurrent workspace/checkpoint transfers globally, per-connection
 * `authenticate` failures rate-limited (5, then 30 s lockout)."
 *
 * ## What is enforced where
 *
 * | §6.2 limit | Enforced by |
 * |---|---|
 * | <= 1 MiB per message | `ws` `maxPayload` **and** Cap'n Web `limits.maxMessageSize` |
 * | <= 16 connections | this module, at upgrade time |
 * | Origin rejection, loopback-only TCP | this module, at upgrade/request time |
 * | 5 auth failures then 30 s | `AuthRateLimiter`, one per connection |
 * | <= 32 in-flight calls per connection | `CallLimiter`, one per connection, enforced in `guard()` |
 * | <= 8 concurrent transfers | deferred with the transfer path (step 6) |
 *
 * The in-flight bound counts calls whose method body is **executing**: `guard()`
 * claims a slot before the body runs and releases it in a `finally`, and the
 * excess is refused with `limit-exceeded` (`details.limit`) without the body
 * ever running. It deliberately does not count frames a peer has pipelined
 * but that Cap'n Web has not yet dispatched — that queue is internal to the
 * library — and it does not need to: the 1 MiB message cap bounds how much a
 * peer can pipeline at once, while the resource actually at stake (concurrent
 * daemon work, each unit of which may hold a session mutex, a SQLite
 * transaction or a backend call) is exactly what is counted.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import { WebSocketServer } from "ws";
import type { WebSocket as NodeWebSocket } from "ws";

import { MIB } from "@sandboxd/protocol";
import { RpcSession, WebSocketTransport } from "capnweb";

import type { Clock } from "../clock.js";
import { STATE_FILE_MODE, STATE_ROOT_MODE } from "../journal/db.js";
import { RpcSessionTelemetry } from "../telemetry/index.js";
import { CallLimiter, MAX_IN_FLIGHT_CALLS } from "./call-limiter.js";
import type { RpcContext, RpcConnectionState } from "./targets.js";
import { AuthRateLimiter, BootstrapTarget } from "./targets.js";
import { sanitizeOutgoingError } from "./wire-errors.js";

/** §6.2: "<= 16 concurrent connections". */
export const MAX_CONNECTIONS = 16;

/** §6.2: "<= 1 MiB per RPC message". */
export const MAX_MESSAGE_BYTES = 1 * MIB;

/** §6.2: the optional TCP mode binds this port on loopback only. */
export const TCP_PORT = 7411;
export const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1"];

/** WebSocket close codes used for policy rejections (1008 = policy violation). */
const CLOSE_POLICY_VIOLATION = 1008;

export type RpcListen =
  | { readonly kind: "unix"; readonly socketPath: string }
  | { readonly kind: "tcp"; readonly host?: string; readonly port?: number };

export interface RpcServerOptions {
  readonly context: RpcContext;
  readonly clock: Clock;
  readonly listen: RpcListen;
  readonly maxConnections?: number;
  readonly maxMessageBytes?: number;
  readonly maxInFlightCalls?: number;
}

export interface RpcServerHandle {
  /** Where the server actually bound: a socket path or a `host:port`. */
  readonly address: string;
  readonly listen: RpcListen;
  connectionCount(): number;
  inFlightCallCount(): number;
  close(): Promise<void>;
}

/** Startup errors are plain `Error`s: nothing is on the wire yet (§6.1). */
class RpcStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcStartupError";
  }
}

/**
 * §6.2: "non-loopback addresses are a startup error". Checked before any
 * socket exists, so a misconfigured daemon never listens at all rather than
 * listening and hoping nothing connects.
 */
export function assertLoopbackHost(host: string): void {
  if (!LOOPBACK_HOSTS.includes(host)) {
    throw new RpcStartupError(
      `TCP mode may bind loopback only (${LOOPBACK_HOSTS.join(", ")}); refusing ${host}`,
    );
  }
}

/**
 * §6.2: "rejects any WebSocket upgrade or request bearing an `Origin` header
 * (no browser clients)".
 *
 * Applied in **both** transport modes. §6.2 attaches the rule to the TCP
 * paragraph, but an `Origin` header means a browser is driving the request and
 * no browser can reach a Unix socket legitimately, so refusing it everywhere
 * costs nothing and removes a mode-dependent security property. Flagged.
 */
function hasOrigin(request: IncomingMessage): boolean {
  return request.headers.origin !== undefined;
}

export async function startRpcServer(options: RpcServerOptions): Promise<RpcServerHandle> {
  const maxConnections = options.maxConnections ?? MAX_CONNECTIONS;
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;

  if (options.listen.kind === "tcp") {
    assertLoopbackHost(options.listen.host ?? LOOPBACK_HOSTS[0]!);
  }

  const httpServer = createServer((request, response) => {
    // A plain HTTP request is never part of the protocol (§6.2: WebSocket
    // only, and HTTP batch is cut per §4).
    response.writeHead(hasOrigin(request) ? 403 : 426, { connection: "close" });
    response.end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes });
  const sockets = new Set<NodeWebSocket>();
  const callLimiters = new Map<NodeWebSocket, CallLimiter>();

  httpServer.on("upgrade", (request, socket: Socket, head) => {
    if (hasOrigin(request)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    if (sockets.size >= maxConnections) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (socket: NodeWebSocket) => {
    if (sockets.size >= maxConnections) {
      socket.close(CLOSE_POLICY_VIOLATION, "too many connections");
      return;
    }
    sockets.add(socket);

    // §6.2 state that belongs to this connection and no other.
    const connection: RpcConnectionState = {
      auth: new AuthRateLimiter(options.clock),
      calls: new CallLimiter(options.maxInFlightCalls ?? MAX_IN_FLIGHT_CALLS),
      telemetry: new RpcSessionTelemetry(options.listen.kind, options.clock),
    };
    callLimiters.set(socket, connection.calls);
    const closeTelemetry = (): void => {
      sockets.delete(socket);
      callLimiters.delete(socket);
      connection.telemetry.end({
        inFlight: connection.calls.inFlight,
        peak: connection.calls.peak,
        rejected: connection.calls.rejected,
      });
    };
    socket.on("close", closeTelemetry);
    // A `maxPayload` violation surfaces here; ws closes the socket itself, so
    // an oversized message costs the offending connection and nothing else.
    socket.on("error", closeTelemetry);
    // `WebSocketTransport` wants a browser-style WebSocket; ws's implements
    // that surface (send/close/addEventListener), which is why no adapter is
    // needed here.
    new RpcSession(
      new WebSocketTransport(toCapnWebSocket(socket)),
      new BootstrapTarget(options.context, connection),
      {
        limits: { maxMessageSize: maxMessageBytes },
        // §6.1's single gate: applied to every error Cap'n Web serializes,
        // including ones no method body produced.
        onSendError: sanitizeOutgoingError,
      },
    );
  });

  const address = await listen(httpServer, options.listen);

  return {
    address,
    listen: options.listen,
    connectionCount: () => sockets.size,
    inFlightCallCount: () => [...callLimiters.values()].reduce(
      (total, limiter) => total + limiter.inFlight,
      0,
    ),
    close: async () => {
      for (const socket of sockets) {
        try {
          socket.close(1001, "daemon shutting down");
        } catch {
          /* already gone */
        }
      }
      sockets.clear();
      callLimiters.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (options.listen.kind === "unix") removeSocketFile(options.listen.socketPath);
    },
  };
}

/** `ws` implements the browser WebSocket surface Cap'n Web consumes. Its
 * typings omit only `dispatchEvent`, which Cap'n Web does not call. */
function toCapnWebSocket(socket: NodeWebSocket): WebSocket {
  return Object.assign(socket, { dispatchEvent: (_event: Event): boolean => true }) as WebSocket;
}

function rejectUpgrade(socket: Socket, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

async function listen(server: Server, target: RpcListen): Promise<string> {
  if (target.kind === "unix") {
    prepareSocketPath(target.socketPath);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(target.socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    // §8.1 [R1-11]: files in the state root are 0600. The 0700 directory
    // already excludes other users; tightening the socket too means a
    // mis-moded state root does not silently widen the listener.
    try {
      chmodSync(target.socketPath, STATE_FILE_MODE);
    } catch {
      /* not all platforms honour chmod on a socket */
    }
    return target.socketPath;
  }

  const host = target.host ?? LOOPBACK_HOSTS[0]!;
  const port = target.port ?? TCP_PORT;
  assertLoopbackHost(host);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const bound = server.address();
  const actualPort = bound !== null && bound !== "" && bound instanceof Object && Object.hasOwn(bound, "port")
    ? (bound as { port: number }).port
    : port;
  return `${host}:${actualPort}`;
}

/**
 * §6.2/§8.1: the socket lives in a `0700` directory. A stale socket file from
 * a crashed daemon is removed first.
 *
 * **Single-daemon assumption (§8.1: "single daemon writer").** Unlinking a
 * stale socket would steal the listener from a *live* second daemon, so this
 * is safe only because one daemon owns the state root. The journal is the real
 * interlock: a second daemon would have to open the same SQLite file, and
 * §8.1 already declares that unsupported. A `flock`-style guard file would
 * make the assumption enforceable rather than documented; noted as an open
 * item.
 */
function prepareSocketPath(socketPath: string): void {
  const directory = dirname(socketPath);
  mkdirSync(directory, { recursive: true, mode: STATE_ROOT_MODE });
  if (!existsSync(socketPath)) return;
  const stats = statSync(socketPath);
  if (!stats.isSocket()) {
    throw new RpcStartupError(`refusing to replace a non-socket at the RPC path`);
  }
  removeSocketFile(socketPath);
}

function removeSocketFile(socketPath: string): void {
  try {
    rmSync(socketPath, { force: true });
  } catch {
    /* best effort: the path may already be gone */
  }
}

/** The client-side URL for a Unix-socket listener (`ws` supports `ws+unix:`). */
export function unixSocketUrl(socketPath: string): string {
  return `ws+unix:${socketPath}:/`;
}

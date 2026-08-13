/**
 * End-to-end RPC fixture: a real daemon on a real Unix socket in a tempdir,
 * driven by the real `@sandboxd/client`.
 *
 * Nothing is stubbed between the two ends — the tests exercise `ws`, Cap'n
 * Web, the transport limits and the error-sanitization gate exactly as a client
 * would. That is deliberate: a transport tested against a mock proves nothing
 * about the transport.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxdConnection } from "@sandboxd/client";
import { connect } from "@sandboxd/client";

import { TestClock } from "../src/clock.js";
import type { DaemonConfig, DaemonConfigInit } from "../src/config.js";
import { createDaemonConfig } from "../src/config.js";
import { TestFaultInjector } from "../src/faults.js";
import type { Daemon } from "../src/main.js";
import { RPC_SOCKET_FILENAME, createDaemon } from "../src/main.js";
import type { RpcListen } from "../src/rpc/server.js";

export interface RpcHarnessOptions {
  readonly listen?: RpcListen;
  readonly hostTotalMb?: number;
  readonly ttlSecondsDefault?: number;
  readonly maxConnections?: number;
}

export interface RpcHarness {
  readonly stateRoot: string;
  readonly daemon: Daemon;
  readonly clock: TestClock;
  readonly faults: TestFaultInjector;
  readonly config: DaemonConfig;
  readonly grant: string;
  readonly socketPath: string;
  /** The URL a client should dial for this harness's listener. */
  readonly url: string;
  /** Open a client connection; every one is closed by {@link dispose}. */
  open(): SandboxdConnection;
  /** Model a daemon restart over the same persistent state root. */
  restart(): Promise<RpcHarness>;
  dispose(): Promise<void>;
}

async function build(
  options: RpcHarnessOptions,
  stateRoot: string,
  clock: TestClock,
  faults: TestFaultInjector,
): Promise<RpcHarness> {
  let configInit: DaemonConfigInit = {
    stateRoot,
    hostTotalMb: options.hostTotalMb ?? 16_384,
  };
  if (options.ttlSecondsDefault !== undefined) {
    configInit = { ...configInit, ttlSecondsDefault: options.ttlSecondsDefault };
  }
  const config = createDaemonConfig(configInit);

  let daemonOptions: Parameters<typeof createDaemon>[0] = {
    config,
    clock,
    faults,
    backendKind: "fake",
  };
  if (options.listen !== undefined) {
    daemonOptions = { ...daemonOptions, listen: options.listen };
  }
  const daemon = createDaemon(daemonOptions);
  await daemon.start();

  const socketPath = join(stateRoot, RPC_SOCKET_FILENAME);
  const listen = options.listen ?? { kind: "unix" as const, socketPath };
  const url =
    listen.kind === "unix"
      ? `ws+unix:${socketPath}:/`
      : `ws://${daemon.rpc?.address ?? "127.0.0.1:7411"}`;

  const connections: SandboxdConnection[] = [];
  let superseded = false;
  let disposed = false;

  const harness: RpcHarness = {
    stateRoot,
    daemon,
    clock,
    faults,
    config,
    grant: daemon.grant,
    socketPath,
    url,
    open(): SandboxdConnection {
      const connection = connect({ url });
      connections.push(connection);
      return connection;
    },
    async restart(): Promise<RpcHarness> {
      superseded = true;
      for (const connection of connections) connection.close();
      connections.length = 0;
      await daemon.stop();
      return build(options, stateRoot, clock, faults);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const connection of connections) {
        try {
          connection.close();
        } catch {
          /* already closed */
        }
      }
      if (!superseded) await daemon.stop();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
  return harness;
}

export async function createRpcHarness(
  options: RpcHarnessOptions = {},
): Promise<RpcHarness> {
  const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-rpc-"));
  return build(options, stateRoot, new TestClock(), new TestFaultInjector());
}

/** A minimal valid `CreateSandboxRequest` for CLI/RPC tests. */
export function createRequest(operationId: string, preview = false) {
  return preview ? { operationId, exposePorts: [{ guest: 8787 as const }] } : { operationId };
}

/** Wait until `check` is true or the budget elapses (real time, not TestClock). */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

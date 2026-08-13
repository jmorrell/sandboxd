/**
 * RPC transport listeners, origin policy, and connection and message limits.
 */

import { existsSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import {
  MAX_CONNECTIONS,
  MAX_MESSAGE_BYTES,
  TCP_PORT,
  assertLoopbackHost,
  unixSocketUrl,
} from "../src/rpc/server.js";
import type { RpcHarness } from "./rpc-harness.js";
import { createRequest, createRpcHarness, waitFor } from "./rpc-harness.js";

let h: RpcHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** Open a raw ws connection (bypassing the client library) and await its fate. */
function rawConnect(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  const socket = new WebSocket(url, { headers });
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`unexpected-response ${res.statusCode ?? 0}`));
    });
  });
}

// --------------------------------------------------------------------------
// Unix socket (the default transport)
// --------------------------------------------------------------------------

describe("unix socket listener", () => {
  it("listens on <stateRoot>/rpc.sock inside a 0700 directory", async () => {
    h = await createRpcHarness();
    expect(h.daemon.rpc?.address).toBe(h.socketPath);
    expect(existsSync(h.socketPath)).toBe(true);
    expect(statSync(h.socketPath).isSocket()).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(h.stateRoot).mode & 0o777).toBe(0o700);
      // Files in the state root are owner-readable and owner-writable only.
      expect(statSync(h.socketPath).mode & 0o777).toBe(0o600);
    }
  });

  it("removes the socket on clean shutdown", async () => {
    const harness = await createRpcHarness();
    const socketPath = harness.socketPath;
    expect(existsSync(socketPath)).toBe(true);
    await harness.daemon.stop();
    expect(existsSync(socketPath)).toBe(false);
    await harness.dispose();
  });

  it("replaces a stale socket left by a crashed daemon", async () => {
    h = await createRpcHarness();
    const socketPath = h.socketPath;
    // Restarting over the same state root must succeed even though the file
    // is still present (a SIGKILLed daemon leaves it behind).
    h = await h.restart();
    expect(h.daemon.rpc?.address).toBe(socketPath);
    const connection = h.open();
    await expect(connection.authenticate(h.grant)).resolves.toBeDefined();
  });

  it("refuses an Origin-bearing upgrade even on the unix socket", async () => {
    h = await createRpcHarness();
    await expect(
      rawConnect(unixSocketUrl(h.socketPath), { origin: "https://evil.example" }),
    ).rejects.toThrow(/unexpected-response 403/u);
  });
});

// --------------------------------------------------------------------------
// TCP mode (optional)
// --------------------------------------------------------------------------

describe("tcp mode", () => {
  it("binds loopback only and refuses anything else at startup", () => {
    expect(() => assertLoopbackHost("127.0.0.1")).not.toThrow();
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com", ""]) {
      expect(() => assertLoopbackHost(host), host).toThrow(/loopback/u);
    }
  });

  it("fails to start when configured with a non-loopback address", async () => {
    await expect(
      createRpcHarness({ listen: { kind: "tcp", host: "0.0.0.0", port: 0 } }),
    ).rejects.toThrow(/loopback/u);
  });

  it("serves on 127.0.0.1 and rejects browser clients (Origin header)", async () => {
    h = await createRpcHarness({ listen: { kind: "tcp", host: "127.0.0.1", port: 0 } });
    expect(h.daemon.rpc?.address).toMatch(/^127\.0\.0\.1:\d+$/u);

    // A normal client works.
    const connection = h.open();
    await expect(connection.authenticate(h.grant)).resolves.toBeDefined();

    // A browser-shaped upgrade does not.
    await expect(rawConnect(h.url, { origin: "http://localhost:3000" })).rejects.toThrow(
      /unexpected-response 403/u,
    );
  });

  it("answers a plain HTTP request with 426, and 403 when it carries an Origin", async () => {
    h = await createRpcHarness({ listen: { kind: "tcp", host: "127.0.0.1", port: 0 } });
    const [host, port] = (h.daemon.rpc?.address ?? "").split(":");

    const status = async (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          { host, port: Number(port), path: "/", method: "GET", headers },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });

    expect(await status({})).toBe(426);
    expect(await status({ origin: "https://evil.example" })).toBe(403);
  });

  it("uses the fixed TCP port", () => {
    expect(TCP_PORT).toBe(7411);
  });
});

// --------------------------------------------------------------------------
// Connection and message limits
// --------------------------------------------------------------------------

describe("connection and message limits", () => {
  it("accepts 16 connections and refuses the 17th", async () => {
    h = await createRpcHarness();
    const url = unixSocketUrl(h.socketPath);
    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < MAX_CONNECTIONS; i += 1) {
        sockets.push(await rawConnect(url));
      }
      await waitFor(() => (h?.daemon.rpc?.connectionCount() ?? 0) === MAX_CONNECTIONS);

      await expect(rawConnect(url)).rejects.toThrow(/unexpected-response 503/u);

      // Freeing one slot lets a new connection in again.
      sockets.pop()?.close();
      await waitFor(() => (h?.daemon.rpc?.connectionCount() ?? 0) === MAX_CONNECTIONS - 1);
      sockets.push(await rawConnect(url));
    } finally {
      for (const socket of sockets) socket.close();
    }
  });

  it("caps a single message at 1 MiB and closes only the offending connection", async () => {
    h = await createRpcHarness();
    expect(MAX_MESSAGE_BYTES).toBe(1024 * 1024);

    const offender = await rawConnect(unixSocketUrl(h.socketPath));
    const closed = new Promise<number>((resolve) => {
      offender.once("close", (code) => resolve(code));
    });
    offender.send("x".repeat(MAX_MESSAGE_BYTES + 1024));
    const code = await closed;
    expect(code).toBeGreaterThanOrEqual(1002); // 1009 = message too big

    // The daemon is unharmed: a fresh connection still authenticates.
    const survivor = h.open();
    await expect(survivor.authenticate(h.grant)).resolves.toBeDefined();
    await waitFor(() => (h?.daemon.rpc?.connectionCount() ?? 0) >= 1);
  });

  it("keeps other connections alive when one is closed mid-session", async () => {
    h = await createRpcHarness();
    const first = h.open();
    const firstControl = await first.authenticate(h.grant);
    const created = await firstControl.create(createRequest("op-create"));

    const second = h.open();
    const secondControl = await second.authenticate(h.grant);

    first.close();

    // The second connection is unaffected and can still reach the sandbox.
    const restored = await secondControl.restore(created.sessionRef);
    expect(restored.kind).toBe("session");
  });
});

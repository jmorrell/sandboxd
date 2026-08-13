import type { PluginInput, ToolContext } from "@opencode-ai/plugin";
import type { ClientControl } from "@sandboxd/client";
import { describe, expect, it, vi } from "vitest";

import {
  SANDBOXD_CAPABILITIES_TOOL,
  createSandboxdPlugin,
  type SandboxdPluginDependencies,
} from "../src/plugin.js";

const CAPABILITIES = {
  protocolVersion: 1,
  backend: { id: "fake", version: "fake-test" },
  lifecycle: {
    persistentDisk: true,
    stopStart: true,
    memorySuspend: false,
    vmSnapshot: false,
    fork: false,
  },
  process: {
    exec: true,
    streamingOutput: true,
    outputReplay: true,
    stdin: false,
    signals: true,
    pty: false,
    survivesDaemonRestart: false,
  },
  ingress: {
    mode: "predeclared-loopback",
    http: true,
    websocket: true,
    rawTcp: true,
    authenticated: false,
    wakeOnRequest: false,
  },
  network: {
    guestEgress: "unrestricted",
    hostnameAllowlist: false,
    cidrAllowlist: false,
  },
  workspace: {
    archiveTransfer: true,
    checkpoint: true,
    maxTransferBytes: 1024,
    maxCheckpointBytes: 1024,
  },
  secrets: { injection: false },
  limits: {
    maxRetainedSandboxes: 20,
    maxRunningSandboxes: 2,
    maxCommandSeconds: 1800,
    maxConcurrentCommandsPerSandbox: 8,
  },
} as const;

function context(): ToolContext {
  return {
    sessionID: "session-test",
    messageID: "message-test",
    agent: "test",
    directory: "/project",
    worktree: "/project",
    abort: new AbortController().signal,
    metadata: vi.fn(),
    ask: vi.fn(),
  };
}

function dependencies(overrides: Partial<SandboxdPluginDependencies> = {}) {
  const close = vi.fn();
  const control: ClientControl = {
    create: vi.fn(),
    listSandboxes: vi.fn(),
    open: vi.fn(),
    restore: vi.fn(),
    capabilities: vi.fn(),
  };
  const authenticate = vi.fn(async () => control);
  const capabilities = vi.fn(async () => CAPABILITIES);
  const connect = vi.fn(() => ({ authenticate, capabilities, close }));
  const value: SandboxdPluginDependencies = {
    env: { SANDBOXD_GRANT: "secret-test", SANDBOXD_STATE_ROOT: "/state-test" },
    connect,
    readGrant: vi.fn(() => "secret-test"),
    defaultSocketPath: vi.fn(() => "/state-test/rpc.sock"),
    ...overrides,
  };
  return { value, connect, authenticate, capabilities, close };
}

describe("sandboxd OpenCode plugin", () => {
  it("registers one uniquely named tool", async () => {
    const fixture = dependencies();
    const hooks = await createSandboxdPlugin(fixture.value)({} as PluginInput);

    expect(Object.keys(hooks.tool ?? {})).toEqual([SANDBOXD_CAPABILITIES_TOOL]);
    expect(hooks.tool).not.toHaveProperty("bash");
  });

  it("connects, authenticates, reports capabilities, and closes", async () => {
    const fixture = dependencies();
    const hooks = await createSandboxdPlugin(fixture.value)({} as PluginInput);
    const registered = hooks.tool?.[SANDBOXD_CAPABILITIES_TOOL];
    if (registered === undefined) throw new Error("tool was not registered");

    const output = await registered.execute({}, context());

    expect(fixture.connect).toHaveBeenCalledWith({ socketPath: "/state-test/rpc.sock" });
    expect(fixture.authenticate).toHaveBeenCalledWith("secret-test");
    expect(JSON.parse(String(output))).toEqual(CAPABILITIES);
    expect(fixture.close).toHaveBeenCalledOnce();
  });

  it("uses an explicit URL and still closes after an authentication failure", async () => {
    const close = vi.fn();
    const connect = vi.fn(() => ({
      authenticate: vi.fn(async () => {
        throw new Error("authentication failed");
      }),
      capabilities: vi.fn(),
      close,
    }));
    const fixture = dependencies({
      env: { SANDBOXD_URL: "ws://127.0.0.1:7411", SANDBOXD_GRANT: "wrong" },
      connect,
    });
    const hooks = await createSandboxdPlugin(fixture.value)({} as PluginInput);
    const registered = hooks.tool?.[SANDBOXD_CAPABILITIES_TOOL];
    if (registered === undefined) throw new Error("tool was not registered");

    await expect(registered.execute({}, context())).rejects.toThrow("authentication failed");
    expect(connect).toHaveBeenCalledWith({ url: "ws://127.0.0.1:7411" });
    expect(close).toHaveBeenCalledOnce();
  });
});

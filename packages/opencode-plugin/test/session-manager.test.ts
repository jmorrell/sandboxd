import type { ClientControl, ClientSession } from "@sandboxd/client";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxInfo, SandboxSummary } from "@sandboxd/protocol";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { SandboxdPluginDependencies, SandboxdPluginConnection } from "../src/plugin.js";
import {
  SANDBOXD_MANAGED_BY,
  SANDBOXD_MANAGED_BY_TAG,
  SANDBOXD_PROJECT_TAG,
  SANDBOXD_SESSION_TAG,
  SandboxdSessionManager,
  archiveStream,
  tagsFor,
  type SandboxSessionContext,
} from "../src/session-manager.js";

const WORKTREE = mkdtempSync(join(tmpdir(), "sandboxd-opencode-manager-"));
mkdirSync(WORKTREE, { recursive: true });
writeFileSync(`${WORKTREE}/README.md`, "test\n");
const context: SandboxSessionContext = { projectId: "project-test", sessionId: "session-test", worktree: WORKTREE };

afterAll(() => rmSync(WORKTREE, { recursive: true, force: true }));

function info(state: SandboxInfo["state"] = "ready", workspaceGeneration = 1): SandboxInfo {
  return {
    sessionId: "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    displayName: "calm-shell-abcd",
    state,
    resources: { configured: { cpus: 1, memoryMb: 512, storageGb: 1 } },
    exposedPorts: [],
    createdAt: 1,
    expiresAt: 2,
    workspaceGeneration,
  };
}

function summary(state: SandboxSummary["state"] = "ready"): SandboxSummary {
  return {
    sessionId: "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    displayName: "calm-shell-abcd",
    description: "OpenCode sandbox",
    tags: tagsFor(context),
    state,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
  };
}

function fixture(options: {
  matches?: SandboxSummary[];
  state?: SandboxInfo["state"];
  workspaceGeneration?: number;
} = {}) {
  const session: ClientSession = {
    inspect: vi.fn(async () => info(options.state, options.workspaceGeneration)),
    updateMetadata: vi.fn(),
    startCommand: vi.fn(),
    listCommands: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(async () => info("ready")),
    destroy: vi.fn(async () => ({ finalCheckpoint: { skipped: "discarded" as const } })),
    command: vi.fn(),
    putWorkspace: vi.fn(),
    getWorkspace: vi.fn(),
    checkpointWorkspace: vi.fn(),
    restoreWorkspaceCheckpoint: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    exposedPort: vi.fn(),
  };
  const control: ClientControl = {
    create: vi.fn(async () => ({ session, sessionRef: "sr_ref", info: info("ready", 0) })),
    listSandboxes: vi.fn(async () => options.matches ?? []),
    open: vi.fn(async () => ({ session, info: info(options.state, options.workspaceGeneration) })),
    restore: vi.fn(),
    capabilities: vi.fn(),
  };
  const close = vi.fn();
  const connection: SandboxdPluginConnection = {
    authenticate: vi.fn(async () => control),
    capabilities: vi.fn(),
    close,
  };
  const dependencies: SandboxdPluginDependencies = {
    env: { SANDBOXD_GRANT: "grant" },
    connect: vi.fn(() => connection),
    readGrant: vi.fn(() => "grant"),
    defaultSocketPath: vi.fn(() => "/tmp/sandboxd.sock"),
  };
  return { control, session, connection, dependencies };
}

describe("SandboxdSessionManager", () => {
  it("streams workspace archives below the RPC frame limit", async () => {
    const bytes = new Uint8Array(600 * 1024);
    const chunks: Uint8Array[] = [];
    for await (const chunk of archiveStream(bytes)) chunks.push(chunk);
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([256 * 1024, 256 * 1024, 88 * 1024]);
  });

  it("uses the three durable tags and single-flights provisioning", async () => {
    const f = fixture();
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);
    const [first, second] = await Promise.all([manager.get(context), manager.get(context)]);

    expect(first.info.sessionId).toBe(second.info.sessionId);
    expect(f.control.listSandboxes).toHaveBeenCalledOnce();
    expect(f.control.create).toHaveBeenCalledOnce();
    expect(f.control.create).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("session-test"),
      ttlSeconds: 30 * 24 * 60 * 60,
      tags: {
        [SANDBOXD_MANAGED_BY_TAG]: SANDBOXD_MANAGED_BY,
        [SANDBOXD_PROJECT_TAG]: "project-test",
        [SANDBOXD_SESSION_TAG]: "session-test",
      },
    }));
    expect(f.session.putWorkspace).toHaveBeenCalledWith(expect.objectContaining({
      operationId: expect.stringContaining("opencode.workspace."),
      archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      compressedSizeBytes: expect.any(Number),
      expandedSizeBytes: 5,
      gzip: true,
    }), expect.any(ReadableStream));
  });

  it("reopens and starts a retained sandbox on every use", async () => {
    const f = fixture({ matches: [summary("stopped")], state: "stopped" });
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);

    await manager.get(context);
    await manager.get(context);

    expect(f.control.create).not.toHaveBeenCalled();
    expect(f.session.putWorkspace).not.toHaveBeenCalled();
    expect(f.control.open).toHaveBeenCalledTimes(2);
    expect(f.session.start).toHaveBeenCalledTimes(2);
  });

  it("retries materialization for an existing empty generation", async () => {
    const f = fixture({ matches: [summary()], workspaceGeneration: 0 });
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);
    await manager.get(context);
    expect(f.session.putWorkspace).toHaveBeenCalledOnce();
  });

  it("discovers an existing sandbox after manager restart from tags alone", async () => {
    const f = fixture({ matches: [summary()] });
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);

    await manager.get(context);

    expect(f.control.listSandboxes).toHaveBeenCalledWith({ tags: tagsFor(context) });
    expect(f.control.create).not.toHaveBeenCalled();
  });

  it("rejects duplicate tag matches rather than sharing an ambiguous tree", async () => {
    const f = fixture({ matches: [summary(), summary()] });
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);

    await expect(manager.get(context)).rejects.toThrow("multiple sandboxes");
    expect(f.control.open).not.toHaveBeenCalled();
    expect(f.control.create).not.toHaveBeenCalled();
  });

  it("destroys the matching sandbox with final-checkpoint behavior", async () => {
    const f = fixture({ matches: [summary()] });
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);

    await expect(manager.destroy(context)).resolves.toBe(true);

    expect(f.session.destroy).toHaveBeenCalledWith(expect.objectContaining({
      discardWorkspace: false,
    }));
  });

  it("closes the transport without stopping or destroying anything", async () => {
    const f = fixture();
    const manager = new SandboxdSessionManager(f.dependencies, f.connection);

    manager.close();
    manager.close();

    expect(f.connection.close).toHaveBeenCalledOnce();
    await expect(manager.get(context)).rejects.toThrow("disposed");
  });
});

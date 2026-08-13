import type { ClientSession } from "@sandboxd/client";
import type { CommandInfo, SandboxInfo } from "@sandboxd/protocol";
import { describe, expect, it, vi } from "vitest";

import {
  createSandboxdBashTool,
  createSandboxdEditTool,
  createSandboxdGlobTool,
  createSandboxdGrepTool,
  createSandboxdLsTool,
  createSandboxdReadTool,
  createSandboxdWriteTool,
  guestPath,
} from "../src/tools.js";

function context(abort = new AbortController().signal) {
  return {
    sessionID: "session-test",
    messageID: "message-test",
    agent: "test",
    directory: "/host/repository",
    worktree: "/host/repository",
    abort,
    metadata: vi.fn(),
    ask: vi.fn(),
  } as const;
}

function fixture() {
  const sandboxInfo: SandboxInfo = {
    sessionId: "sbx_test",
    displayName: "calm-shell-abcd",
    state: "ready",
    resources: { configured: { cpus: 1, memoryMb: 512, storageGb: 1 } },
    exposedPorts: [],
    createdAt: 1,
    expiresAt: 2,
    workspaceGeneration: 0,
  };
  const succeeded: CommandInfo = {
    commandId: "cmd_test",
    sessionId: "sbx_test",
    state: "succeeded",
    exitCode: 0,
    createdAt: 1,
    startedAt: 1,
    endedAt: 2,
  };
  const command = {
    inspect: vi.fn(),
    wait: vi.fn(async (): Promise<CommandInfo> => succeeded),
    readOutput: vi.fn(async () => ({ stdout: "output", stderr: "", retention: "complete" as const })),
    followOutput: vi.fn(),
    cancel: vi.fn(async (_operationId: string): Promise<CommandInfo> => ({
      commandId: "cmd_test",
      sessionId: "sbx_test",
      state: "canceled",
      createdAt: 1,
    })),
  };
  const session: ClientSession = {
    inspect: vi.fn(),
    updateMetadata: vi.fn(),
    startCommand: vi.fn(async () => ({
      command,
      commandRef: "cmd_ref",
      info: await command.wait(),
    })),
    listCommands: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    destroy: vi.fn(),
    command: vi.fn(),
    putWorkspace: vi.fn(),
    getWorkspace: vi.fn(),
    checkpointWorkspace: vi.fn(),
    restoreWorkspaceCheckpoint: vi.fn(),
    readFile: vi.fn(async () => new TextEncoder().encode("one\ntwo\none")),
    writeFile: vi.fn(),
    exposedPort: vi.fn(),
  };
  const manager = {
    get: vi.fn(async () => ({
      session,
      info: sandboxInfo,
      tags: {},
    })),
  };
  return { command, session, manager };
}

describe("sandboxd OpenCode tools", () => {
  it("maps relative paths into /workspace and rejects escapes/reserved state", () => {
    expect(guestPath("src/index.ts")).toBe("/workspace/src/index.ts");
    expect(guestPath("/workspace/src/../package.json")).toBe("/workspace/package.json");
    expect(() => guestPath("../../etc/passwd")).toThrow("inside /workspace");
    expect(() => guestPath(".sandboxd/jobs/state.json")).toThrow("reserved");
    expect(() => guestPath("/tmp/outside")).toThrow("inside /workspace");
  });

  it("requires an unambiguous edit unless replaceAll is explicit", async () => {
    const f = fixture();
    const edit = createSandboxdEditTool(f.manager, "project-test");
    await expect(edit.execute({
      filePath: "src/file.ts",
      oldString: "one",
      newString: "three",
    }, context())).rejects.toThrow("occurs 2 times");
    await edit.execute({
      filePath: "src/file.ts",
      oldString: "one",
      newString: "three",
      replaceAll: true,
    }, context());
    expect(f.session.writeFile).toHaveBeenCalledWith(expect.objectContaining({
      path: "/workspace/src/file.ts",
      data: new TextEncoder().encode("three\ntwo\nthree"),
    }));
  });

  it("uses a fresh operation id for every write", async () => {
    const f = fixture();
    const write = createSandboxdWriteTool(f.manager, "project-test");
    await write.execute({ filePath: "package.json", content: "{}" }, context());
    await write.execute({ filePath: "package.json", content: "{\"ok\":true}" }, context());
    const calls = vi.mocked(f.session.writeFile).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0].operationId).not.toBe(calls[1]?.[0].operationId);
  });

  it("cancels bash with a fresh operation id", async () => {
    const f = fixture();
    const abort = new AbortController();
    let finish!: (value: Awaited<ReturnType<typeof f.command.wait>>) => void;
    vi.mocked(f.command.wait).mockImplementation(() => new Promise((resolve) => {
      finish = resolve;
    }));
    vi.mocked(f.session.startCommand).mockImplementation(async () => ({
      command: f.command,
      commandRef: "cmd_ref",
      info: {
        commandId: "cmd_test",
        sessionId: "sbx_test",
        state: "running",
        createdAt: 1,
      },
    }));
    const bash = createSandboxdBashTool(f.manager, "project-test");
    const pending = bash.execute({ command: "sleep 10" }, context(abort.signal));
    await vi.waitFor(() => expect(f.session.startCommand).toHaveBeenCalledOnce());
    abort.abort();
    finish({
      commandId: "cmd_test",
      sessionId: "sbx_test",
      state: "canceled",
      createdAt: 1,
    });
    await pending;
    const launchId = vi.mocked(f.session.startCommand).mock.calls[0]?.[0].operationId;
    expect(f.command.cancel).toHaveBeenCalledWith(expect.stringMatching(/^opencode\.cancel\./));
    expect(vi.mocked(f.command.cancel).mock.calls[0]?.[0]).not.toBe(launchId);
    expect(f.session.startCommand).toHaveBeenCalledWith(expect.objectContaining({
      argv: ["/bin/sh", "-lc", "sleep 10"],
      cwd: "/workspace",
    }));
  });

  it("passes search values as argv instead of interpolating shell text", async () => {
    const f = fixture();
    await createSandboxdGlobTool(f.manager, "project-test").execute({ pattern: "*.ts", path: "src" }, context());
    await createSandboxdGrepTool(f.manager, "project-test").execute({ pattern: "$(touch pwned)", path: "src", include: "*.ts" }, context());
    await createSandboxdLsTool(f.manager, "project-test").execute({ path: "src" }, context());
    const calls = vi.mocked(f.session.startCommand).mock.calls;
    expect(calls[0]?.[0].argv).toEqual(["/usr/bin/find", "src", "-type", "f", "-name", "*.ts"]);
    expect(calls[1]?.[0].argv).toEqual(["/bin/grep", "-R", "-n", "--include", "*.ts", "--", "$(touch pwned)", "src"]);
    expect(calls[2]?.[0].argv).toEqual(["/bin/ls", "-la", "src"]);
  });

  it("reads bounded file content through the portable file API", async () => {
    const f = fixture();
    const read = createSandboxdReadTool(f.manager, "project-test");
    const output = await read.execute({ filePath: "src/file.ts", offset: 1, limit: 1 }, context());
    expect(output).toBe("two");
    expect(f.session.readFile).toHaveBeenCalledWith({ path: "/workspace/src/file.ts" });
  });
});

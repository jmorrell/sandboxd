import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SmolLocalBackend } from "../../packages/daemon/src/backend/smol-local.js";
import { connect, asSandboxdError } from "../../packages/client/src/index.js";
import type { ClientSession } from "../../packages/client/src/index.js";
import type { CommandEvent } from "../../packages/protocol/src/index.js";
import type { ExecStreamEvent, MachineSpec } from "../../packages/daemon/src/backend/types.js";
import {
  JOB_PROTOCOL_VERSION,
  JOB_RUNNER_PATH,
  JOB_RUNNER_TEXT,
  JOB_UNACKED_OUTPUT_BYTES,
  buildSmolJobLaunchArgv,
  encodeJobRequest,
  jobDirectory,
  jobRequestPath,
  jobStatePath,
  parseJobState,
} from "../../packages/daemon/src/commands/job-runner.js";
import { createDaemon } from "../../packages/daemon/src/main.js";
import { createDaemonConfig } from "../../packages/daemon/src/config.js";
import { SystemClock } from "../../packages/daemon/src/clock.js";
import { advanceFence } from "../../packages/daemon/src/refs/permissions.js";
import { SessionMutex } from "../../packages/daemon/src/sessions/mutex.js";
import { validateWorkspaceArchive } from "../../packages/daemon/src/workspaces/archive-validation.js";

const enabled = process.env["SANDBOXD_IT"] === "1";
const image = process.env["SANDBOXD_MACHINE_IMAGE"];
const wranglerFixture = process.env["SANDBOXD_WRANGLER_FIXTURE"] ?? fileURLToPath(
  new URL("../fixtures/wrangler-basic", import.meta.url),
);

function spec(suffix: string): MachineSpec {
  if (image === undefined) throw new Error("SANDBOXD_MACHINE_IMAGE is required");
  return {
    machineName: `sbx-it-${process.pid}-${suffix}`,
    image,
    // Image pulls and the personal PoC both use the verified virtio-net path.
    network: "unrestricted",
    cpus: 1,
    memoryMb: 1024,
    storageGb: 4,
    ports: [],
  };
}

async function collect(stream: Awaited<ReturnType<SmolLocalBackend["execStream"]>>) {
  const events: ExecStreamEvent[] = [];
  for await (const event of stream.events) events.push(event);
  await stream.settled;
  return events;
}

describe.runIf(enabled && image !== undefined)("SmolLocalBackend real target", () => {
  it("creates, executes, stops, reconnects, and deletes a persistent machine", async () => {
    const backend = new SmolLocalBackend();
    const machine = spec("lifecycle");
    try {
      const handle = await backend.createMachine(machine);
      const events = await collect(
        await handle.execStream(
          ["/bin/sh", "-c", "printf hello; printf problem >&2"],
          { timeoutSeconds: 10 },
        ),
      );
      expect(events.some((event) => event.kind === "stdout")).toBe(true);
      expect(events.some((event) => event.kind === "stderr")).toBe(true);
      expect(events.at(-1)).toMatchObject({ kind: "exit", exitCode: 0 });

      await handle.writeFile("/workspace/backend-io", new TextEncoder().encode("persistent"));
      expect(new TextDecoder().decode(await handle.readFile("/workspace/backend-io"))).toBe(
        "persistent",
      );

      await handle.stop();
      const reconnected = await backend.connectMachine(machine.machineName);
      expect(reconnected).not.toBeNull();
      expect(new TextDecoder().decode(await reconnected!.readFile("/workspace/backend-io"))).toBe(
        "persistent",
      );
    } finally {
      await backend.machineHandle(machine.machineName).deleteMachine();
    }
    expect(await backend.connectMachine(machine.machineName)).toBeNull();
  }, 120_000);

  it("uses the SDK timeout and leaves the machine usable", async () => {
    const backend = new SmolLocalBackend();
    const machine = spec("timeout");
    try {
      const handle = await backend.createMachine(machine);
      const timedOut = await collect(
        await handle.execStream(["/bin/sh", "-c", "sleep 30"], { timeoutSeconds: 1 }),
      );
      expect(timedOut.at(-1)).toMatchObject({ kind: "exit", exitCode: 124 });

      const after = await collect(
        await handle.execStream(["/bin/sh", "-c", "printf usable"], { timeoutSeconds: 10 }),
      );
      expect(after.at(-1)).toMatchObject({ kind: "exit", exitCode: 0 });
    } finally {
      await backend.machineHandle(machine.machineName).deleteMachine();
    }
  }, 120_000);

  it("runs short control calls while a detached managed job remains live", async () => {
    const backend = new SmolLocalBackend();
    const machine = spec("managed-job");
    const commandId = `cmd_${"a".repeat(26)}`;
    const nonce = "a".repeat(48);
    try {
      const handle = await backend.createMachine(machine);
      const bootId = await backend.bootId(machine.machineName);
      expect(bootId).not.toBeNull();
      expect((await handle.exec(["/bin/mkdir", "-p", `${jobDirectory(commandId)}/events`])).exitCode).toBe(0);
      await handle.writeFile(JOB_RUNNER_PATH, new TextEncoder().encode(JOB_RUNNER_TEXT), 0o700);
      await handle.writeFile(jobRequestPath(commandId), encodeJobRequest({
        version: JOB_PROTOCOL_VERSION,
        commandId,
        nonce,
        bootId: bootId!,
        argv: ["/bin/sh", "-c", "echo first; sleep 5; echo last"],
        cwd: "/workspace",
        workspaceRoot: "/workspace",
        env: {},
        timeoutMs: 15_000,
        maxUnackedOutputBytes: JOB_UNACKED_OUTPUT_BYTES,
      }));
      const guestTools = await handle.exec(["node", "--version"]);
      expect(guestTools.exitCode).toBe(0);
      const launched = await handle.exec(buildSmolJobLaunchArgv(commandId), { timeoutSeconds: 12 });
      expect(
        launched.exitCode,
        `tools=${new TextDecoder().decode(guestTools.stdout)}; stderr=${new TextDecoder().decode(launched.stderr)}; stdout=${new TextDecoder().decode(launched.stdout)}`,
      ).toBe(0);
      expect(parseJobState(await handle.readFile(jobStatePath(commandId))).state).toBe("running");

      const started = Date.now();
      const quick = await handle.exec(["/bin/sh", "-c", "printf quick"], { timeoutSeconds: 10 });
      expect(new TextDecoder().decode(quick.stdout)).toBe("quick");
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(parseJobState(await handle.readFile(jobStatePath(commandId))).state).toBe("running");

      const deadline = Date.now() + 15_000;
      for (;;) {
        const state = parseJobState(await handle.readFile(jobStatePath(commandId)));
        if (state.state === "terminal") {
          expect(state.terminal).toEqual({ kind: "exit", exitCode: 0 });
          break;
        }
        if (Date.now() > deadline) throw new Error("managed job did not finish");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      await backend.machineHandle(machine.machineName).deleteMachine();
    }
  }, 120_000);
});

async function waitForCommand(
  inspect: () => { state: string },
  timeoutMs: number,
): Promise<ReturnType<typeof inspect>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = inspect();
    if (["succeeded", "failed", "canceled", "timeout", "interrupted"].includes(info.state)) {
      return info;
    }
    if (Date.now() > deadline) throw new Error("command did not become terminal");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

describe.runIf(enabled && image !== undefined)("sandboxd real acceptance", () => {
  it("proves RPC, isolation, persistence, recovery, expiry, and destruction", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-acceptance-"));
    const archiveDir = mkdtempSync(join(tmpdir(), "sandboxd-acceptance-archive-"));
    const archivePath = join(archiveDir, "workspace.tar.gz");
    const hostMarker = join(stateRoot, "guest-must-not-touch-host");
    const config = createDaemonConfig({
      stateRoot,
      machineImage: image!,
      hostTotalMb: 16_384,
      maxSandboxes: 1,
      resourceAllocation: { cpus: 1, memoryMb: 1024, storageGb: 4 },
    });
    let daemon = createDaemon({ config, backend: new SmolLocalBackend() });
    let connection: ReturnType<typeof connect> | undefined;
    const machineNames = new Set<string>();
    let stage = "startup";

    const rememberMachine = (sessionId: string): void => {
      const row = daemon.journal.queryOne<{ machine_name: string }>(
        `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
        sessionId,
      );
      if (row !== undefined) machineNames.add(row.machine_name);
    };

    const open = async () => {
      connection = connect({ socketPath: join(stateRoot, "rpc.sock") });
      const control = await connection.authenticate(daemon.grant);
      return { control, capabilities: await connection.capabilities(control) };
    };

    try {
      execFileSync("/usr/bin/tar", [
        "--format=ustar", "-czf", archivePath, "--exclude=./.sandboxd", "-C", wranglerFixture, ".",
      ]);
      const archive = new Uint8Array(readFileSync(archivePath));
      const archiveSummary = validateWorkspaceArchive(archive, { gzip: true });

      stage = "daemon-start";
      await daemon.start();
      stage = "authentication";
      const rejected = connect({ socketPath: join(stateRoot, "rpc.sock") });
      await expect(rejected.authenticate("x".repeat(43))).rejects.toSatisfy(
        (error: unknown) => asSandboxdError(error)?.code === "invalid-reference",
      );
      rejected.close();

      let { control, capabilities } = await open();
      expect(capabilities.backend).toEqual({ id: "smol-local", version: "1.7.7" });
      expect(capabilities.network.guestEgress).toBe("unrestricted");
      expect(capabilities.lifecycle).toMatchObject({
        persistentDisk: true,
        stopStart: true,
        memorySuspend: false,
        fork: false,
      });
      expect(capabilities.process).toMatchObject({
        exec: true,
        streamingOutput: true,
        outputReplay: true,
        signals: true,
      });
      expect(capabilities.limits).toMatchObject({
        maxSandboxes: 1,
        maxConcurrentCommandsPerSandbox: 8,
      });

      stage = "create-and-replay";
      const created = await control.create({
        operationId: "accept-create",
        ports: [{ guest: 8787 }],
      });
      rememberMachine(created.info.sessionId);
      const replay = await control.create({
        operationId: "accept-create",
        ports: [{ guest: 8787 }],
      });
      expect(replay.info.sessionId).toBe(created.info.sessionId);
      expect(replay.sessionRef).not.toBe(created.sessionRef);
      await expect(control.create({ operationId: "accept-create" })).rejects.toSatisfy(
        (error: unknown) => asSandboxdError(error)?.code === "operation-conflict",
      );
      await expect(control.create({ operationId: "accept-over-capacity" })).rejects.toSatisfy(
        (error: unknown) => asSandboxdError(error)?.code === "limit-exceeded",
      );

      stage = "isolated-command";
      const isolated = await created.session.startCommand({
        operationId: "accept-isolated-command",
        argv: [
          "/bin/sh", "-c",
          "touch \"$1\" 2>/dev/null; printf guest-out; printf guest-err >&2",
          "sandboxd", hostMarker,
        ],
      });
      expect((await isolated.command.wait()).state).toBe("succeeded");
      const firstEvents = await readCommandEvents(await isolated.command.events({ after: 0 }));
      const replayedEvents = await readCommandEvents(await isolated.command.events({ after: 0 }));
      expect(commandText(firstEvents, "stdout")).toBe("guest-out");
      expect(commandText(firstEvents, "stderr")).toBe("guest-err");
      expect(replayedEvents.map((event) => event.sequence)).toEqual(
        firstEvents.map((event) => event.sequence),
      );
      expect(existsSync(hostMarker)).toBe(false);

      stage = "workspace-upload";
      const revision = await created.session.putWorkspace({
        operationId: "accept-put-workspace",
        archiveSha256: createHash("sha256").update(archive).digest("hex"),
        compressedSizeBytes: archive.byteLength,
        expandedSizeBytes: archiveSummary.expandedBytes,
        gzip: true,
      }, new ReadableStream({
        start(controller) { controller.enqueue(archive); controller.close(); },
      }));
      expect(revision.generation).toBe(1);
      stage = "checkpoint-write-original";
      await runSuccessful(created.session, "accept-write-original", [
        "/bin/sh", "-c", "printf original > checkpoint.txt",
      ]);
      stage = "checkpoint-create";
      const checkpoint = await created.session.checkpointWorkspace("accept-checkpoint");
      expect(checkpoint.state).toBe("committed");
      stage = "checkpoint-write-changed";
      await runSuccessful(created.session, "accept-write-changed", [
        "/bin/sh", "-c", "printf changed > checkpoint.txt",
      ]);
      stage = "checkpoint-restore";
      expect((await created.session.restoreWorkspaceCheckpoint(
        "accept-restore", checkpoint.checkpointId,
      )).generation).toBe(2);
      stage = "checkpoint-read-restored";
      expect(await commandOutput(created.session, "accept-read-restored", [
        "/bin/cat", "/workspace/checkpoint.txt",
      ])).toBe("original");

      stage = "download-stop-start";
      const downloaded = await readStream(await created.session.getWorkspace());
      expect(validateWorkspaceArchive(downloaded, { gzip: true }).entries.length).toBeGreaterThan(0);
      expect((await created.session.stop("accept-stop")).state).toBe("stopped");
      expect((await created.session.start("accept-start")).state).toBe("ready");
      expect(await commandOutput(created.session, "accept-read-after-start", [
        "/bin/cat", "/workspace/checkpoint.txt",
      ])).toBe("original");

      stage = "daemon-restart";
      const interrupted = await created.session.startCommand({
        operationId: "accept-interrupted-command",
        argv: ["/bin/sh", "-c", "sleep 60"],
        timeoutSeconds: 120,
      });
      connection!.close();
      connection = undefined;
      await daemon.stop();

      daemon = createDaemon({ config, backend: new SmolLocalBackend() });
      await daemon.start();
      expect(daemon.recovery?.commands.terminalized).toBeGreaterThanOrEqual(1);
      expect(daemon.recovery?.reconnect.reconnected).toBeGreaterThanOrEqual(1);
      ({ control, capabilities } = await open());
      const restored = await control.restore(created.sessionRef);
      if (restored.kind !== "session") throw new Error("session ref restored as command");
      expect(await commandOutput(restored.session, "accept-read-after-restart", [
        "/bin/cat", "/workspace/checkpoint.txt",
      ])).toBe("original");
      expect(daemon.commands.inspect(interrupted.info.commandId)).toMatchObject({
        state: "interrupted",
        reasonCode: "daemon-restart",
      });

      stage = "fencing";
      await advanceFence(
        { journal: daemon.journal, clock: new SystemClock(), mutex: new SessionMutex() },
        created.info.sessionId,
      );
      const stale = await control.restore(created.sessionRef);
      if (stale.kind !== "session") throw new Error("session ref restored as command");
      expect((await stale.session.inspect()).state).toBe("ready");
      await expect(stale.session.stop("accept-stale-stop")).rejects.toSatisfy(
        (error: unknown) => asSandboxdError(error)?.code === "fenced",
      );

      stage = "recovery-expiry";
      daemon.journal.run(
        `UPDATE sandboxes SET expires_at = ? WHERE session_id = ?`,
        Date.now() - 1,
        created.info.sessionId,
      );
      connection!.close();
      connection = undefined;
      await daemon.stop();
      daemon = createDaemon({ config, backend: new SmolLocalBackend() });
      await daemon.start();
      expect(daemon.recovery?.expired).toBe(1);
      expect((await daemon.service.inspect(created.info.sessionId)).state).toBe("destroyed");

      ({ control } = await open());
      stage = "safe-destroy";
      const safe = await control.create({ operationId: "accept-safe-create" });
      rememberMachine(safe.info.sessionId);
      await runSuccessful(safe.session, "accept-safe-write", [
        "/bin/sh", "-c", "printf retained > final.txt",
      ]);
      const destroyed = await safe.session.destroy({ operationId: "accept-safe-destroy" });
      expect(destroyed.finalCheckpoint).toMatch(/^chk_[a-z2-7]{26}$/u);
      expect(await safe.session.destroy({ operationId: "accept-safe-destroy" })).toEqual(destroyed);

      stage = "discard-destroy";
      const discarded = await control.create({ operationId: "accept-discard-create" });
      rememberMachine(discarded.info.sessionId);
      expect((await discarded.session.destroy({
        operationId: "accept-discard-destroy",
        discardWorkspace: true,
      })).finalCheckpoint).toEqual({ skipped: "discarded" });
    } catch (error) {
      let diagnostic = "diagnostic-unavailable";
      try {
        const sandboxRows = daemon.journal.queryAll<{
          session_id: string;
          machine_name: string;
          state: string;
          workspace_generation: number;
        }>(`SELECT session_id, machine_name, state, workspace_generation FROM sandboxes`);
        const commandRows = daemon.journal.queryAll<{
          command_id: string;
          operation_id: string;
          state: string;
          reason_code: string | null;
        }>(`SELECT command_id, operation_id, state, reason_code FROM commands ORDER BY created_at`);
        const operationRows = daemon.journal.queryAll<{
          operation_id: string;
          kind: string;
          state: string;
          result_json: string | null;
        }>(`SELECT operation_id, kind, state, result_json FROM operations ORDER BY created_at`);
        const machineName = sandboxRows.at(-1)?.machine_name;
        let guestProbe = "no-machine";
        if (machineName !== undefined) {
          const handle = daemon.backend.machineHandle(machineName);
          const failedCommand = commandRows.find((row) => row.state === "failed");
          let failedState = "no-failed-command";
          let failedRelaunch = "not-attempted";
          if (failedCommand !== undefined) {
            failedState = await handle.readFile(jobStatePath(failedCommand.command_id)).then(
              (bytes) => new TextDecoder().decode(bytes),
              (readError: unknown) => readError instanceof Error ? readError.message : String(readError),
            );
            failedRelaunch = await handle.exec(buildSmolJobLaunchArgv(failedCommand.command_id), {
              timeoutSeconds: 12,
            }).then(
              (result) => JSON.stringify({
                exitCode: result.exitCode,
                stdout: new TextDecoder().decode(result.stdout),
                stderr: new TextDecoder().decode(result.stderr),
              }),
              (launchError: unknown) => launchError instanceof Error ? launchError.message : String(launchError),
            );
          }
          const probed = await handle.exec([
            "/bin/sh", "-c",
            "pwd; readlink -f /workspace; ls -ld /workspace /workspace/.sandboxd; ls -la /workspace/.sandboxd",
          ], { timeoutSeconds: 10 });
          guestProbe = JSON.stringify({
            exitCode: probed.exitCode,
            stdout: new TextDecoder().decode(probed.stdout),
            stderr: new TextDecoder().decode(probed.stderr),
            failedState,
            failedRelaunch,
          });
        }
        diagnostic = JSON.stringify({ sandboxRows, commandRows, operationRows, guestProbe });
      } catch (diagnosticError) {
        diagnostic = diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError);
      }
      throw new Error(
        `sandboxd real acceptance failed during ${stage}: ${error instanceof Error ? error.message : String(error)}; ${diagnostic}`,
        { cause: error },
      );
    } finally {
      connection?.close();
      await daemon.stop().catch(() => undefined);
      for (const machineName of machineNames) {
        await daemon.backend.machineHandle(machineName).deleteMachine().catch(() => undefined);
      }
      rmSync(archiveDir, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 900_000);
});

async function readCommandEvents(stream: ReadableStream<CommandEvent>): Promise<CommandEvent[]> {
  const events: CommandEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function commandText(events: readonly CommandEvent[], kind: "stdout" | "stderr"): string {
  return events
    .filter((event) => event.kind === kind)
    .map((event) => new TextDecoder().decode((event as { data: Uint8Array }).data))
    .join("");
}

async function runSuccessful(session: ClientSession, operationId: string, argv: string[]): Promise<void> {
  const command = await session.startCommand({ operationId, argv });
  expect((await command.command.wait()).state).toBe("succeeded");
}

async function commandOutput(session: ClientSession, operationId: string, argv: string[]): Promise<string> {
  const command = await session.startCommand({ operationId, argv });
  expect((await command.command.wait()).state).toBe("succeeded");
  return commandText(await readCommandEvents(await command.command.events({ after: 0 })), "stdout");
}

describe.runIf(enabled && image !== undefined)(
  "repository materialization and Wrangler preview",
  () => {
    it("uploads a repository, runs fresh npm ci in the guest, and reaches Wrangler", async () => {
      const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-wrangler-it-"));
      const archiveDir = mkdtempSync(join(tmpdir(), "sandboxd-wrangler-archive-"));
      const archivePath = join(archiveDir, "workspace.tar.gz");
      const backend = new SmolLocalBackend();
      const daemon = createDaemon({
        config: createDaemonConfig({
          stateRoot,
          machineImage: image!,
          hostTotalMb: 16_384,
          resourceAllocation: { cpus: 1, memoryMb: 1024, storageGb: 4 },
        }),
        backend,
        skipRecovery: true,
      });
      let sessionId: string | undefined;
      try {
        // This trusted test only packages bytes. Repository scripts never run
        // in the host process; npm and Wrangler are launched through sandboxd.
        execFileSync("/usr/bin/tar", [
          "--format=ustar", "-czf", archivePath, "--exclude=./.sandboxd", "-C", wranglerFixture, ".",
        ]);
        const archive = new Uint8Array(readFileSync(archivePath));
        const summary = validateWorkspaceArchive(archive, { gzip: true });
        const created = await daemon.service.create("integration", {
          operationId: "create-wrangler-preview",
          ports: [{ guest: 8787 }],
        });
        sessionId = created.sessionId;
        const context = { ownerId: "integration", sessionId, fencingGeneration: 1 };
        await daemon.workspaces.putWorkspace(context, {
          operationId: "materialize-repository",
          archiveSha256: createHash("sha256").update(archive).digest("hex"),
          compressedSizeBytes: archive.byteLength,
          expandedSizeBytes: summary.expandedBytes,
          gzip: true,
        }, new ReadableStream({
          start(controller) { controller.enqueue(archive); controller.close(); },
        }));

        const install = await daemon.commands.exec({
          ...context,
          request: { operationId: "npm-ci", argv: ["npm", "ci"], timeoutSeconds: 600 },
        });
        expect((await waitForCommand(
          () => daemon.commands.inspect(install.commandId), 620_000,
        )).state).toBe("succeeded");

        const wrangler = await daemon.commands.exec({
          ...context,
          request: {
            operationId: "wrangler-preview",
            argv: ["npx", "wrangler", "dev", "--ip", "0.0.0.0", "--port", "8787"],
            env: { CI: "true" },
            timeoutSeconds: 300,
          },
        });
        const preview = await daemon.service.preview(sessionId);
        const deadline = Date.now() + 60_000;
        for (;;) {
          try {
            const response = await fetch(preview.localUrl);
            expect(response.ok).toBe(true);
            expect(await response.text()).toBe("sandboxd-wrangler-preview\n");
            break;
          } catch {
            if (Date.now() > deadline) throw new Error("Wrangler preview was not reachable");
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
        expect(daemon.commands.inspect(wrangler.commandId).state).toBe("running");
      } finally {
        if (sessionId !== undefined) {
          await daemon.service.destroy({
            ownerId: "integration",
            sessionId,
            operationId: "destroy-wrangler-preview",
            fencingGeneration: 1,
            discardWorkspace: true,
          }).catch(() => undefined);
        }
        const rows = daemon.journal.queryAll<{ machine_name: string }>(
          `SELECT machine_name FROM sandboxes WHERE state <> 'destroyed'`,
        );
        await daemon.stop();
        for (const row of rows) {
          await backend.machineHandle(row.machine_name).deleteMachine().catch(() => undefined);
        }
        rmSync(archiveDir, { recursive: true, force: true });
        rmSync(stateRoot, { recursive: true, force: true });
      }
    }, 900_000);
  },
);

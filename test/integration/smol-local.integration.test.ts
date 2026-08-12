import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SmolLocalBackend } from "../../packages/daemon/src/backend/smol-local.js";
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
        await daemon.stop();
        rmSync(archiveDir, { recursive: true, force: true });
        rmSync(stateRoot, { recursive: true, force: true });
      }
    }, 900_000);
  },
);

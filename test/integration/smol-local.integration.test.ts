import { describe, expect, it } from "vitest";

import { SmolLocalBackend } from "../../packages/daemon/src/backend/smol-local.js";
import type { ExecStreamEvent, MachineSpec } from "../../packages/daemon/src/backend/types.js";
import {
  JOB_PROTOCOL_VERSION,
  JOB_RUNNER_PATH,
  JOB_RUNNER_TEXT,
  JOB_TOOLCHAIN_ROOT,
  JOB_UNACKED_OUTPUT_BYTES,
  buildSmolJobLaunchArgv,
  buildSmolToolchainBootstrapArgv,
  encodeJobRequest,
  jobDirectory,
  jobRequestPath,
  jobStatePath,
  parseJobState,
} from "../../packages/daemon/src/commands/job-runner.js";

const enabled = process.env["SANDBOXD_IT"] === "1";
const image = process.env["SANDBOXD_MACHINE_IMAGE"];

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

describe.runIf(enabled && image !== undefined)("SmolLocalBackend on debian-mbp", () => {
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

      await handle.writeFile("/run/sbx/backend-io", new TextEncoder().encode("persistent"));
      expect(new TextDecoder().decode(await handle.readFile("/run/sbx/backend-io"))).toBe(
        "persistent",
      );

      await handle.stop();
      const reconnected = await backend.connectMachine(machine.machineName);
      expect(reconnected).not.toBeNull();
      expect(new TextDecoder().decode(await reconnected!.readFile("/run/sbx/backend-io"))).toBe(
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
        argv: ["/bin/sh", "-c", "echo first; sleep 2; echo last"],
        cwd: "/workspace",
        workspaceRoot: "/workspace",
        env: {},
        timeoutMs: 10_000,
        maxUnackedOutputBytes: JOB_UNACKED_OUTPUT_BYTES,
      }));
      const bootstrapped = await handle.run(
        image!, buildSmolToolchainBootstrapArgv(image!), { timeoutSeconds: 120 },
      );
      expect(bootstrapped.exitCode).toBe(0);
      const guestTools = await handle.exec([`${JOB_TOOLCHAIN_ROOT}/bin/node`, "--version"]);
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
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(parseJobState(await handle.readFile(jobStatePath(commandId))).state).toBe("running");

      const deadline = Date.now() + 10_000;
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

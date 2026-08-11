import { describe, expect, it } from "vitest";

import { SmolLocalBackend } from "../../packages/daemon/src/backend/smol-local.js";
import type { ExecStreamEvent, MachineSpec } from "../../packages/daemon/src/backend/types.js";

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
});

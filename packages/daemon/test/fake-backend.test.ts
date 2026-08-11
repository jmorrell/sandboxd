/**
 * `FakeBackend` semantics. SPEC.md §5 (the deterministic backend), §3 F1/F2
 * (guests die with the daemon, disks survive), §8.5 (idempotent delete).
 */

import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { FakeBackend, FakeBackendError, FakeHost } from "../src/backend/fake.js";
import type { MachineSpec } from "../src/backend/types.js";
import { TestClock } from "../src/clock.js";
import { DeadlineExceededError, withDeadline } from "../src/deadline.js";

const hosts: FakeHost[] = [];

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.dispose();
});

function newHost(): FakeHost {
  const host = FakeHost.createTemp();
  hosts.push(host);
  return host;
}

function spec(machineName: string, overrides: Partial<MachineSpec> = {}): MachineSpec {
  return {
    machineName,
    image: "sandboxd-test:fake",
    network: "disabled",
    cpus: 2,
    memoryMb: 2048,
    storageGb: 10,
    ports: [],
    ...overrides,
  };
}

describe("FakeBackend identity", () => {
  it("reports a backend id and version (§6.4)", () => {
    const backend = new FakeBackend({ host: newHost() });
    expect(backend.id).toBe("fake");
    expect(backend.version).toMatch(/^fake-/u);
  });
});

describe("machine lifecycle", () => {
  it("creates a running machine with an observable disk", async () => {
    const host = newHost();
    const backend = new FakeBackend({ host });
    await backend.createMachine(spec("sbx-brave-otter-aaaa"));

    expect(await backend.probeMachine("sbx-brave-otter-aaaa")).toBe("running");
    expect(await backend.listMachines()).toEqual([
      { machineName: "sbx-brave-otter-aaaa", state: "running", cpus: 2, memoryMb: 2048, storageGb: 10 },
    ]);
    const disks = await backend.listDisks();
    expect(disks).toHaveLength(1);
    expect(existsSync(disks[0]!.path)).toBe(true);
    expect(disks[0]!.sizeGb).toBe(10);
  });

  it("records predeclared loopback ports (§11, F8)", async () => {
    const backend = new FakeBackend({ host: newHost() });
    await backend.createMachine(spec("sbx-a", { ports: [{ guest: 8787, host: 42_000 }] }));
    expect(await backend.listPorts()).toEqual([
      { machineName: "sbx-a", guest: 8787, host: 42_000 },
    ]);
  });

  it("reports `missing` for an unknown machine", async () => {
    const backend = new FakeBackend({ host: newHost() });
    expect(await backend.probeMachine("sbx-nope")).toBe("missing");
    expect(await backend.connectMachine("sbx-nope")).toBeNull();
  });

  it("stop retains the disk; connect restarts from it (F1)", async () => {
    const backend = new FakeBackend({ host: newHost() });
    const handle = await backend.createMachine(spec("sbx-a"));

    await handle.stop();
    expect(await backend.probeMachine("sbx-a")).toBe("stopped");
    expect(await backend.listDisks()).toHaveLength(1);

    const reconnected = await backend.connectMachine("sbx-a");
    expect(reconnected).not.toBeNull();
    expect(await backend.probeMachine("sbx-a")).toBe("running");
  });

  it("reads and writes guest files across stop/connect", async () => {
    const backend = new FakeBackend({ host: newHost() });
    const handle = await backend.createMachine(spec("sbx-a"));
    await handle.writeFile("/run/sbx/archive.tar", new TextEncoder().encode("archive"));
    expect(new TextDecoder().decode(await handle.readFile("/run/sbx/archive.tar"))).toBe("archive");

    await handle.stop();
    const reconnected = await backend.connectMachine("sbx-a");
    expect(new TextDecoder().decode(await reconnected!.readFile("/run/sbx/archive.tar"))).toBe(
      "archive",
    );
  });

  it("does not let guest file I/O escape the machine root", async () => {
    const backend = new FakeBackend({ host: newHost() });
    const handle = await backend.createMachine(spec("sbx-a"));
    await expect(handle.readFile("/../../etc/passwd")).rejects.toThrow(
      "guest path escapes machine root",
    );
    await expect(handle.writeFile("relative", new Uint8Array())).rejects.toThrow(
      "guest path must be absolute",
    );
  });

  it("machineHandle does not start the machine", async () => {
    const backend = new FakeBackend({ host: newHost() });
    const handle = await backend.createMachine(spec("sbx-a"));
    await handle.stop();
    backend.machineHandle("sbx-a");
    expect(await backend.probeMachine("sbx-a")).toBe("stopped");
  });

  it("delete removes the machine and its disk, and is idempotent (§8.5)", async () => {
    const backend = new FakeBackend({ host: newHost() });
    const handle = await backend.createMachine(spec("sbx-a"));
    await handle.deleteMachine();

    expect(await backend.probeMachine("sbx-a")).toBe("missing");
    expect(await backend.listMachines()).toEqual([]);
    expect(await backend.listDisks()).toEqual([]);

    await expect(handle.deleteMachine()).resolves.toBeUndefined();
    await expect(backend.machineHandle("sbx-never-existed").deleteMachine()).resolves.toBeUndefined();
  });

  it("refuses a duplicate machine name (§7 uniqueness)", async () => {
    const backend = new FakeBackend({ host: newHost() });
    await backend.createMachine(spec("sbx-a"));
    await expect(backend.createMachine(spec("sbx-a"))).rejects.toBeInstanceOf(FakeBackendError);
  });
});

describe("daemon-restart honesty (§3 F1/F2)", () => {
  it("loses running state and keeps disks when re-attached", async () => {
    const host = newHost();
    const first = new FakeBackend({ host });
    await first.createMachine(spec("sbx-a"));
    await first.createMachine(spec("sbx-b"));
    expect(await first.probeMachine("sbx-a")).toBe("running");

    // The daemon dies; the FakeHost tempdir is all that survives.
    const second = new FakeBackend({ host: FakeHost.at(host.root) });

    expect(await second.probeMachine("sbx-a")).toBe("stopped");
    expect(await second.probeMachine("sbx-b")).toBe("stopped");
    expect((await second.listDisks()).map((disk) => disk.machineName)).toEqual([
      "sbx-a",
      "sbx-b",
    ]);
    expect((await second.listMachines()).every((machine) => machine.state === "stopped")).toBe(true);

    // The disk is intact, so connect brings it back (F1).
    expect(await second.connectMachine("sbx-a")).not.toBeNull();
    expect(await second.probeMachine("sbx-a")).toBe("running");
  });

  it("does not resurrect a deleted machine across a restart", async () => {
    const host = newHost();
    const first = new FakeBackend({ host });
    const handle = await first.createMachine(spec("sbx-a"));
    await handle.deleteMachine();

    const second = new FakeBackend({ host: FakeHost.at(host.root) });
    expect(await second.probeMachine("sbx-a")).toBe("missing");
  });
});

describe("failure injection", () => {
  const failing: ReadonlyArray<[operation: "createMachine" | "probeMachine", run: (b: FakeBackend) => Promise<unknown>]> = [
    ["createMachine", (b) => b.createMachine(spec("sbx-a"))],
    ["probeMachine", (b) => b.probeMachine("sbx-a")],
  ];

  it.each(failing)("propagates an injected %s failure", async (operation, run) => {
    const backend = new FakeBackend({ host: newHost(), failures: { [operation]: "fail" } });
    await expect(run(backend)).rejects.toBeInstanceOf(FakeBackendError);
  });

  it("can report a missing machine even when its disk exists", async () => {
    const backend = new FakeBackend({ host: newHost() });
    await backend.createMachine(spec("sbx-a"));
    backend.setFailure("connectMachine", "null");
    expect(await backend.connectMachine("sbx-a")).toBeNull();
    backend.clearFailures();
    expect(await backend.connectMachine("sbx-a")).not.toBeNull();
  });

  it("hangs forever, leaving the caller's Clock bound to resolve it (§8.5)", async () => {
    const backend = new FakeBackend({ host: newHost() });
    await backend.createMachine(spec("sbx-a"));
    backend.setFailure("deleteMachine", "hang");

    const clock = new TestClock();
    const bounded = withDeadline(
      clock,
      30_000,
      "machine-delete",
      backend.machineHandle("sbx-a").deleteMachine(),
    );
    clock.advance(30_000);
    await expect(bounded).rejects.toBeInstanceOf(DeadlineExceededError);
    // A late return is ignored; the disk is still there for recovery.
    expect(await backend.listDisks()).toHaveLength(1);
  });
});

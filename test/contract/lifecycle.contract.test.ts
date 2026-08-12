/**
 * The backend-neutral contract suite — lifecycle subset. SPEC.md §16 [TL-12].
 *
 * "Contract suite runs on `FakeBackend` everywhere and on `SmolLocalBackend`
 * on debian-mbp (`SANDBOXD_IT=1`)." Every test below is parameterized over
 * `CONTRACT_BACKENDS`, so adding the smol fixture is the only change needed
 * when implementation-order step 5 lands.
 *
 * The [TL-12] assertions exercised here are the ones this build can honestly
 * make: "stop/start preserves files but not processes when
 * `memorySuspend: false`", and that lifecycle operations observably reach the
 * backend — verified through the §5 inspection hooks (machines / disks /
 * ports), which §16 step 14 requires "rather than 'RPC targets released'".
 * Capability-claim, output-replay, preview and egress assertions arrive with
 * the steps that implement them.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { BackendFixture, LifecycleHarness } from "../../packages/daemon/test/lifecycle-harness.js";
import {
  CONTRACT_BACKENDS,
  OWNER,
  createLifecycleHarness,
  createRequest,
} from "../../packages/daemon/test/lifecycle-harness.js";

const CASES = CONTRACT_BACKENDS.map((fixture) => [fixture.name, fixture] as const);

describe.each(CASES)("lifecycle contract [%s]", (_name, fixture: BackendFixture) => {
  let h: LifecycleHarness;

  afterEach(() => {
    h.dispose();
  });

  function harness(): LifecycleHarness {
    h = createLifecycleHarness({ backendFixture: fixture });
    return h;
  }

  function machineNameOf(sessionId: string): string {
    return (
      h.journal.queryOne<{ machine_name: string }>(
        `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
        sessionId,
      )?.machine_name ?? ""
    );
  }

  it("create reaches ready with an observable machine and disk", async () => {
    harness();
    const created = await h.service.create(
      OWNER,
      createRequest("op-create", { exposePorts: [{ guest: 8787 }] }),
    );

    expect(created.info.state).toBe("ready");
    const machineName = machineNameOf(created.sessionId);

    const machines = await h.backend.listMachines();
    expect(machines.map((machine) => machine.machineName)).toContain(machineName);
    expect(machines.find((machine) => machine.machineName === machineName)?.state).toBe("running");

    const disks = await h.backend.listDisks();
    expect(disks.map((disk) => disk.machineName)).toContain(machineName);

    // §11: exactly one predeclared loopback port, allocated by the daemon.
    const ports = await h.backend.listPorts();
    expect(ports.filter((port) => port.machineName === machineName)).toHaveLength(1);
    expect(ports[0]?.guest).toBe(8787);
  });

  it("stop preserves the disk and loses the running guest [TL-12]", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName = machineNameOf(created.sessionId);

    const stopped = await h.service.stop({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });

    expect(stopped.state).toBe("stopped");
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");
    // "preserves files but not processes when `memorySuspend: false`".
    expect((await h.backend.listDisks()).map((disk) => disk.machineName)).toContain(machineName);
  });

  it("start reconnects the persistent machine from its disk", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName = machineNameOf(created.sessionId);
    const lifecycle = (operationId: string) => ({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId,
      fencingGeneration: 1,
    });

    await h.service.stop(lifecycle("op-stop"));
    const started = await h.service.start(lifecycle("op-start"));

    expect(started.state).toBe("ready");
    expect(await h.backend.probeMachine(machineName)).toBe("running");
    expect((await h.backend.listDisks()).map((disk) => disk.machineName)).toContain(machineName);
  });

  it("destroy removes the machine and its disk, and is idempotent", async () => {
    harness();
    const created = await h.service.create(
      OWNER,
      createRequest("op-create", { exposePorts: [{ guest: 8787 }] }),
    );
    const machineName = machineNameOf(created.sessionId);

    const result = await h.service.destroy({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
      discardWorkspace: true,
    });
    expect(result.finalCheckpoint).toBeDefined();

    expect(await h.backend.probeMachine(machineName)).toBe("missing");
    expect((await h.backend.listMachines()).map((m) => m.machineName)).not.toContain(machineName);
    expect((await h.backend.listDisks()).map((d) => d.machineName)).not.toContain(machineName);
    expect((await h.backend.listPorts()).map((p) => p.machineName)).not.toContain(machineName);

    // §8.5: "Destroy is idempotent, including on missing machines."
    await expect(
      h.service.destroy({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-destroy-2",
        fencingGeneration: 1,
        discardWorkspace: true,
      }),
    ).resolves.toBeDefined();
  });

  it("a destroyed sandbox stops counting against the §12 quota", async () => {
    harness();
    const first = await h.service.create(OWNER, createRequest("op-1"));
    await h.service.create(OWNER, createRequest("op-2"));
    await h.service.destroy({
      ownerId: OWNER,
      sessionId: first.sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
      discardWorkspace: true,
    });
    await expect(h.service.create(OWNER, createRequest("op-3"))).resolves.toMatchObject({
      info: { state: "ready" },
    });
  });

  it("reports a backend id and version for capability discovery (§6.4)", () => {
    harness();
    expect(["fake", "smol-local"]).toContain(h.backend.id);
    expect(h.backend.version.length).toBeGreaterThan(0);
  });
});

/**
 * Sandbox lifecycle service. SPEC.md §8.5 (state machine, destruction order,
 * teardown honesty), §12 (admission policy), §11 (preview port), §8.7
 * (fencing at admit).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SandboxState } from "@sandboxd/protocol";
import { SandboxInfoSchema } from "@sandboxd/protocol";

import { FakeBackend } from "../src/backend/fake.js";
import { SandboxdException } from "../src/errors.js";
import type { SandboxRow } from "../src/sandboxes/rows.js";
import { ADMISSIBLE_STATES, assertAdmissible } from "../src/sandboxes/state-machine.js";
import type { LifecycleHarness } from "./lifecycle-harness.js";
import { OWNER, createLifecycleHarness, createRequest } from "./lifecycle-harness.js";
import { tick } from "./helpers.js";

let h: LifecycleHarness;

beforeEach(() => {
  h = createLifecycleHarness();
});

afterEach(() => {
  h.dispose();
});

function row(sessionId: string): SandboxRow | undefined {
  return h.journal.queryOne<SandboxRow>(
    `SELECT * FROM sandboxes WHERE session_id = ?`,
    sessionId,
  );
}

function eventKinds(sessionId: string): string[] {
  return h.journal
    .queryAll<{ kind: string }>(
      `SELECT kind FROM events WHERE session_id = ? ORDER BY seq`,
      sessionId,
    )
    .map((entry) => entry.kind);
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire.code;
    throw error;
  }
  throw new Error("expected a SandboxdException");
}

// --------------------------------------------------------------------------
// create (§8.5, §12, §11)
// --------------------------------------------------------------------------

describe("create (§8.5, §12)", () => {
  it("persists the row before Machine.create and resolves to ready (§7, §8.3)", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));

    expect(created.info.state).toBe("ready");
    expect(SandboxInfoSchema.safeParse(created.info).success).toBe(true);

    const persisted = row(created.sessionId);
    expect(persisted?.state).toBe("ready");
    expect(persisted?.owner_id).toBe(OWNER);
    expect(persisted?.machine_name).toBe(`sbx-${persisted?.display_name}`);
    expect(persisted?.fencing_generation).toBe(1);
    expect(persisted?.expires_at).toBe(
      persisted!.created_at + h.config.ttlSecondsDefault * 1000,
    );

    const machines = await h.backend.listMachines();
    expect(machines.map((m) => m.machineName)).toEqual([persisted?.machine_name]);
    expect(await h.backend.listDisks()).toHaveLength(1);
    expect(eventKinds(created.sessionId)).toContain("sandbox-created");
  });

  it("records the created session on the operation row so recovery can find it", async () => {
    const created = await h.service.create(OWNER, createRequest("op-link"));
    const operation = h.journal.queryOne<{ session_id: string | null; state: string }>(
      `SELECT session_id, state FROM operations WHERE owner_id = ? AND operation_id = ?`,
      OWNER,
      "op-link",
    );
    expect(operation?.session_id).toBe(created.sessionId);
    expect(operation?.state).toBe("succeeded");
  });

  it("replays idempotently without creating a second machine (§8.2)", async () => {
    const first = await h.service.create(OWNER, createRequest("op-same"));
    const second = await h.service.create(OWNER, createRequest("op-same"));

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.info).toEqual(first.info);
    expect(await h.backend.listMachines()).toHaveLength(1);
  });

  it("rejects a replay with different params as operation-conflict (§8.2)", async () => {
    await h.service.create(OWNER, createRequest("op-x"));
    const code = await codeOf(
      h.service.create(OWNER, createRequest("op-x", { ttlSeconds: 60 })),
    );
    expect(code).toBe("operation-conflict");
  });

  it("allocates one loopback preview port per sandbox from 42000–42099 (§11)", async () => {
    const a = await h.service.create(OWNER, createRequest("op-p1", { exposePorts: [{ guest: 8787 }] }));
    const b = await h.service.create(OWNER, createRequest("op-p2", { exposePorts: [{ guest: 8787 }] }));

    const portA = row(a.sessionId)?.preview_host_port;
    const portB = row(b.sessionId)?.preview_host_port;
    expect(portA).toBe(h.config.previewHostPortRange.min);
    expect(portB).toBe(h.config.previewHostPortRange.min + 1);
    expect(a.info.exposedPorts).toEqual([8787]);

    const ports = await h.backend.listPorts();
    expect(ports.map((p) => p.host).sort()).toEqual([portA, portB]);
  });

  it("reports no exposed ports when none are declared", async () => {
    const created = await h.service.create(OWNER, createRequest("op-nop"));
    expect(created.info.exposedPorts).toEqual([]);
    expect(row(created.sessionId)?.preview_host_port).toBeNull();
    expect(await h.backend.listPorts()).toEqual([]);
  });

  it("rejects a malformed request with invalid-argument (§6)", async () => {
    const code = await codeOf(
      h.service.create(OWNER, { operationId: "op-bad", resources: { cpus: 99, memoryMb: 1, storageGb: 0 } } as never),
    );
    expect(code).toBe("invalid-argument");
  });
});

describe("§12 admission policy", () => {
  it("refuses the third concurrent non-destroyed sandbox with limit-exceeded", async () => {
    await h.service.create(OWNER, createRequest("op-1"));
    await h.service.create(OWNER, createRequest("op-2"));

    let thrown: unknown;
    try {
      await h.service.create(OWNER, createRequest("op-3"));
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("limit-exceeded");
    expect(exception.wire.details).toMatchObject({ limit: 2 });
    expect(await h.backend.listMachines()).toHaveLength(2);
  });

  it("frees quota once a sandbox is destroyed", async () => {
    const a = await h.service.create(OWNER, createRequest("op-1"));
    await h.service.create(OWNER, createRequest("op-2"));
    await h.service.destroy({
      ownerId: OWNER,
      sessionId: a.sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
      discardWorkspace: true,
    });
    await expect(h.service.create(OWNER, createRequest("op-3"))).resolves.toMatchObject({
      info: { state: "ready" },
    });
  });

  const memoryCases: ReadonlyArray<
    [label: string, hostTotalMb: number, requestMb: number, expected: "ok" | "host-capacity"]
  > = [
    // hostTotalMb − 4096 reserve − Σ admitted >= requested
    ["exactly enough", 4096 + 2048, 2048, "ok"],
    ["one MiB short", 4096 + 2047, 2048, "host-capacity"],
    ["reserve dominates", 4096, 256, "host-capacity"],
    ["ample", 32_768, 3072, "ok"],
  ];

  it.each(memoryCases)(
    "reservation formula: %s",
    async (_label, hostTotalMb, requestMb, expected) => {
      const harness = createLifecycleHarness({
        hostTotalMb,
        resourceAllocation: { cpus: 1, memoryMb: requestMb, storageGb: 1 },
      });
      try {
        const request = createRequest("op-mem");
        if (expected === "ok") {
          await expect(harness.service.create(OWNER, request)).resolves.toBeDefined();
        } else {
          expect(await codeOf(harness.service.create(OWNER, request))).toBe("host-capacity");
        }
      } finally {
        harness.dispose();
      }
    },
  );

  it("subtracts already-admitted memory, not current usage [rev-7]", async () => {
    const harness = createLifecycleHarness({
      hostTotalMb: 4096 + 2048 + 1024,
      resourceAllocation: { cpus: 1, memoryMb: 2048, storageGb: 1 },
    });
    try {
      await harness.service.create(OWNER, createRequest("op-a"));
      // 1024 MiB of headroom left: a 2048 MiB request must fail even though
      // the first guest is using none of its reservation.
      expect(
        await codeOf(
          harness.service.create(OWNER, createRequest("op-b")),
        ),
      ).toBe("host-capacity");
    } finally {
      harness.dispose();
    }
  });

  it("applies the secondary live-pressure check", async () => {
    const harness = createLifecycleHarness({ hostMemAvailableMb: () => 512 });
    try {
      expect(await codeOf(harness.service.create(OWNER, createRequest("op-a")))).toBe(
        "host-capacity",
      );
      expect(await harness.backend.listMachines()).toEqual([]);
    } finally {
      harness.dispose();
    }
  });
});

describe("create failure (§8.4 pass 3 language)", () => {
  it("marks the row failed, releases the port, and leaks no machine", async () => {
    (h.backend as FakeBackend).setFailure("createMachine", "fail");

    const code = await codeOf(
      h.service.create(OWNER, createRequest("op-boom", { exposePorts: [{ guest: 8787 }] })),
    );
    expect(code).toBe("backend-failure");

    const failed = h.journal.queryOne<SandboxRow>(
      `SELECT * FROM sandboxes WHERE state = 'failed'`,
    );
    expect(failed?.last_error_code).toBe("backend-failure");
    expect(failed?.preview_host_port).toBeNull();
    expect(await h.backend.listMachines()).toEqual([]);
    expect(await h.backend.listDisks()).toEqual([]);
    expect(eventKinds(failed!.session_id)).toContain("sandbox-create-failed");
  });
});

// --------------------------------------------------------------------------
// stop / start (§8.5)
// --------------------------------------------------------------------------

describe("stop and start (§8.5)", () => {
  let sessionId: string;
  let machineName: string;

  beforeEach(async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    sessionId = created.sessionId;
    machineName = row(sessionId)!.machine_name;
  });

  function lifecycle(operationId: string) {
    return { ownerId: OWNER, sessionId, operationId, fencingGeneration: 1 };
  }

  it("stops the guest and keeps the disk", async () => {
    const info = await h.service.stop(lifecycle("op-stop"));
    expect(info.state).toBe("stopped");
    expect(row(sessionId)?.state).toBe("stopped");
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");
    expect(await h.backend.listDisks()).toHaveLength(1);
    expect(eventKinds(sessionId)).toContain("sandbox-stopped");
  });

  it("starts a stopped guest back to ready (F1)", async () => {
    await h.service.stop(lifecycle("op-stop"));
    const info = await h.service.start(lifecycle("op-start"));
    expect(info.state).toBe("ready");
    expect(await h.backend.probeMachine(machineName)).toBe("running");
    expect(eventKinds(sessionId)).toContain("sandbox-started");
  });

  it("replays stop byte-identically (§8.2)", async () => {
    const first = await h.service.stop(lifecycle("op-stop"));
    const replay = await h.service.stop(lifecycle("op-stop"));
    expect(replay).toEqual(first);
  });

  const illegal: ReadonlyArray<[label: string, run: (self: typeof lifecycle) => Promise<unknown>]> = [
    ["start on a ready sandbox", (l) => h.service.start(l("op-illegal-start"))],
    ["stop twice with a new operation id", async (l) => {
      await h.service.stop(l("op-stop-1"));
      return h.service.stop(l("op-stop-2"));
    }],
  ];

  it.each(illegal)("refuses %s with invalid-state (§6.1 [rev-1])", async (_label, run) => {
    expect(await codeOf(run(lifecycle))).toBe("invalid-state");
  });

  it("leaves the sandbox truthfully ready when stop fails (§9.4)", async () => {
    (h.backend as FakeBackend).setFailure("stop", "fail");
    expect(await codeOf(h.service.stop(lifecycle("op-stop")))).toBe("backend-failure");
    expect(row(sessionId)?.state).toBe("ready");
    expect(await h.backend.probeMachine(machineName)).toBe("running");
  });

  it("returns a failed start to stopped (§8.4 pass 3)", async () => {
    await h.service.stop(lifecycle("op-stop"));
    (h.backend as FakeBackend).setFailure("connectMachine", "null");
    expect(await codeOf(h.service.start(lifecycle("op-start")))).toBe("backend-failure");
    expect(row(sessionId)?.state).toBe("stopped");
  });

  it("fails a stale fencing generation before any effect (§8.7)", async () => {
    h.journal.run(`UPDATE sandboxes SET fencing_generation = 2 WHERE session_id = ?`, sessionId);
    expect(
      await codeOf(
        h.service.stop({ ownerId: OWNER, sessionId, operationId: "op-stale", fencingGeneration: 1 }),
      ),
    ).toBe("fenced");
    expect(row(sessionId)?.state).toBe("ready");
  });
});

// --------------------------------------------------------------------------
// destroy (§8.5 destruction order and teardown honesty)
// --------------------------------------------------------------------------

describe("destroy (§8.5)", () => {
  let sessionId: string;
  let machineName: string;

  beforeEach(async () => {
    const created = await h.service.create(
      OWNER,
      createRequest("op-create", { exposePorts: [{ guest: 8787 }] }),
    );
    sessionId = created.sessionId;
    machineName = row(sessionId)!.machine_name;
  });

  function destroyRequest(operationId: string, discardWorkspace = true) {
    return {
      ownerId: OWNER,
      sessionId,
      operationId,
      fencingGeneration: 1,
      discardWorkspace,
    };
  }

  it("refuses implicit workspace discard until checkpoints are implemented", async () => {
    expect(
      await codeOf(
        h.service.destroy({
          ownerId: OWNER,
          sessionId,
          operationId: "op-safe-destroy",
          fencingGeneration: 1,
        }),
      ),
    ).toBe("backend-failure");
    expect(row(sessionId)?.state).toBe("ready");
  });

  it("deletes the machine and disk and releases the port immediately (§13)", async () => {
    const result = await h.service.destroy(destroyRequest("op-destroy"));

    expect(result.finalCheckpoint).toEqual({ skipped: "discarded" });
    const destroyed = row(sessionId);
    expect(destroyed?.state).toBe("destroyed");
    expect(destroyed?.destroyed_at).not.toBeNull();
    expect(destroyed?.preview_host_port).toBeNull();
    expect(await h.backend.listMachines()).toEqual([]);
    expect(await h.backend.listDisks()).toEqual([]);
    expect(eventKinds(sessionId)).toContain("preview-port-released");
    expect(eventKinds(sessionId)).toContain("sandbox-destroyed");
  });

  it("replays the same destroy operation", async () => {
    const first = await h.service.destroy(destroyRequest("op-destroy"));
    const replay = await h.service.destroy(destroyRequest("op-destroy"));
    expect(replay).toEqual(first);
  });

  it("is idempotent for a NEW operation id on an already-destroyed sandbox", async () => {
    await h.service.destroy(destroyRequest("op-destroy-1"));
    const again = await h.service.destroy(destroyRequest("op-destroy-2"));
    expect(again.finalCheckpoint).toEqual({ skipped: "discarded" });
    expect(row(sessionId)?.state).toBe("destroyed");
  });

  it("blocks every other mutation from the instant it admits (§8.5 [R1-4])", async () => {
    // Park the row at `destroying` by making the delete hang past its bound.
    (h.backend as FakeBackend).setFailure("deleteMachine", "hang");
    const parked = h.service.destroy(destroyRequest("op-destroy"));
    await tick();
    h.clock.advance(h.config.deleteMachineTimeoutMs);
    expect(await codeOf(parked)).toBe("outcome-unknown");
    expect(row(sessionId)?.state).toBe("destroying");

    // §8.5: only replay of the same destroy succeeds; everything else is
    // invalid-state.
    expect(
      await codeOf(
        h.service.stop({ ownerId: OWNER, sessionId, operationId: "op-stop", fencingGeneration: 1 }),
      ),
    ).toBe("invalid-state");
    expect(await codeOf(h.service.destroy(destroyRequest("op-destroy-2")))).toBe("invalid-state");
    // The same operation id replays its recorded outcome-unknown.
    expect(await codeOf(h.service.destroy(destroyRequest("op-destroy")))).toBe("outcome-unknown");
  });

  it("parks at destroying on the 30 s bound and ignores a late return (§8.5 [rev-2])", async () => {
    (h.backend as FakeBackend).setFailure("deleteMachine", "hang");
    const pending = h.service.destroy(destroyRequest("op-destroy"));
    await tick();
    h.clock.advance(h.config.deleteMachineTimeoutMs);

    expect(await codeOf(pending)).toBe("outcome-unknown");
    expect(row(sessionId)?.state).toBe("destroying");
    const operation = h.journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE owner_id = ? AND operation_id = ?`,
      OWNER,
      "op-destroy",
    );
    expect(operation?.state).toBe("outcome-unknown");
    // The machine is still there; recovery pass 3 finishes the job.
    expect(await h.backend.probeMachine(machineName)).not.toBe("missing");
  });

  it("returns the row to its base state when destroy fails (§8.5 [rev-4])", async () => {
    (h.backend as FakeBackend).setFailure("deleteMachine", "fail");
    expect(await codeOf(h.service.destroy(destroyRequest("op-destroy")))).toBe("backend-failure");
    expect(row(sessionId)?.state).toBe("ready");
    expect(eventKinds(sessionId)).toContain("sandbox-failed");
  });

  it("compensates back to `stopped` when the sandbox was stopped", async () => {
    await h.service.stop({
      ownerId: OWNER,
      sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });
    (h.backend as FakeBackend).setFailure("deleteMachine", "fail");
    expect(await codeOf(h.service.destroy(destroyRequest("op-destroy")))).toBe("backend-failure");
    expect(row(sessionId)?.state).toBe("stopped");
  });
});

// --------------------------------------------------------------------------
// expiry (§8.5)
// --------------------------------------------------------------------------

describe("expire (§8.5)", () => {
  it("does nothing before the TTL elapses", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    expect(await h.service.expire(created.sessionId)).toBeNull();
    expect(row(created.sessionId)?.state).toBe("ready");
  });

  it("destroys an overdue sandbox through the expired state", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.clock.advance((h.config.ttlSecondsDefault + 1) * 1000);

    const result = await h.service.expire(created.sessionId);
    expect(result?.finalCheckpoint).toEqual({ skipped: "discarded" });
    expect(row(created.sessionId)?.state).toBe("destroyed");
    expect(eventKinds(created.sessionId)).toContain("sandbox-expired");
    expect(await h.backend.listMachines()).toEqual([]);
  });

  it("expires a stopped sandbox too", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await h.service.stop({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });
    h.clock.advance((h.config.ttlSecondsDefault + 1) * 1000);
    await h.service.expire(created.sessionId);
    expect(row(created.sessionId)?.state).toBe("destroyed");
  });

  it("is idempotent: a second sweep is a no-op", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.clock.advance((h.config.ttlSecondsDefault + 1) * 1000);
    await h.service.expire(created.sessionId);
    expect(await h.service.expire(created.sessionId)).toBeNull();
  });

  it("returns null for an unknown session", async () => {
    expect(await h.service.expire("sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz")).toBeNull();
  });
});

// --------------------------------------------------------------------------
// inspect and the admissibility table
// --------------------------------------------------------------------------

describe("inspect", () => {
  it("returns a schema-valid SandboxInfo", async () => {
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const info = await h.service.inspect(created.sessionId);
    expect(SandboxInfoSchema.safeParse(info).success).toBe(true);
    expect(info.sessionId).toBe(created.sessionId);
  });

  it("reports invalid-reference for an unknown session (§6.1 [R1-1])", async () => {
    expect(await codeOf(h.service.inspect("sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz"))).toBe(
      "invalid-reference",
    );
  });
});

describe("assertAdmissible (§8.5, §6.1 [rev-1])", () => {
  const cases: ReadonlyArray<[state: SandboxState, kind: "exec" | "stop" | "start" | "destroy", allowed: boolean]> = [
    ["ready", "exec", true],
    ["stopped", "exec", false],
    ["destroying", "exec", false],
    ["destroyed", "exec", false],
    ["ready", "stop", true],
    ["stopped", "stop", false],
    ["stopped", "start", true],
    ["ready", "start", false],
    ["ready", "destroy", true],
    ["stopped", "destroy", true],
    ["expired", "destroy", true],
    ["failed", "destroy", true],
    ["destroyed", "destroy", true],
    ["destroying", "destroy", false],
    ["creating", "destroy", false],
  ];

  it.each(cases)("%s + %s → %s", (state, kind, allowed) => {
    if (allowed) {
      expect(() => assertAdmissible(state, kind)).not.toThrow();
    } else {
      let thrown: unknown;
      try {
        assertAdmissible(state, kind);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as SandboxdException).wire.code).toBe("invalid-state");
    }
  });

  it("admits nothing for `create` (the row does not exist yet)", () => {
    expect(ADMISSIBLE_STATES.create).toEqual([]);
  });
});

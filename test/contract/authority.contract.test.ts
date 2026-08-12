/**
 * The backend-neutral contract suite — authority subset. SPEC.md §8.6, §8.7,
 * §6 key rules; the shape of §16 acceptance steps 9 ("lost response ... replay
 * returns a *fresh equivalent* sturdy ref/handle") and 11 (fencing).
 *
 * §16 [TL-12] also requires that "backend IDs / provider machine IDs never act
 * as authorization" — asserted here by showing that authority lives entirely
 * in the journal's ref rows and the fencing generation, and survives a daemon
 * restart untouched.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  DroppedResponseError,
  SandboxdException,
  advanceFence,
  operationKey,
  restoreTarget,
} from "@sandboxd/daemon";

import type { BackendFixture, LifecycleHarness } from "../../packages/daemon/test/lifecycle-harness.js";
import {
  CONTRACT_BACKENDS,
  OWNER,
  createLifecycleHarness,
  createRequest,
} from "../../packages/daemon/test/lifecycle-harness.js";

const CASES = CONTRACT_BACKENDS.map((fixture) => [fixture.name, fixture] as const);

describe.each(CASES)("authority contract [%s]", (_name, fixture: BackendFixture) => {
  let h: LifecycleHarness;

  afterEach(() => {
    h.dispose();
  });

  function harness(): LifecycleHarness {
    h = createLifecycleHarness({ backendFixture: fixture });
    return h;
  }

  function restore(ref: string, ownerId = OWNER) {
    return restoreTarget(
      { journal: h.journal, service: h.service, now: h.clock.now() },
      ref,
      ownerId,
    );
  }

  async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<string> {
    try {
      if (work instanceof Promise) await work;
      else await work();
    } catch (error) {
      if (error instanceof SandboxdException) return error.wire.code;
      throw error;
    }
    return "ok";
  }

  it("create hands back a sturdy ref that restores to a working session", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));

    const restored = restore(created.sessionRef);
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");
    expect((await restored.session.inspect()).sessionId).toBe(created.sessionId);
  });

  it("a lost response replays into a fresh equivalent ref (§16 step 9)", async () => {
    harness();
    h.faults.armDropResponse(operationKey(OWNER, "op-create"));

    // The caller never sees the result, but the journal is durably terminal.
    await expect(h.service.create(OWNER, createRequest("op-create"))).rejects.toBeInstanceOf(
      DroppedResponseError,
    );

    const replay = await h.service.create(OWNER, createRequest("op-create"));
    const restored = restore(replay.sessionRef);
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");
    expect((await restored.session.inspect()).state).toBe("ready");

    // Exactly one sandbox and one machine exist; the replay minted only a ref.
    expect(await h.backend.listMachines()).toHaveLength(1);
    expect(
      h.journal.queryOne<{ n: number }>(`SELECT count(*) AS n FROM sandboxes`)?.n,
    ).toBe(1);
    expect(
      h.journal.queryOne<{ n: number }>(`SELECT count(*) AS n FROM sturdy_refs`)?.n,
    ).toBe(2);
  });

  it("a lost-response replay after a fence advance stays read-only (§8.7, §7)", async () => {
    harness();
    h.faults.armDropResponse(operationKey(OWNER, "op-create"));
    await expect(h.service.create(OWNER, createRequest("op-create"))).rejects.toBeInstanceOf(
      DroppedResponseError,
    );

    const sessionId =
      h.journal.queryOne<{ session_id: string }>(`SELECT session_id FROM sandboxes LIMIT 1`)
        ?.session_id ?? "";
    await advanceFence(h, sessionId);

    // The caller retries the *same* operationId. §7: an id is never authority,
    // so this must not re-grant the write capability the fence just ended.
    const replay = await h.service.create(OWNER, createRequest("op-create"));
    const restored = restore(replay.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");

    expect(await codeOf(restored.session.inspect())).toBe("ok");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");
    expect((await h.service.inspect(sessionId)).state).toBe("ready");
  });

  it("refs are journal state and survive a daemon restart", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));

    h = h.restart();
    await h.reconcile();

    const restored = restore(created.sessionRef);
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");
    expect((await restored.session.inspect()).sessionId).toBe(created.sessionId);
  });

  it("destroy revokes every ref for the session (§8.6 [rev-1])", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const restored = restore(created.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");

    await restored.session.destroy({ operationId: "op-destroy", discardWorkspace: true });

    expect(await codeOf(() => restore(created.sessionRef))).toBe("invalid-reference");
    expect(
      h.journal.queryOne<{ n: number }>(
        `SELECT count(*) AS n FROM sturdy_refs WHERE revoked_at IS NULL`,
      )?.n,
    ).toBe(0);
  });

  it("recovery-driven destroy revokes refs too", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.journal.run(
      `UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`,
      created.sessionId,
    );

    h = h.restart();
    await h.reconcile();

    expect(await codeOf(() => restore(created.sessionRef))).toBe("invalid-reference");
  });

  it("expiry revokes refs as well", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.clock.advance((h.config.ttlSecondsDefault + 1) * 1000);

    h = h.restart();
    await h.reconcile();

    expect(await codeOf(() => restore(created.sessionRef))).toBe("invalid-reference");
  });

  it("fence advance de-authorizes writes while keeping reads (§8.7)", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const before = restore(created.sessionRef);
    if (before.kind !== "session") throw new Error("unreachable");

    expect(await advanceFence(h, created.sessionId)).toBe(2);

    // A target held across the bump: reads survive, writes are `fenced`.
    expect(await codeOf(before.session.inspect())).toBe("ok");
    expect(await codeOf(before.session.stop("op-stop"))).toBe("fenced");

    // A freshly restored target from the same old ref behaves identically —
    // §8.6: the ref still restores, attenuated to read-only.
    const after = restore(created.sessionRef);
    if (after.kind !== "session") throw new Error("unreachable");
    expect(await codeOf(after.session.inspect())).toBe("ok");
    expect(await codeOf(after.session.destroy({ operationId: "op-destroy" }))).toBe("fenced");

    // Nothing was revoked (§8.7 [rev-1]).
    expect(
      h.journal.queryOne<{ n: number }>(
        `SELECT count(*) AS n FROM sturdy_refs WHERE revoked_at IS NOT NULL`,
      )?.n,
    ).toBe(0);
    // And the sandbox is untouched by the failed writes.
    expect((await h.service.inspect(created.sessionId)).state).toBe("ready");
  });

  it("a fenced write never reaches the backend", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const restored = restore(created.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");
    const machineName =
      h.journal.queryOne<{ machine_name: string }>(
        `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
        created.sessionId,
      )?.machine_name ?? "";

    await advanceFence(h, created.sessionId);
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");

    // §8.3: "later calls from the old generation fail at admit, before any
    // effect."
    expect(await h.backend.probeMachine(machineName)).toBe("running");
    expect(
      h.journal.queryOne<{ n: number }>(
        `SELECT count(*) AS n FROM operations WHERE operation_id = 'op-stop'`,
      )?.n,
    ).toBe(0);
  });

  it("survives fencing across a daemon restart", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await advanceFence(h, created.sessionId);

    h = h.restart();
    await h.reconcile();

    const restored = restore(created.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");
    expect(await codeOf(restored.session.inspect())).toBe("ok");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");
  });

  it("owner identity, not the backend machine id, is what authorizes (§16 [TL-12])", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName =
      h.journal.queryOne<{ machine_name: string }>(
        `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
        created.sessionId,
      )?.machine_name ?? "";

    // Knowing the backend's machine name grants nothing.
    expect(machineName.length).toBeGreaterThan(0);
    expect(await codeOf(() => restore(machineName))).toBe("invalid-reference");
    // Nor does holding a valid ref as the wrong principal.
    expect(await codeOf(() => restore(created.sessionRef, "someone-else"))).toBe(
      "invalid-reference",
    );
  });
});

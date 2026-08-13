import { afterEach, describe, expect, it } from "vitest";

import { MAINTENANCE_INTERVAL_MS, MaintenanceLoop } from "../src/maintenance.js";
import { Reconciler } from "../src/recovery/reconcile.js";
import type { ReconcileReport } from "../src/recovery/reconcile.js";
import { createLifecycleHarness, createRequest } from "./lifecycle-harness.js";

describe("runtime expiry and GC maintenance", () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length > 0) disposers.pop()?.();
  });

  it("expires overdue sandboxes and runs retention on the injectable clock", async () => {
    const h = createLifecycleHarness({ ttlSecondsDefault: 60 });
    disposers.push(() => h.dispose());
    const created = await h.service.create("owner-dev", createRequest("create-expiring"));
    let gcRuns = 0;
    const reconciler = new Reconciler({
      journal: h.journal,
      backend: h.backend,
      clock: h.clock,
      config: h.config,
      faults: h.faults,
    });
    const loop = new MaintenanceLoop({
      journal: h.journal,
      clock: h.clock,
      expire: (sessionId) => h.service.expire(sessionId),
      stopIdle: (sessionId, idleBefore) => h.service.stopIdle(sessionId, idleBefore),
      idleStopAfterMs: h.config.idleStopAfterMs,
      collectGarbage: async () => {
        gcRuns += 1;
        return reconciler.garbageCollect();
      },
    });
    loop.start();

    h.clock.advance(MAINTENANCE_INTERVAL_MS);
    await eventually(
      () => h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        created.sessionId,
      )?.state === "destroyed",
    );
    expect(gcRuns).toBe(1);
    expect(h.clock.pendingTimerCount).toBe(1);

    await loop.stop();
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("isolates one expiry failure and keeps scheduling until stopped", async () => {
    const h = createLifecycleHarness();
    disposers.push(() => h.dispose());
    let expiryAttempts = 0;
    let gcRuns = 0;
    const loop = new MaintenanceLoop({
      journal: h.journal,
      clock: h.clock,
      expire: async () => {
        expiryAttempts += 1;
        throw new Error("injected expiry failure");
      },
      stopIdle: async () => null,
      idleStopAfterMs: h.config.idleStopAfterMs,
      collectGarbage: async () => {
        gcRuns += 1;
        return emptyGcReport();
      },
    });
    await h.service.create("owner-dev", createRequest("create-overdue", { ttlSeconds: 60 }));
    loop.start();

    h.clock.advance(MAINTENANCE_INTERVAL_MS);
    await eventually(() => gcRuns === 1);
    expect(expiryAttempts).toBe(1);

    h.clock.advance(MAINTENANCE_INTERVAL_MS);
    await eventually(() => gcRuns === 2);
    expect(expiryAttempts).toBe(2);
    await loop.stop();
  });

  it("stops an idle sandbox after 60 seconds while preserving its disk", async () => {
    const h = createLifecycleHarness({ ttlSecondsDefault: 3_600, idleStopAfterMs: 60_000 });
    disposers.push(() => h.dispose());
    const created = await h.service.create("owner-dev", createRequest("create-idle"));
    const loop = new MaintenanceLoop({
      journal: h.journal,
      clock: h.clock,
      expire: (sessionId) => h.service.expire(sessionId),
      stopIdle: (sessionId, idleBefore) => h.service.stopIdle(sessionId, idleBefore),
      idleStopAfterMs: h.config.idleStopAfterMs,
      collectGarbage: async () => emptyGcReport(),
    });
    loop.start();

    h.clock.advance(60_000);
    await eventually(
      () => h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        created.sessionId,
      )?.state === "stopped",
    );
    expect(await h.backend.listDisks()).toHaveLength(1);
    expect(await h.backend.probeMachine(rowMachineName(h, created.sessionId))).toBe("stopped");
    await loop.stop();
  });

  it("meaningful activity extends expiry and the idle-stop deadline", async () => {
    const h = createLifecycleHarness({ ttlSecondsDefault: 120, idleStopAfterMs: 60_000 });
    disposers.push(() => h.dispose());
    const created = await h.service.create("owner-dev", createRequest("create-active"));
    h.clock.advance(30_000);
    await h.service.inspect(created.sessionId);
    const touched = h.journal.queryOne<{ last_activity_at: number; expires_at: number }>(
      `SELECT last_activity_at, expires_at FROM sandboxes WHERE session_id = ?`,
      created.sessionId,
    );
    expect(touched?.last_activity_at).toBe(h.clock.now());
    expect(touched?.expires_at).toBe(h.clock.now() + 120_000);
    expect(await h.service.stopIdle(created.sessionId, h.clock.now() - 60_000)).toBeNull();
  });
});

function rowMachineName(
  h: ReturnType<typeof createLifecycleHarness>,
  sessionId: string,
): string {
  return h.journal.queryOne<{ machine_name: string }>(
    `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
    sessionId,
  )!.machine_name;
}

function emptyGcReport(): ReconcileReport["gc"] {
  return {
    portsReleased: 0,
    machinesDeleted: 0,
    machinesUndeletable: 0,
    refsRevoked: 0,
    checkpointsDeleted: 0,
    sandboxesPruned: 0,
    commandsPruned: 0,
    operationsArchived: 0,
    ledgerPruned: 0,
    checkpointBytesDeleted: 0,
    spoolBytesPruned: 0,
    reclaimedBytes: 0,
  };
}

async function eventually(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("maintenance pass did not settle");
}

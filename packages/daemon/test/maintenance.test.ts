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
      collectGarbage: async () => {
        gcRuns += 1;
        return reconciler.garbageCollect();
      },
    });
    loop.start();

    h.clock.advance(MAINTENANCE_INTERVAL_MS);
    await eventually(async () => (await h.service.inspect(created.sessionId)).state === "destroyed");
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
});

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

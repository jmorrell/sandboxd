/**
 * Deterministic, opt-in lifecycle soak test.
 *
 * It exercises the fake backend through the same service boundary as the
 * contract suite, including duplicate requests, restart/reconcile, lifecycle
 * transitions, and idempotent destruction. The seed is printed on failure so
 * a scheduled failure can be reproduced locally.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  CONTRACT_BACKENDS,
  OWNER,
  createLifecycleHarness,
  createRequest,
} from "../../packages/daemon/test/lifecycle-harness.js";
import type { LifecycleHarness } from "../../packages/daemon/test/lifecycle-harness.js";

const enabled = process.env["SANDBOXD_SOAK"] === "1";

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function seedValue(): number {
  const raw = process.env["SANDBOXD_SOAK_SEED"];
  if (raw === undefined) return 0x5a17d00d;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error("SANDBOXD_SOAK_SEED must be an unsigned 32-bit integer");
  }
  return value >>> 0;
}

/** A tiny deterministic PRNG; reproducibility matters more than distribution. */
function nextRandom(state: { value: number }): number {
  state.value = (Math.imul(state.value, 1_664_525) + 1_013_904_223) >>> 0;
  return state.value;
}

const rounds = positiveInteger("SANDBOXD_SOAK_ROUNDS", 25);
const steps = positiveInteger("SANDBOXD_SOAK_STEPS", 12);
const seed = seedValue();

describe.skipIf(!enabled)("scheduled fake-backend lifecycle soak", () => {
  let h: LifecycleHarness | undefined;

  afterEach(() => {
    h?.dispose();
    h = undefined;
  });

  it(`runs ${rounds} deterministic workflows (seed ${seed})`, async () => {
    const [fixture] = CONTRACT_BACKENDS;
    if (fixture === undefined || fixture.name !== "fake") {
      throw new Error("the soak suite requires the fake backend fixture");
    }

    for (let round = 0; round < rounds; round += 1) {
      h = createLifecycleHarness({ backendFixture: fixture });
      const random = { value: (seed + round) >>> 0 };
      const createOperation = `soak-${round}-create`;
      // Concurrent retries of one operation must produce one sandbox. The
      // returned refs may differ; the durable resource identity may not.
      const [created, replay] = await Promise.all([
        h.service.create(OWNER, createRequest(createOperation)),
        h.service.create(OWNER, createRequest(createOperation)),
      ]);
      expect(replay.sessionId).toBe(created.sessionId);
      expect(await h.backend.listMachines()).toHaveLength(1);

      let destroyed = false;
      for (let step = 0; step < steps && !destroyed; step += 1) {
        const action = nextRandom(random) % 4;
        const info = await h.service.inspect(created.sessionId);

        if (action === 0) {
          expect(info.sessionId).toBe(created.sessionId);
          continue;
        }

        if (action === 1) {
          if (info.state === "ready") {
            await h.service.stop({
              ownerId: OWNER,
              sessionId: created.sessionId,
              operationId: `soak-${round}-stop-${step}`,
              fencingGeneration: 1,
            });
          } else if (info.state === "stopped") {
            await h.service.start({
              ownerId: OWNER,
              sessionId: created.sessionId,
              operationId: `soak-${round}-start-${step}`,
              fencingGeneration: 1,
            });
          }
          continue;
        }

        if (action === 2) {
          h = h.restart();
          await h.reconcile();
          continue;
        }

        if (info.state === "ready" || info.state === "stopped") {
          await h.service.destroy({
            ownerId: OWNER,
            sessionId: created.sessionId,
            operationId: `soak-${round}-destroy-${step}`,
            fencingGeneration: 1,
            discardWorkspace: true,
          });
          destroyed = true;
        }
      }

      if (!destroyed) {
        const info = await h.service.inspect(created.sessionId);
        if (info.state === "ready" || info.state === "stopped") {
          await h.service.destroy({
            ownerId: OWNER,
            sessionId: created.sessionId,
            operationId: `soak-${round}-destroy-final`,
            fencingGeneration: 1,
            discardWorkspace: true,
          });
        }
      }

      // A fresh operation ID must also be harmless after the resource is gone.
      await expect(
        h.service.destroy({
          ownerId: OWNER,
          sessionId: created.sessionId,
          operationId: `soak-${round}-destroy-retry`,
          fencingGeneration: 1,
          discardWorkspace: true,
        }),
      ).resolves.toBeDefined();
      expect(await h.backend.listMachines()).toHaveLength(0);
    }
  });
});

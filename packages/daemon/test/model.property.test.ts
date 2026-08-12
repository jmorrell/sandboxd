import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { FakeBackend, FakeBackendError, FakeHost } from "../src/backend/fake.js";
import type { MachineHandle, MachineSpec } from "../src/backend/types.js";
import { createHarness, insertSandbox, OWNER } from "./helpers.js";

const machineSpec: MachineSpec = {
  machineName: "sbx-property-model",
  image: "sandboxd-test:fake",
  network: "disabled",
  cpus: 1,
  memoryMb: 256,
  storageGb: 1,
  ports: [],
};

const lifecycleActionArbitrary = fc.constantFrom(
  "create",
  "stop",
  "start",
  "destroy",
  "retry-destroy",
  "restart-daemon",
);

type LifecycleState = "missing" | "stopped" | "running";

describe("fake backend lifecycle model", () => {
  let host: FakeHost | undefined;

  afterEach(() => {
    host?.dispose();
    host = undefined;
  });

  it("matches generated create/stop/start/destroy/retry sequences", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(lifecycleActionArbitrary, { maxLength: 18 }), async (actions) => {
        host = FakeHost.createTemp("sandboxd-property-model-");
        let backend = new FakeBackend({ host });
        let handle: MachineHandle = await backend.createMachine(machineSpec);
        let expected: LifecycleState = "running";

        for (const action of actions) {
          if (action === "create") {
            if (expected === "missing") {
              handle = await backend.createMachine(machineSpec);
              expected = "running";
            } else {
              await expect(backend.createMachine(machineSpec)).rejects.toBeInstanceOf(
                FakeBackendError,
              );
            }
          } else if (action === "stop") {
            await handle.stop();
            if (expected !== "missing") expected = "stopped";
          } else if (action === "start") {
            const connected = await backend.connectMachine(machineSpec.machineName);
            if (expected === "missing") {
              expect(connected).toBeNull();
            } else {
              expect(connected).not.toBeNull();
              handle = connected!;
              expected = "running";
            }
          } else if (action === "destroy") {
            await handle.deleteMachine();
            expected = "missing";
          } else if (action === "retry-destroy") {
            await handle.deleteMachine();
            await handle.deleteMachine();
            expected = "missing";
          } else {
            // A daemon restart loses the volatile running set but preserves the disk.
            backend = new FakeBackend({ host: FakeHost.at(host.root) });
            handle = backend.machineHandle(machineSpec.machineName);
            if (expected === "running") expected = "stopped";
          }

          expect(await backend.probeMachine(machineSpec.machineName)).toBe(expected);
          expect((await backend.listDisks()).some((disk) => disk.machineName === machineSpec.machineName)).toBe(
            expected !== "missing",
          );
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("operation idempotency model", () => {
  it("replays or conflicts under generated retry sequences without repeating effects", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            operationId: fc.constantFrom("op-a", "op-b", "op-c", "op-d"),
            value: fc.integer({ min: -20, max: 20 }),
            retries: fc.integer({ min: 1, max: 3 }),
          }),
          { maxLength: 16 },
        ),
        async (steps) => {
          const h = createHarness();
          try {
            const sessionId = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
            insertSandbox(h.journal, { sessionId });
            const executed = new Map<string, number>();
            const firstValues = new Map<string, number>();

            for (const step of steps) {
              const params = { value: step.value };
              const spec = {
                ownerId: OWNER,
                operationId: step.operationId,
                kind: "test-effect" as const,
                sessionId,
                fencingGeneration: 1,
                params,
                effect: () => {
                  const count = (executed.get(step.operationId) ?? 0) + 1;
                  executed.set(step.operationId, count);
                  firstValues.set(step.operationId, step.value);
                  return { count, value: step.value };
                },
              };

              const knownValue = firstValues.get(step.operationId);
              if (knownValue !== undefined && knownValue !== step.value) {
                await expect(h.runner.run(spec)).rejects.toMatchObject({
                  wire: { code: "operation-conflict" },
                });
                continue;
              }

              const first = await h.runner.run(spec);
              expect(first.state).toBe("succeeded");
              for (let retry = 1; retry < step.retries; retry += 1) {
                const replay = await h.runner.run(spec);
                expect(replay.replayed).toBe(true);
                expect(replay.value).toEqual(first.value);
              }
            }

            for (const [operationId] of executed) expect(executed.get(operationId)).toBe(1);
          } finally {
            h.dispose();
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("serializes duplicate concurrent operation IDs to one effect", async () => {
    const h = createHarness();
    try {
      const sessionId = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
      insertSandbox(h.journal, { sessionId });
      let effects = 0;
      const spec = {
        ownerId: OWNER,
        operationId: "op-concurrent",
        kind: "test-effect" as const,
        sessionId,
        fencingGeneration: 1,
        params: { value: 1 },
        effect: async () => {
          effects += 1;
          await Promise.resolve();
          return { ok: true } as const;
        },
      };
      const [first, second] = await Promise.all([h.runner.run(spec), h.runner.run(spec)]);
      expect(effects).toBe(1);
      expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    } finally {
      h.dispose();
    }
  });
});

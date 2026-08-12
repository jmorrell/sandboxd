/**
 * The provider-neutral part of the SandboxBackend contract.
 *
 * Keep this suite deliberately small.  Inspection hooks such as
 * listMachines/listDisks/listPorts are useful for the local acceptance tests,
 * but are not a capability that every provider can expose (SmolLocalBackend
 * cannot enumerate its machines through the public SDK).  Anything here must
 * be a behavior that both the fake and a real adapter can honestly promise.
 */

import { describe, expect, it } from "vitest";

import type { MachineSpec, SandboxBackend } from "../src/backend/types.js";

export interface BackendConformanceFixture {
  readonly backend: SandboxBackend;
  readonly spec: MachineSpec;
  /** Optional fixture cleanup, after the machine has been deleted. */
  readonly dispose?: () => void | Promise<void>;
}

export type BackendConformanceFactory = (
  machineName: string,
) => BackendConformanceFixture | Promise<BackendConformanceFixture>;

/** Register the common backend contract against one provider fixture. */
export function defineBackendConformance(
  name: string,
  createFixture: BackendConformanceFactory,
  timeoutMs = 120_000,
): void {
  describe(`${name} common backend contract`, () => {
    it(
      "creates a machine, executes structured argv, and returns stdout/stderr",
      async () => {
        const fixture = await createFixture("exec");
        const { backend, spec } = fixture;
        try {
          const machine = await backend.createMachine(spec);
          const result = await machine.exec([
            "/bin/sh",
            "-c",
            'printf "%s" "$1"; printf "%s" "$2" >&2',
            "sandboxd",
            "stdout with spaces; and punctuation",
            "stderr with spaces; and punctuation",
          ]);

          expect(result.exitCode).toBe(0);
          expect(new TextDecoder().decode(result.stdout)).toBe(
            "stdout with spaces; and punctuation",
          );
          expect(new TextDecoder().decode(result.stderr)).toBe(
            "stderr with spaces; and punctuation",
          );
        } finally {
          await deleteMachine(fixture);
        }
      },
      timeoutMs,
    );

    it(
      "persists guest files across stop and connect",
      async () => {
        const fixture = await createFixture("persistence");
        const { backend, spec } = fixture;
        try {
          const machine = await backend.createMachine(spec);
          const data = new TextEncoder().encode("backend conformance");
          await machine.writeFile("/workspace/backend-conformance.txt", data);

          await machine.stop();
          expect(await backend.probeMachine(spec.machineName)).toBe("stopped");
          const reconnected = await backend.connectMachine(spec.machineName);
          expect(reconnected).not.toBeNull();
          expect(
            new TextDecoder().decode(
              await reconnected!.readFile("/workspace/backend-conformance.txt"),
            ),
          ).toBe("backend conformance");
        } finally {
          await deleteMachine(fixture);
        }
      },
      timeoutMs,
    );

    it(
      "deletes a machine and reports it missing",
      async () => {
        const fixture = await createFixture("delete");
        const { backend, spec } = fixture;
        try {
          const machine = await backend.createMachine(spec);
          await machine.deleteMachine();

          expect(await backend.probeMachine(spec.machineName)).toBe("missing");
          expect(await backend.connectMachine(spec.machineName)).toBeNull();
          // Deletion is idempotent, including through a stale handle.
          await machine.deleteMachine();
        } finally {
          await deleteMachine(fixture);
        }
      },
      timeoutMs,
    );
  });
}

async function deleteMachine(fixture: BackendConformanceFixture): Promise<void> {
  await fixture.backend.machineHandle(fixture.spec.machineName).deleteMachine();
  await fixture.dispose?.();
}

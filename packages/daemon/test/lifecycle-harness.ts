/**
 * The lifecycle/recovery fixture, shared by the daemon unit tests and the
 * backend-neutral contract suite in `test/contract/`.
 *
 * It lives here (rather than under `test/contract/`) so both consumers use one
 * definition of "restart the daemon": close the journal, re-open it at the same
 * state root, and re-attach the backend to its durable state. Guests die with
 * the daemon while disks survive, so recovery tests must model that boundary.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CreateSandboxRequest } from "@sandboxd/protocol";

import { FakeBackend, FakeHost } from "../src/backend/fake.js";
import type { SandboxBackend } from "../src/backend/types.js";
import { TestClock } from "../src/clock.js";
import type { DaemonConfig, DaemonConfigInit } from "../src/config.js";
import { createDaemonConfig } from "../src/config.js";
import { TestFaultInjector } from "../src/faults.js";
import { Journal } from "../src/journal/db.js";
import type { ReconcileReport } from "../src/recovery/reconcile.js";
import { Reconciler } from "../src/recovery/reconcile.js";
import { SequentialIdSource, SequentialNameSource } from "../src/sandboxes/naming.js";
import { SandboxService } from "../src/sandboxes/service.js";
import { SessionMutex } from "../src/sessions/mutex.js";

/**
 * A backend the contract suite can run against.
 *
 * `persistedRoot` is whatever the backend needs to re-attach to its durable
 * state across a daemon restart. For the fake it is the {@link FakeHost} root;
 * another backend fixture may ignore it when its machine records persist on
 * their own.
 */
export interface BackendFixture {
  readonly name: SandboxBackend["id"];
  create(persistedRoot?: string): {
    backend: SandboxBackend;
    persistedRoot: string;
    dispose(): void;
  };
}

export const FAKE_BACKEND_FIXTURE: BackendFixture = {
  name: "fake",
  create(persistedRoot?: string) {
    const host = persistedRoot === undefined ? FakeHost.createTemp() : FakeHost.at(persistedRoot);
    const backend = new FakeBackend({ host });
    return {
      backend,
      persistedRoot: host.root,
      dispose: () => host.dispose(),
    };
  },
};

/** Backends exercised by the backend-neutral contract suite. */
export const CONTRACT_BACKENDS: readonly BackendFixture[] = [FAKE_BACKEND_FIXTURE];

export interface LifecycleHarnessOptions {
  readonly backendFixture?: BackendFixture;
  readonly hostTotalMb?: number;
  readonly maxRetainedSandboxes?: number;
  readonly maxRunningSandboxes?: number;
  readonly retentionDays?: number;
  readonly ledgerRetentionDays?: number;
  readonly ttlSecondsDefault?: number;
  readonly idleStopAfterMs?: number;
  readonly deleteMachineTimeoutMs?: number;
  readonly hostMemAvailableMb?: () => number;
  readonly resourceAllocation?: { cpus: number; memoryMb: number; storageGb: number };
}

export interface LifecycleHarness {
  readonly stateRoot: string;
  readonly persistedRoot: string;
  readonly journal: Journal;
  readonly clock: TestClock;
  readonly faults: TestFaultInjector;
  readonly mutex: SessionMutex;
  readonly backend: SandboxBackend;
  readonly config: DaemonConfig;
  readonly service: SandboxService;
  reconcile(): Promise<ReconcileReport>;
  /**
   * Model a daemon restart: the journal is re-opened over the same
   * state root and the backend re-attaches to its durable state, so every
   * guest is gone but every disk remains. The returned harness owns disposal;
   * the old one must not be used afterwards.
   */
  restart(): LifecycleHarness;
  dispose(): void;
}

function build(
  options: LifecycleHarnessOptions,
  stateRoot: string,
  persistedRootIn: string | undefined,
  clock: TestClock,
  faults: TestFaultInjector,
): LifecycleHarness {
  const fixture = options.backendFixture ?? FAKE_BACKEND_FIXTURE;
  const created = fixture.create(persistedRootIn);
  const journal = Journal.open({ stateRoot });
  const mutex = new SessionMutex();
  let configInit: DaemonConfigInit = {
    stateRoot,
    hostTotalMb: options.hostTotalMb ?? 16_384,
  };
  if (options.maxRetainedSandboxes !== undefined) {
    configInit = { ...configInit, maxRetainedSandboxes: options.maxRetainedSandboxes };
  }
  if (options.maxRunningSandboxes !== undefined) {
    configInit = { ...configInit, maxRunningSandboxes: options.maxRunningSandboxes };
  }
  if (options.retentionDays !== undefined) {
    configInit = { ...configInit, retentionDays: options.retentionDays };
  }
  if (options.ledgerRetentionDays !== undefined) {
    configInit = { ...configInit, ledgerRetentionDays: options.ledgerRetentionDays };
  }
  if (options.ttlSecondsDefault !== undefined) {
    configInit = { ...configInit, ttlSecondsDefault: options.ttlSecondsDefault };
  }
  if (options.idleStopAfterMs !== undefined) {
    configInit = { ...configInit, idleStopAfterMs: options.idleStopAfterMs };
  }
  if (options.deleteMachineTimeoutMs !== undefined) {
    configInit = { ...configInit, deleteMachineTimeoutMs: options.deleteMachineTimeoutMs };
  }
  if (options.resourceAllocation !== undefined) {
    configInit = { ...configInit, resourceAllocation: options.resourceAllocation };
  }
  const config = createDaemonConfig(configInit);

  const service = new SandboxService({
    journal,
    clock,
    faults,
    mutex,
    backend: created.backend,
    config,
    ids: new SequentialIdSource(),
    names: new SequentialNameSource(),
    // Pin the host-specific pressure probe so tests isolate reservation logic.
    hostMemAvailableMb: options.hostMemAvailableMb ?? (() => 1_000_000),
  });

  let disposed = false;
  let superseded = false;

  const harness: LifecycleHarness = {
    stateRoot,
    persistedRoot: created.persistedRoot,
    journal,
    clock,
    faults,
    mutex,
    backend: created.backend,
    config,
    service,
    reconcile: () =>
      new Reconciler({ journal, backend: created.backend, clock, config, faults }).run(),
    restart(): LifecycleHarness {
      superseded = true;
      journal.close();
      return build(options, stateRoot, created.persistedRoot, clock, faults);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (!superseded) journal.close();
      created.dispose();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
  return harness;
}

export function createLifecycleHarness(
  options: LifecycleHarnessOptions = {},
): LifecycleHarness {
  const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-lifecycle-"));
  return build(options, stateRoot, undefined, new TestClock(), new TestFaultInjector());
}

export const OWNER = "owner-dev";

/** A minimal valid `CreateSandboxRequest`. */
export function createRequest(
  operationId: string,
  overrides: Partial<CreateSandboxRequest> = {},
): CreateSandboxRequest {
  return {
    operationId,
    ...overrides,
  };
}

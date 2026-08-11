/**
 * `FakeBackend` — the deterministic, KVM-free backend of SPEC.md §5.
 *
 * "a deterministic `FakeBackend` (in-memory + tempdir) so the contract suite
 * runs without KVM. The fake doubles as the future smol-cloud adapter's
 * harness."
 *
 * ## Honest persistence model (§3 F1)
 *
 * "The VM runs in-process (libkrun). Daemon exit — clean or SIGKILL — kills
 * every guest. `Machine.connect(name)` restarts a `persistent: true` machine
 * ... with its disk intact."
 *
 * The fake splits itself along exactly that line:
 *
 * - **{@link FakeHost}** is the durable half — a tempdir holding one real
 *   directory per machine's disk. It outlives any number of `FakeBackend`
 *   instances, so `listDisks()` is a genuine filesystem observation.
 * - **`FakeBackend`** is the volatile half — the set of *running* machines
 *   lives only in memory.
 *
 * A daemon restart is therefore modelled honestly: construct a new
 * `FakeBackend` over the same `FakeHost` and every machine is `stopped` with
 * its disk intact, which is precisely what recovery (§8.4) must cope with.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeFileAtomicSync } from "../journal/db.js";
import type {
  DiskRecord,
  MachineHandle,
  MachineProbe,
  MachineRecord,
  MachineSpec,
  PortMapping,
  PortRecord,
  SandboxBackend,
} from "./types.js";

const DISKS_DIRNAME = "disks";
const META_FILENAME = "machine.json";

interface MachineMeta {
  readonly machineName: string;
  readonly cpus: number;
  readonly memoryMb: number;
  readonly storageGb: number;
  readonly ports: readonly PortMapping[];
}

/**
 * The durable half of the fake: a directory tree that survives `FakeBackend`
 * re-instantiation. Disposing it is the test's job.
 */
export class FakeHost {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
    mkdirSync(join(root, DISKS_DIRNAME), { recursive: true, mode: 0o700 });
  }

  /** A fresh host rooted in a new temporary directory. */
  static createTemp(prefix = "sandboxd-fakehost-"): FakeHost {
    return new FakeHost(mkdtempSync(join(tmpdir(), prefix)));
  }

  /** Re-attach to an existing host root (the "daemon restart" path). */
  static at(root: string): FakeHost {
    return new FakeHost(root);
  }

  diskPath(machineName: string): string {
    return join(this.root, DISKS_DIRNAME, machineName);
  }

  machineNames(): string[] {
    return readdirSync(join(this.root, DISKS_DIRNAME), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  }

  readMeta(machineName: string): MachineMeta | null {
    const file = join(this.diskPath(machineName), META_FILENAME);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as MachineMeta;
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/**
 * How a fake operation misbehaves.
 *
 * - `fail` — rejects with an opaque error (the daemon sanitizes it to
 *   `backend-failure`, §6.1).
 * - `hang` — never settles, modelling §8.5's `Machine.delete` that "can block
 *   on SDK-internal state" and §9.4's stream that survives SIGKILL. The
 *   caller's `Clock`-based bound is what resolves the situation.
 * - `null` — {@link SandboxBackend.connectMachine} reports "no such machine"
 *   even though a disk exists (a lost/renamed machine record).
 */
export type FakeFailureMode = "fail" | "hang" | "null";

export interface FakeBackendFailures {
  createMachine?: FakeFailureMode;
  connectMachine?: FakeFailureMode;
  probeMachine?: FakeFailureMode;
  stop?: FakeFailureMode;
  deleteMachine?: FakeFailureMode;
}

export type FakeFailureOperation = keyof FakeBackendFailures;

export interface FakeBackendOptions {
  readonly host: FakeHost;
  readonly version?: string;
  readonly failures?: FakeBackendFailures;
}

/** Distinguishes an injected backend fault from a genuine bug in a test. */
export class FakeBackendError extends Error {
  readonly operation: FakeFailureOperation;

  constructor(operation: FakeFailureOperation) {
    super(`fake backend failure injected at ${operation}`);
    this.name = "FakeBackendError";
    this.operation = operation;
  }
}

const NEVER: Promise<never> = new Promise<never>(() => {});

class FakeMachineHandle implements MachineHandle {
  readonly machineName: string;
  readonly #backend: FakeBackend;

  constructor(backend: FakeBackend, machineName: string) {
    this.#backend = backend;
    this.machineName = machineName;
  }

  stop(): Promise<void> {
    return this.#backend.stopMachine(this.machineName);
  }

  deleteMachine(): Promise<void> {
    return this.#backend.deleteMachine(this.machineName);
  }
}

export class FakeBackend implements SandboxBackend {
  readonly id = "fake" as const;
  readonly version: string;
  readonly host: FakeHost;

  /** Volatile: guests never survive a daemon restart (§3 F1/F2). */
  readonly #running = new Set<string>();
  readonly #failures: FakeBackendFailures;

  constructor(options: FakeBackendOptions) {
    this.host = options.host;
    this.version = options.version ?? "fake-1.0.0";
    this.#failures = { ...(options.failures ?? {}) };
  }

  // ---- failure injection --------------------------------------------------

  setFailure(operation: FakeFailureOperation, mode: FakeFailureMode | undefined): void {
    if (mode === undefined) delete this.#failures[operation];
    else this.#failures[operation] = mode;
  }

  clearFailures(): void {
    for (const key of Object.keys(this.#failures) as FakeFailureOperation[]) {
      delete this.#failures[key];
    }
  }

  #guard<T>(operation: FakeFailureOperation, allowNull = false): Promise<T> | undefined {
    const mode = this.#failures[operation];
    if (mode === undefined) return undefined;
    if (mode === "hang") return NEVER;
    if (mode === "fail") return Promise.reject(new FakeBackendError(operation));
    if (mode === "null" && allowNull) return Promise.resolve(null as T);
    return Promise.reject(new FakeBackendError(operation));
  }

  // ---- lifecycle ----------------------------------------------------------

  async createMachine(spec: MachineSpec): Promise<MachineHandle> {
    const injected = this.#guard<MachineHandle>("createMachine");
    if (injected !== undefined) return injected;

    const disk = this.host.diskPath(spec.machineName);
    if (existsSync(disk)) {
      // §7 makes `machine_name` unique in the journal; a collision here is a
      // daemon bug, not a caller error.
      throw new FakeBackendError("createMachine");
    }
    mkdirSync(disk, { recursive: true, mode: 0o700 });
    const meta: MachineMeta = {
      machineName: spec.machineName,
      cpus: spec.cpus,
      memoryMb: spec.memoryMb,
      storageGb: spec.storageGb,
      ports: [...spec.ports],
    };
    writeFileAtomicSync(join(disk, META_FILENAME), JSON.stringify(meta));
    this.#running.add(spec.machineName);
    return new FakeMachineHandle(this, spec.machineName);
  }

  /** §3 F1: connecting restarts a persistent machine from its disk. */
  async connectMachine(machineName: string): Promise<MachineHandle | null> {
    const injected = this.#guard<MachineHandle | null>("connectMachine", true);
    if (injected !== undefined) return injected;

    if (!existsSync(this.host.diskPath(machineName))) return null;
    this.#running.add(machineName);
    return new FakeMachineHandle(this, machineName);
  }

  async probeMachine(machineName: string): Promise<MachineProbe> {
    const injected = this.#guard<MachineProbe>("probeMachine");
    if (injected !== undefined) return injected;

    if (!existsSync(this.host.diskPath(machineName))) return "missing";
    return this.#running.has(machineName) ? "running" : "stopped";
  }

  machineHandle(machineName: string): MachineHandle {
    return new FakeMachineHandle(this, machineName);
  }

  /** @internal — reached through {@link MachineHandle.stop}. */
  async stopMachine(machineName: string): Promise<void> {
    const injected = this.#guard<void>("stop");
    if (injected !== undefined) return injected;
    this.#running.delete(machineName);
  }

  /** @internal — reached through {@link MachineHandle.deleteMachine}. */
  async deleteMachine(machineName: string): Promise<void> {
    const injected = this.#guard<void>("deleteMachine");
    if (injected !== undefined) return injected;
    this.#running.delete(machineName);
    // §8.5: idempotent, including on missing machines.
    rmSync(this.host.diskPath(machineName), { recursive: true, force: true });
  }

  // ---- inspection hooks (§5) ---------------------------------------------

  async listMachines(): Promise<MachineRecord[]> {
    const records: MachineRecord[] = [];
    for (const machineName of this.host.machineNames()) {
      const meta = this.host.readMeta(machineName);
      records.push({
        machineName,
        state: this.#running.has(machineName) ? "running" : "stopped",
        cpus: meta?.cpus ?? 0,
        memoryMb: meta?.memoryMb ?? 0,
        storageGb: meta?.storageGb ?? 0,
      });
    }
    return records;
  }

  async listDisks(): Promise<DiskRecord[]> {
    return this.host.machineNames().map((machineName) => ({
      machineName,
      path: this.host.diskPath(machineName),
      sizeGb: this.host.readMeta(machineName)?.storageGb ?? 0,
    }));
  }

  async listPorts(): Promise<PortRecord[]> {
    const records: PortRecord[] = [];
    for (const machineName of this.host.machineNames()) {
      for (const port of this.host.readMeta(machineName)?.ports ?? []) {
        records.push({ machineName, guest: port.guest, host: port.host });
      }
    }
    return records;
  }
}

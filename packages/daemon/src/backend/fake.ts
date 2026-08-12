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

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { JOB_ROOT, parseJobState } from "../commands/job-runner.js";
import { writeFileAtomicSync } from "../journal/db.js";
import type {
  DiskRecord,
  ExecOptions,
  ExecResult,
  ExecStream,
  ExecStreamEvent,
  ExecStreamOutcome,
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
const BOOT_ID_FILENAME = "boot-id";

/**
 * The guest directories the fake materializes inside each machine's disk, so
 * a guest-absolute path resolves to a real host path.
 */
const GUEST_DIRS = ["workspace", "run/sbx", "ws"] as const;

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

  /**
   * §9.2's `bootId`: a value that changes on every boot, so a pidfile written
   * before a stop/start can never be mistaken for a live one (§9.4's "bounded
   * decimal pgid + **matching bootId**").
   *
   * On a real guest this is `/proc/sys/kernel/random/boot_id`; the fake has no
   * kernel of its own, so it fabricates one per boot and stores it on the
   * disk, where the shim can read it and a restart can rotate it.
   */
  rotateBootId(machineName: string): string {
    const bootId = randomUUID();
    writeFileAtomicSync(join(this.diskPath(machineName), BOOT_ID_FILENAME), bootId);
    return bootId;
  }

  readBootId(machineName: string): string | null {
    const file = join(this.diskPath(machineName), BOOT_ID_FILENAME);
    if (!existsSync(file)) return null;
    return readFileSync(file, "utf8").trim();
  }

  /** Materialize the guest directory skeleton inside a machine's disk. */
  ensureGuestDirs(machineName: string): void {
    for (const dir of GUEST_DIRS) {
      mkdirSync(join(this.diskPath(machineName), dir), { recursive: true, mode: 0o700 });
    }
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
  /** §9.2: the launch itself fails or never returns a stream. */
  execStream?: FakeFailureMode;
  readFile?: FakeFailureMode;
  writeFile?: FakeFailureMode;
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

  readFile(path: string): Promise<Uint8Array> {
    return this.#backend.readFile(this.machineName, path);
  }

  writeFile(path: string, data: Uint8Array, mode?: number): Promise<void> {
    return this.#backend.writeFile(this.machineName, path, data, mode);
  }

  execStream(argv: readonly string[], options?: ExecOptions): Promise<ExecStream> {
    return this.#backend.execStream(this.machineName, argv, options);
  }

  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    return this.#backend.exec(this.machineName, argv, options);
  }

  run(_image: string, argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    return this.#backend.exec(this.machineName, argv, options);
  }
}

export class FakeBackend implements SandboxBackend {
  readonly id = "fake" as const;
  readonly version: string;
  readonly host: FakeHost;

  /** Volatile: guests never survive a daemon restart (§3 F1/F2). */
  readonly #running = new Set<string>();
  readonly #failures: FakeBackendFailures;
  #holdStreams = false;
  readonly #spawned = new Set<number>();
  readonly #managedProcessGroups = new Set<number>();
  readonly #heldReleases = new Set<() => void>();
  readonly #heldJobStates = new Map<string, Uint8Array>();

  constructor(options: FakeBackendOptions) {
    this.host = options.host;
    this.version = options.version ?? "fake-1.0.0";
    this.#failures = Object.assign({}, options.failures);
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
    this.host.ensureGuestDirs(spec.machineName);
    this.host.rotateBootId(spec.machineName);
    this.#running.add(spec.machineName);
    return new FakeMachineHandle(this, spec.machineName);
  }

  /** §3 F1: connecting restarts a persistent machine from its disk. */
  async connectMachine(machineName: string): Promise<MachineHandle | null> {
    const injected = this.#guard<MachineHandle | null>("connectMachine", true);
    if (injected !== undefined) return injected;

    if (!existsSync(this.host.diskPath(machineName))) return null;
    // Connecting restarts the machine (F1), which is a boot: §9.4's pidfile
    // check must not accept a pgid recorded before it.
    if (!this.#running.has(machineName)) {
      this.host.ensureGuestDirs(machineName);
      this.host.rotateBootId(machineName);
    }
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

  async readFile(machineName: string, path: string): Promise<Uint8Array> {
    const injected = this.#guard<Uint8Array>("readFile");
    if (injected !== undefined) return injected;
    const hostPath = guestToHost(this.host.diskPath(machineName), path);
    const held = this.#heldJobStates.get(hostPath);
    if (held !== undefined) return held.slice();
    return new Uint8Array(readFileSync(hostPath));
  }

  async writeFile(
    machineName: string,
    path: string,
    data: Uint8Array,
    mode = 0o600,
  ): Promise<void> {
    const injected = this.#guard<void>("writeFile");
    if (injected !== undefined) return injected;
    writeFileSync(guestToHost(this.host.diskPath(machineName), path), data, { mode });
  }

  // ---- exec (§9) ---------------------------------------------------------

  /**
   * The fake's "guest" filesystem root: the machine's disk directory. A
   * guest-absolute `/workspace/x` resolves to `<disk>/workspace/x`.
   */
  guestPathPrefix(machineName: string): string {
    return this.host.diskPath(machineName);
  }

  async bootId(machineName: string): Promise<string | null> {
    return this.host.readBootId(machineName);
  }

  /**
   * Hold managed-command settlement observation.
   *
   * This is the §9.4/§8.5 "unkillable stream" seam: "If signaling fails or the
   * stream survives SIGKILL, the command stays `cancel_requested` — the spec
   * deliberately claims **no** stronger mechanism". A real guest can reach
   * that state through SDK-internal state (A1 spike #3); the fake reaches it
   * on demand by holding streams and freezing each durable job-state snapshot
   * at the instant this seam is enabled. Test-only.
   *
   * Signalling execs (`/bin/kill`) are exempt: the hold models one stuck
   * command, not a guest that cannot run anything.
   */
  setStreamSettleHold(hold: boolean): void {
    this.#holdStreams = hold;
    if (hold) {
      this.#snapshotJobStates();
      return;
    }
    this.#heldJobStates.clear();
    // Releasing the hold settles anything that already closed while held —
    // otherwise the seam would be permanent rather than a state a daemon can
    // observe and then move past (§9.4's second stop escalates and succeeds).
    const pending = [...this.#heldReleases];
    this.#heldReleases.clear();
    for (const release of pending) release();
  }

  #snapshotJobStates(): void {
    this.#heldJobStates.clear();
    for (const machineName of this.host.machineNames()) {
      const jobsRoot = guestToHost(this.host.diskPath(machineName), JOB_ROOT);
      if (!existsSync(jobsRoot)) continue;
      for (const entry of readdirSync(jobsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const statePath = join(jobsRoot, entry.name, "state.json");
        if (!existsSync(statePath)) continue;
        this.#heldJobStates.set(statePath, new Uint8Array(readFileSync(statePath)));
      }
    }
  }

  /**
   * Run a real host child process as this machine's "guest".
   *
   * **The fake's guest is an unsandboxed host process. Tests only.** §12's
   * "project code never executes on the host" is a statement about real
   * backends; nothing here isolates anything, and `FakeBackend` must never be
   * selected outside the test suite. What it buys is that §9.2's shim, §9.4's
   * SIGTERM→SIGKILL escalation and §9.3's "closed without an exit" case are
   * exercised against a real kernel rather than a simulation of one.
   */
  async execStream(
    machineName: string,
    argv: readonly string[],
    options: ExecOptions = {},
  ): Promise<ExecStream> {
    const injected = this.#guard<ExecStream>("execStream");
    if (injected !== undefined) return injected;
    if (!existsSync(this.host.diskPath(machineName))) {
      throw new FakeBackendError("execStream");
    }
    if (argv.length === 0) throw new FakeBackendError("execStream");

    const root = this.guestPathPrefix(machineName);
    const cwd = options.cwd === undefined ? join(root, "workspace") : guestToHost(root, options.cwd);
    mkdirSync(cwd, { recursive: true, mode: 0o700 });

    const [program, ...args] = argv;
    if (program === undefined) throw new FakeBackendError("execStream");

    const child = spawn(program, args, {
      cwd,
      // A minimal, daemon-owned base environment (§9.2). §9.1's denylist has
      // already rejected the names that could subvert the shim.
      env: Object.assign({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root }, options.env),
      // §3 F3 / §9.2: the process must lead its own process group so the
      // shim's `$$` is a signalable pgid.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (child.pid !== undefined) this.#spawned.add(child.pid);
    // The hold models a guest whose *command* stream will not settle (§9.4).
    // The daemon's own signalling exec must still work, or the seam would be
    // simulating a broken exec facility rather than an unkillable command.
    const isUtility = argv[0] === "/bin/kill";
    return makeChildStream(
      child,
      () => this.#holdStreams && !isUtility,
      (release) => this.#heldReleases.add(release),
    );
  }

  async exec(
    machineName: string,
    argv: readonly string[],
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    if (this.#holdStreams && isProcessLivenessProbe(argv)) {
      // A frozen running snapshot is not enough to withhold settlement:
      // CommandService also treats a missing runner as terminal proof. While
      // this seam is active, keep that second observation unavailable too.
      return {
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    }
    const stream = await this.execStream(machineName, argv, options);
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    let exitCode: number | null = null;
    for await (const event of stream.events) {
      if (event.kind === "stdout") stdout.push(event.data);
      else if (event.kind === "stderr") stderr.push(event.data);
      else if (event.kind === "exit") exitCode = event.exitCode;
    }
    const settled = await stream.settled;
    exitCode ??= settled.exitCode;
    const result = {
      exitCode: exitCode ?? 255,
      stdout: joinBytes(stdout),
      stderr: joinBytes(stderr),
    };
    if (argv[3] === "sandboxd-job-launch" && result.exitCode === 0) {
      const statePath = argv[7];
      if (statePath !== undefined) {
        try {
          const state = parseJobState(readFileSync(statePath));
          if (state.state === "running") this.#managedProcessGroups.add(state.child.pid);
        } catch {
          // CommandService will reject the same missing or malformed state.
        }
      }
    }
    return result;
  }

  /**
   * SIGKILL every process group this backend has spawned, including the
   * command groups created by the durable job runner.
   *
   * Test hygiene, not a spec behaviour: the fake's "guest" processes are real
   * host processes in real process groups (that is the point — §9.4's
   * escalation is exercised against a real kernel), so a test that ends while
   * one is looping would leak it. Never called by daemon code.
   */
  reapAll(): void {
    const processGroups = new Set([...this.#spawned, ...this.#managedProcessGroups]);
    for (const pid of processGroups) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    this.#spawned.clear();
    this.#managedProcessGroups.clear();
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

// --------------------------------------------------------------------------
// Child-process plumbing
// --------------------------------------------------------------------------

/** Resolve a guest-absolute path inside a machine's disk directory. */
function guestToHost(root: string, guestPath: string): string {
  if (!guestPath.startsWith("/")) throw new Error("guest path must be absolute");
  const target = resolve(root, `.${guestPath}`);
  const fromRoot = relative(root, target);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith("../") || isAbsolute(fromRoot)) {
    throw new Error("guest path escapes machine root");
  }
  return target;
}

/**
 * Adapt a Node child process to {@link ExecStream}.
 *
 * The event queue is unbounded here on purpose: §9.5's bounds belong to the
 * daemon's spool and its per-subscriber queues, and a backend that silently
 * dropped output would make "no gap, no duplicate" unachievable above it.
 */
function makeChildStream(
  child: import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>,
  holdOpen: () => boolean,
  onHeld: (release: () => void) => void,
): ExecStream {
  const pending: ExecStreamEvent[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  let settleOutcome: ExecStreamOutcome | null = null;
  let resolveSettled!: (outcome: ExecStreamOutcome) => void;
  const settled = new Promise<ExecStreamOutcome>((resolve) => {
    resolveSettled = resolve;
  });

  const push = (event: ExecStreamEvent): void => {
    pending.push(event);
    notify?.();
  };

  child.stdout.on("data", (chunk: Buffer) => push({ kind: "stdout", data: new Uint8Array(chunk) }));
  child.stderr.on("data", (chunk: Buffer) => push({ kind: "stderr", data: new Uint8Array(chunk) }));

  const settle = (exitCode: number | null): void => {
    if (settleOutcome !== null) return;
    closed = true;
    settleOutcome = { exitCode };
    resolveSettled(settleOutcome);
    notify?.();
  };

  child.on("close", (code: number | null) => {
    // §9.3: an exit event exists only when an exit was *observed*. A process
    // killed by a signal closes its stream without one, which is exactly the
    // §9.4 cancellation path.
    const exitCode = code === null ? null : clampExitCode(code);
    if (exitCode !== null) push({ kind: "exit", exitCode });
    if (holdOpen()) {
      // §9.4 unkillable-stream seam: defer, but stay releasable.
      onHeld(() => settle(exitCode));
      return;
    }
    settle(exitCode);
  });

  child.on("error", () => {
    if (holdOpen()) {
      onHeld(() => settle(null));
      return;
    }
    settle(null);
  });

  const events: AsyncIterable<ExecStreamEvent> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (pending.length > 0) yield pending.shift()!;
        if (closed) return;
        await new Promise<void>((resolve) => {
          notify = () => {
            notify = null;
            resolve();
          };
        });
      }
    },
  };

  return {
    events,
    settled,
    close(): void {
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null);
    },
  };
}

function isProcessLivenessProbe(argv: readonly string[]): boolean {
  return argv.length === 3 && argv[0] === "/bin/kill" && argv[1] === "-0";
}

/** §6.3 bounds `exitCode` to 0–255; POSIX wait statuses already are. */
function clampExitCode(code: number): number {
  return Math.max(0, Math.min(255, Math.trunc(code)));
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

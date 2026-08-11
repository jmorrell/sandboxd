/**
 * The internal `SandboxBackend` interface. SPEC.md §5.
 *
 * "`packages/daemon` defines an internal `SandboxBackend` interface with two
 * milestone-one implementations: `SmolLocalBackend` and a deterministic
 * `FakeBackend` (in-memory + tempdir) so the contract suite runs without KVM.
 * The fake doubles as the future smol-cloud adapter's harness."
 *
 * It is deliberately *not* the protocol. Nothing here crosses the wire; the
 * daemon owns policy, journaling, quotas and cleanup (§1) and the backend owns
 * VM mechanics only.
 *
 * ## Shaped by the measured facts of §3
 *
 * - **F1** the VM runs in-process and dies with the daemon;
 *   `connectMachine` restarts a `persistent: true` machine from its disk.
 * - **F2/F3** running processes never survive; nothing here models them.
 * - **F4** `Machine.stop()` blocks while an `execStream` is active — so `stop`
 *   is a promise the *caller* bounds (§9.4's 10 s), never a hard abort.
 * - **F8** port mappings are fixed at create and bind loopback only, hence
 *   `ports` on {@link MachineSpec} and nowhere else.
 * - **F9** the caller chooses the machine name (`sbx-<displayName>`, §7).
 *
 * Workspace archive bytes cross this boundary through `readFile` and
 * `writeFile`. Archive validation and generation switching remain daemon
 * policy, not backend behavior.
 */

/** §11/§F8: a loopback port mapping fixed at machine creation. */
export interface PortMapping {
  readonly guest: number;
  readonly host: number;
}

/** What `create` hands the backend. §7 supplies `machineName`. */
export interface MachineSpec {
  readonly machineName: string;
  /** Daemon-owned image selection; callers never supply this. */
  readonly image: string;
  /** Daemon-owned network policy. */
  readonly network: "disabled" | "unrestricted";
  readonly cpus: number;
  readonly memoryMb: number;
  readonly storageGb: number;
  readonly ports: readonly PortMapping[];
}

/**
 * Result of {@link SandboxBackend.probeMachine}.
 *
 * `missing` is a first-class answer, not an error: §8.4 pass 3 branches on it
 * ("if it exists ... otherwise delete any discovered machine") and §8.5 makes
 * destroy idempotent "including on missing machines".
 */
export type MachineProbe = "running" | "stopped" | "missing";

/**
 * One event from a raw exec stream.
 *
 * §3 F5: "`execStream` events are `{kind, data}` with **no sequence
 * numbers**." Sequencing is daemon business (§9.5) and deliberately absent
 * here, so a backend can never invent an ordering the journal disagrees with.
 */
export type ExecStreamEvent =
  | { readonly kind: "stdout" | "stderr"; readonly data: Uint8Array }
  | { readonly kind: "exit"; readonly exitCode: number }
  | { readonly kind: "error" };

/** How a raw exec stream ended. */
export interface ExecStreamOutcome {
  /**
   * The exit code, or `null` when the stream closed without one — a process
   * killed by a signal, a transport that dropped, a guest that vanished. §9.3
   * turns that distinction into `interrupted`/`outcome-unknown` versus a
   * terminal exit, and "never inferred success" depends on the backend being
   * honest here.
   */
  readonly exitCode: number | null;
}

/**
 * A live foreground exec stream. Holding this object keeps that foreground
 * operation active and occupies the local embedded runtime's machine lock.
 * A1.7 separately verifies the narrow, daemon-owned `setsid ... &` supervisor
 * launch; arbitrary user commands do not get that detachment behavior.
 */
export interface ExecStream {
  readonly events: AsyncIterable<ExecStreamEvent>;
  /** Resolves when the stream closes, whatever the reason. Never rejects. */
  readonly settled: Promise<ExecStreamOutcome>;
  /**
   * Stop consuming and release local resources.
   *
   * Explicitly **not** a kill: §9.4 requires termination to go through a
   * signal delivered to the process group by an exec of `kill` with argv, and
   * §9.4/§8.5 are built on the fact that a stream can outlive the daemon's
   * wish to be rid of it.
   */
  close(): void;
}

export interface ExecOptions {
  /** Guest-absolute working directory (§9.1: at or below `/workspace`). */
  readonly cwd?: string;
  /** Environment for the process. §9.1's denylist is enforced before this. */
  readonly env?: Readonly<Record<string, string>>;
  /** Passed to the local SDK; its timeout is the only effective hard bound. */
  readonly timeoutSeconds?: number;
}

/** Result of one short, buffered control operation in the guest. */
export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/**
 * A dumb handle to one machine.
 *
 * Deliberately dumb: it carries no timeout, no retry, and no state. §8.5's
 * "30 s bound on `Machine.delete` is a timer on the daemon's promise, not an
 * abort of the native call" — so the bound belongs to the caller (the
 * lifecycle service), and a late return is simply ignored. Putting it here
 * would make every backend re-implement the same policy.
 */
export interface MachineHandle {
  readonly machineName: string;
  /** §8.5: terminates guest execution, retains the persistent disk. */
  stop(): Promise<void>;
  /** §8.5: removes the machine and its disk. Idempotent. */
  deleteMachine(): Promise<void>;

  /** Read one guest file without exposing a backend host path. */
  readFile(path: string): Promise<Uint8Array>;
  /** Write one guest file without exposing a backend host path. */
  writeFile(path: string, data: Uint8Array, mode?: number): Promise<void>;

  /**
   * Run a short control operation and collect its output.
   *
   * User commands are launched detached by daemon-owned code and are never
   * held open through this call. This primitive is for launch, polling and
   * signalling only.
   */
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;

  /** Run a short control operation inside an OCI image (local target). */
  run(image: string, argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;

  /**
   * Run `argv` in the guest and hand back its raw stream (§3 F3/F5).
   *
   * This is the *primitive*: no shim, no handshake, no sequencing, no
   * timeouts. Everything §9.2–§9.5 specifies is daemon-side logic layered on
   * top, which is what lets the command runtime port from `FakeBackend` to
   * `SmolLocalBackend` unchanged.
   *
   * The backend must guarantee the process is a **process-group leader**, so
   * the §9.2 shim's `$$` is a signalable pgid (§9.4). `FakeBackend` gets that
   * from a detached spawn; a guest backend gets it from `setsid` in the argv
   * it hands the SDK.
   */
  execStream(argv: readonly string[], options?: ExecOptions): Promise<ExecStream>;
}

// --------------------------------------------------------------------------
// Inspection hooks (§5; acceptance steps 12 and 14 per §16)
// --------------------------------------------------------------------------

export interface MachineRecord {
  readonly machineName: string;
  readonly state: "running" | "stopped";
  readonly cpus: number;
  readonly memoryMb: number;
  readonly storageGb: number;
}

export interface DiskRecord {
  readonly machineName: string;
  /** Where the backend keeps the persistent disk. Host detail; never on the wire. */
  readonly path: string;
  readonly sizeGb: number;
}

export interface PortRecord {
  readonly machineName: string;
  readonly guest: number;
  readonly host: number;
}

/**
 * The internal `SandboxBackend`.
 *
 * `listMachines` / `listDisks` / `listPorts` are the §5 **backend inspection
 * hooks**: "backend inspection hooks (enumerate machines/disks/ports) used by
 * acceptance steps 9, 12, and 14", and §16 step 14 requires retention to be
 * "verified with backend inspection hooks — machines/disks enumerated through
 * the SDK, ports probed ... rather than 'RPC targets released'".
 *
 * They are constructor-visible to the acceptance suite and **never** reachable
 * over RPC — the same rule §5 states for the `Clock` and `FaultInjector`.
 */
export interface SandboxBackend {
  readonly id: "smol-local" | "fake";
  /**
   * §14: milestone one "does not claim a pinned guest image": the pin is the
   * exact `smolmachines` version, surfaced through
   * `BackendCapabilities.backend.version` (§6.4).
   */
  readonly version: string;

  createMachine(spec: MachineSpec): Promise<MachineHandle>;

  /**
   * §3 F1: "`Machine.connect(name)` restarts a `persistent: true` machine in
   * ~300 ms with its disk intact." Connecting therefore *starts* the machine —
   * it is `start`'s effect (§8.5) and recovery pass 5's reconnect.
   *
   * Returns `null` when no such machine exists. §8.4 pass 3 needs that
   * distinction to decide between `ready` and `failed`.
   */
  connectMachine(machineName: string): Promise<MachineHandle | null>;

  /** Read the machine's state without starting it. */
  probeMachine(machineName: string): Promise<MachineProbe>;

  /**
   * The guest path prefix this backend maps `/workspace` and `/run` onto, if
   * any. `null` for a real guest, where those paths are literal.
   *
   * §9.4 needs the pidfile path the shim wrote, and `FakeBackend` runs the
   * "guest" as a host process whose filesystem root is its disk directory.
   * Exposing the mapping keeps the daemon's path arithmetic identical for
   * both backends: it always computes guest-absolute paths and asks the
   * backend to resolve them.
   */
  guestPathPrefix(machineName: string): string | null;

  /**
   * The machine's current boot identity (§9.2, §9.4).
   *
   * §9.4 only trusts a pidfile whose recorded bootId matches the machine's
   * current one, so a pgid written before a stop/start can never be signalled
   * after it. `FakeBackend` fabricates one per boot; a guest backend reads
   * `/proc/sys/kernel/random/boot_id`. `null` means the machine is gone.
   */
  bootId(machineName: string): Promise<string | null>;

  /**
   * A handle for an existing machine **without** starting it.
   *
   * Addition to the minimal interface, with rationale: `stop` and `destroy`
   * need a handle, and obtaining one through {@link connectMachine} would
   * boot the guest they are about to tear down (F1). Since the handle is dumb
   * (see {@link MachineHandle}) it costs nothing to hand out, and calls on a
   * missing machine resolve as no-ops — which is exactly §8.5's "Destroy is
   * idempotent, including on missing machines".
   */
  machineHandle(machineName: string): MachineHandle;

  // ---- inspection hooks (§5) ---------------------------------------------
  listMachines(): Promise<MachineRecord[]>;
  listDisks(): Promise<DiskRecord[]>;
  listPorts(): Promise<PortRecord[]>;
}

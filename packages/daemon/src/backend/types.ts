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
 * ## Deliberately absent (seams for later steps)
 *
 * Command execution (`execStream`, the §9.2 shim handshake, signals) and
 * workspace transfer (§10) are **not** on this interface yet. They arrive with
 * implementation-order steps 5 and 6; adding them is a pure extension because
 * every method here is machine-scoped and none of them assume a process model.
 */

/** §11/§F8: a loopback port mapping fixed at machine creation. */
export interface PortMapping {
  readonly guest: number;
  readonly host: number;
}

/** What `create` hands the backend. §7 supplies `machineName`. */
export interface MachineSpec {
  readonly machineName: string;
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

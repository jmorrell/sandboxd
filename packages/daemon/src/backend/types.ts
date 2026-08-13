
/**
 * Internal boundary between durable daemon policy and machine mechanics.
 * Lifecycle transitions, idempotency, fencing, timeouts, command sequencing,
 * archive validation and retention remain above this interface.
 */

export interface PortMapping {
  readonly guest: number;
  readonly host: number;
}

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

export type MachineProbe = "running" | "stopped" | "missing";

export type ExecStreamEvent =
  | { readonly kind: "stdout" | "stderr"; readonly data: Uint8Array }
  | { readonly kind: "exit"; readonly exitCode: number }
  | { readonly kind: "error" };

/** How a raw exec stream ended. */
export interface ExecStreamOutcome {
  readonly exitCode: number | null;
}

/**
 * A live foreground exec stream. Holding this object keeps that foreground
 * operation active and occupies the local embedded runtime's machine lock.
 * Only the daemon-owned supervisor launch is detached; arbitrary user commands
 * do not receive that behavior.
 */
export interface ExecStream {
  readonly events: AsyncIterable<ExecStreamEvent>;
  /** Resolves when the stream closes, whatever the reason. Never rejects. */
  readonly settled: Promise<ExecStreamOutcome>;
  close(): void;
}

export interface ExecOptions {
  readonly cwd?: string;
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

/** Internal signal used when a bounded guest-file read would exceed its cap. */
export class FileTooLargeError extends Error {
  constructor() {
    super("guest file exceeds the requested bound");
    this.name = "FileTooLargeError";
  }
}

export interface MachineHandle {
  readonly machineName: string;
  stop(): Promise<void>;
  deleteMachine(): Promise<void>;

  /**
   * Read one guest file without exposing a backend host path. When a bound is
   * supplied, implementations must reject an oversized file before returning
   * its bytes (and therefore before allocating an unbounded payload).
   */
  readFile(path: string, maxBytes?: number): Promise<Uint8Array>;
  /** Write one guest file without exposing a backend host path. */
  writeFile(path: string, data: Uint8Array, mode?: number): Promise<void>;
  /** Resolve an existing guest path through symlinks without a shell. */
  realpath(path: string): Promise<string>;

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
   * Start a raw foreground process stream. The backend supplies bytes and a
   * truthful observed exit code but no sequencing, retries or supervision.
   * The process must lead a signalable process group so daemon cancellation
   * can target the complete guest command tree.
   */
  execStream(argv: readonly string[], options?: ExecOptions): Promise<ExecStream>;
}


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

export interface SandboxBackend {
  readonly id: "smol-local" | "fake";
  readonly version: string;

  createMachine(spec: MachineSpec): Promise<MachineHandle>;

  /** Connect to and start a persistent machine, or return null if it is absent. */
  connectMachine(machineName: string): Promise<MachineHandle | null>;

  /** Read the machine's state without starting it. */
  probeMachine(machineName: string): Promise<MachineProbe>;

  guestPathPrefix(machineName: string): string | null;

  /**
   * Return the current boot identity. Cancellation accepts a recorded process
   * group only when its boot identity still matches, preventing stale pidfiles
   * from signalling a process created after restart.
   */
  bootId(machineName: string): Promise<string | null>;

  /** Obtain a handle without starting the machine. */
  machineHandle(machineName: string): MachineHandle;

  listMachines(): Promise<MachineRecord[]>;
  listDisks(): Promise<DiskRecord[]>;
  listPorts(): Promise<PortRecord[]>;
}

import { Machine, SmolError, type ExecEvent } from "smolmachines";

import type {
  DiskRecord,
  ExecOptions,
  ExecResult,
  ExecStream,
  ExecStreamEvent,
  MachineHandle,
  MachineProbe,
  MachineRecord,
  MachineSpec,
  PortRecord,
  SandboxBackend,
} from "./types.js";
import { FileTooLargeError } from "./types.js";

const LOCAL = Object.freeze({ target: "local" as const });
export const SMOLMACHINES_VERSION = "1.7.7";

interface SmolExecOptions {
  workdir?: string;
  env?: Record<string, string>;
  timeout?: number;
}

/**
 * Thin adapter over the public smolmachines 1.7.7 API.
 *
 * The SDK cannot open a stopped machine without starting it. After a daemon
 * restart, a probe or lifecycle call may therefore briefly start a persistent
 * machine before stopping or deleting it. This is an implementation limitation;
 * the adapter never reads smolvm's private database or shells out to its CLI.
 */
export class SmolLocalBackend implements SandboxBackend {
  readonly id = "smol-local" as const;
  readonly version = SMOLMACHINES_VERSION;

  readonly #machines = new Map<string, Machine>();
  readonly #specs = new Map<string, MachineSpec>();

  async createMachine(spec: MachineSpec): Promise<MachineHandle> {
    const machine = await Machine.create(
      {
        name: spec.machineName,
        image: spec.image,
        persistent: true,
        resources: {
          cpus: spec.cpus,
          memoryMb: spec.memoryMb,
          storageGb: spec.storageGb,
          network: spec.network === "unrestricted",
        },
        ports: spec.ports.map(({ host, guest }) => ({ host, guest })),
      },
      LOCAL,
    );
    // Image-backed persistent exec runs inside `spec.image` in 1.7.7, but
    // create records the image reference without pulling it. Pull before the
    // handle becomes visible so the first exec cannot fail with `image not
    // found`, and compensate here so direct backend callers cannot leak the
    // newly-created record on a pull failure.
    try {
      await machine.pullImage(spec.image);
    } catch (error) {
      await machine.delete().catch(() => undefined);
      throw error;
    }
    this.#machines.set(spec.machineName, machine);
    this.#specs.set(spec.machineName, spec);
    return new SmolMachineHandle(this, spec.machineName);
  }

  async connectMachine(machineName: string): Promise<MachineHandle | null> {
    try {
      const cached = this.#machines.get(machineName);
      if (cached === undefined) {
        await this.#machine(machineName);
      } else if (normalizeState(await cached.state()) !== "running") {
        // `Machine.connect` starts a persisted machine, but our cached handle
        // remains stopped after `stop()`. Explicitly restart that handle so a
        // same-process stop/connect has the same semantics as recovery.
        await cached.start();
      }
      return new SmolMachineHandle(this, machineName);
    } catch (error) {
      if (error instanceof SmolError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }

  async probeMachine(machineName: string): Promise<MachineProbe> {
    const cached = this.#machines.get(machineName);
    if (cached !== undefined) return normalizeState(await cached.state());

    // Public 1.7.7 has no non-starting open/probe. Connecting is the only
    // supported way to distinguish a stopped record from a missing one.
    const connected = await this.connectMachine(machineName);
    return connected === null ? "missing" : "running";
  }

  machineHandle(machineName: string): MachineHandle {
    return new SmolMachineHandle(this, machineName);
  }

  guestPathPrefix(_machineName: string): null {
    return null;
  }

  async bootId(machineName: string): Promise<string | null> {
    try {
      const result = await (await this.#machine(machineName)).exec([
        "/bin/sh",
        "-c",
        "cat /proc/sys/kernel/random/boot_id",
      ], { timeout: 10 });
      return result.exitCode === 0 ? result.stdout.trim() || null : null;
    } catch (error) {
      if (error instanceof SmolError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }

  async stopMachine(machineName: string): Promise<void> {
    try {
      const machine = await this.#machine(machineName);
      await machine.stop();
    } catch (error) {
      if (!(error instanceof SmolError && error.code === "NOT_FOUND")) throw error;
    }
  }

  async deleteMachine(machineName: string): Promise<void> {
    try {
      const machine = await this.#machine(machineName);
      await machine.delete();
    } catch (error) {
      if (!(error instanceof SmolError && error.code === "NOT_FOUND")) throw error;
    } finally {
      this.#machines.delete(machineName);
      this.#specs.delete(machineName);
    }
  }

  async readFile(machineName: string, path: string, maxBytes?: number): Promise<Uint8Array> {
    if (maxBytes !== undefined) {
      // The SDK's binary read has no range/size argument. Ask the guest for
      // the size first, so an oversized file is rejected before readFile
      // allocates and transfers its contents. The path remains a separate
      // argv element and is never interpreted by a shell.
      const size = await this.exec(machineName, ["/usr/bin/wc", "-c", "--", path], {
        timeoutSeconds: 10,
      });
      if (size.exitCode !== 0) throw new Error("guest file stat failed");
      const match = new TextDecoder().decode(size.stdout).trim().match(/^([0-9]+)(?:\s|$)/u);
      if (match === null || Number(match[1]) > maxBytes) throw new FileTooLargeError();
    }
    return new Uint8Array(await (await this.#machine(machineName)).readFile(path));
  }

  async writeFile(
    machineName: string,
    path: string,
    data: Uint8Array,
    mode?: number,
  ): Promise<void> {
    await (await this.#machine(machineName)).writeFile(path, data, mode);
  }

  async realpath(machineName: string, path: string): Promise<string> {
    const result = await this.exec(machineName, ["/usr/bin/realpath", "-e", "--", path], {
      timeoutSeconds: 10,
    });
    if (result.exitCode !== 0) throw new Error("guest path resolution failed");
    return new TextDecoder().decode(result.stdout).trim();
  }

  async execStream(
    machineName: string,
    argv: readonly string[],
    options: ExecOptions = {},
  ): Promise<ExecStream> {
    const machine = await this.#machine(machineName);
    const execOptions: SmolExecOptions = {};
    if (options.cwd !== undefined) execOptions.workdir = options.cwd;
    if (options.env !== undefined) execOptions.env = { ...options.env };
    if (options.timeoutSeconds !== undefined) execOptions.timeout = options.timeoutSeconds;
    const raw = machine.execStream([...argv], execOptions);

    let resolveSettled!: (value: { exitCode: number | null }) => void;
    const settled = new Promise<{ exitCode: number | null }>((resolve) => {
      resolveSettled = resolve;
    });
    let exitCode: number | null = null;
    let finished = false;

    const events: AsyncIterable<ExecStreamEvent> = {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const event of raw) {
            const mapped = mapEvent(event);
            if (mapped.kind === "exit") exitCode = mapped.exitCode;
            yield mapped;
          }
        } finally {
          if (!finished) {
            finished = true;
            resolveSettled({ exitCode });
          }
        }
      },
    };

    return {
      events,
      settled,
      close(): void {
        // The SDK can queue return() behind the live operation. Do not await it
        // or claim that closing the stream interrupts the guest process.
        void raw.return(undefined).catch(() => undefined);
      },
    };
  }

  async exec(
    machineName: string,
    argv: readonly string[],
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    const execOptions: SmolExecOptions = {};
    if (options.cwd !== undefined) execOptions.workdir = options.cwd;
    if (options.env !== undefined) execOptions.env = { ...options.env };
    if (options.timeoutSeconds !== undefined) execOptions.timeout = options.timeoutSeconds;
    const result = await (await this.#machine(machineName)).exec([...argv], execOptions);
    return {
      exitCode: result.exitCode,
      stdout: new TextEncoder().encode(result.stdout),
      stderr: new TextEncoder().encode(result.stderr),
    };
  }

  async run(
    machineName: string,
    image: string,
    argv: readonly string[],
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    const runOptions: SmolExecOptions = {};
    if (options.cwd !== undefined) runOptions.workdir = options.cwd;
    if (options.env !== undefined) runOptions.env = { ...options.env };
    if (options.timeoutSeconds !== undefined) runOptions.timeout = options.timeoutSeconds;
    const result = await (await this.#machine(machineName)).run(image, [...argv], runOptions);
    return {
      exitCode: result.exitCode,
      stdout: new TextEncoder().encode(result.stdout),
      stderr: new TextEncoder().encode(result.stderr),
    };
  }

  async listMachines(): Promise<MachineRecord[]> {
    throw inspectionUnsupported();
  }

  async listDisks(): Promise<DiskRecord[]> {
    throw inspectionUnsupported();
  }

  async listPorts(): Promise<PortRecord[]> {
    throw inspectionUnsupported();
  }

  async #machine(machineName: string): Promise<Machine> {
    const cached = this.#machines.get(machineName);
    if (cached !== undefined) return cached;
    const machine = await Machine.connect(machineName, LOCAL);
    this.#machines.set(machineName, machine);
    return machine;
  }
}

class SmolMachineHandle implements MachineHandle {
  constructor(
    readonly backend: SmolLocalBackend,
    readonly machineName: string,
  ) {}

  stop(): Promise<void> {
    return this.backend.stopMachine(this.machineName);
  }

  deleteMachine(): Promise<void> {
    return this.backend.deleteMachine(this.machineName);
  }

  readFile(path: string, maxBytes?: number): Promise<Uint8Array> {
    return this.backend.readFile(this.machineName, path, maxBytes);
  }

  writeFile(path: string, data: Uint8Array, mode?: number): Promise<void> {
    return this.backend.writeFile(this.machineName, path, data, mode);
  }

  realpath(path: string): Promise<string> {
    return this.backend.realpath(this.machineName, path);
  }

  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    return this.backend.exec(this.machineName, argv, options);
  }

  run(image: string, argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    return this.backend.run(this.machineName, image, argv, options);
  }

  execStream(argv: readonly string[], options?: ExecOptions): Promise<ExecStream> {
    return this.backend.execStream(this.machineName, argv, options);
  }
}

function mapEvent(event: ExecEvent): ExecStreamEvent {
  switch (event.kind) {
    case "stdout":
    case "stderr":
      return { kind: event.kind, data: new TextEncoder().encode(event.data) };
    case "exit":
      return { kind: "exit", exitCode: event.exitCode };
    case "error":
      return { kind: "error" };
  }
}

function normalizeState(state: string): MachineProbe {
  return state === "running" || state === "started" ? "running" : "stopped";
}

function inspectionUnsupported(): Error {
  return new Error("smolmachines 1.7.7 does not expose complete machine enumeration");
}

/**
 * The daemon assembly. SPEC.md §5, §8.4, §12.
 *
 * Startup order is not arbitrary — §8.4 requires reconciliation to run before
 * the daemon serves anything:
 *
 * 1. state root (0700) and journal (§8.1);
 * 2. dev grant (§12), created on first start;
 * 3. backend construction;
 * 4. **`Reconciler.run()`** — every repair lands before a client can observe
 *    an unreconciled state (§8.4);
 * 5. capability object built and validated (§6.4);
 * 6. RPC listener accepts connections (§6.2).
 *
 * Everything is constructor-injected, so a test assembles the same daemon with
 * a `TestClock` and a `TestFaultInjector` (§5) and drives it over a real
 * socket.
 */

import { FakeBackend, FakeHost } from "./backend/fake.js";
import type { SandboxBackend } from "./backend/types.js";
import { ensureDevGrant } from "./auth/grant.js";
import type { Clock } from "./clock.js";
import { SystemClock } from "./clock.js";
import type { DaemonConfig } from "./config.js";
import { createDaemonConfig } from "./config.js";
import type { FaultInjector } from "./faults.js";
import { NoopFaultInjector } from "./faults.js";
import { Journal } from "./journal/db.js";
import type { ReconcileReport } from "./recovery/reconcile.js";
import { Reconciler } from "./recovery/reconcile.js";
import { buildCapabilities } from "./rpc/capabilities.js";
import type { RpcListen, RpcServerHandle } from "./rpc/server.js";
import { startRpcServer } from "./rpc/server.js";
import type { RpcContext } from "./rpc/targets.js";
import { SandboxService } from "./sandboxes/service.js";
import { SessionMutex } from "./sessions/mutex.js";

/** §6.2: the default listener path inside the state root. */
export const RPC_SOCKET_FILENAME = "rpc.sock";

/**
 * Which backend to construct.
 *
 * `fake` is the default until implementation-order step 5 lands
 * `SmolLocalBackend` — and §17 puts the A1 spike #3 *before* it, so claiming a
 * smol backend now would be claiming behaviour nobody has measured. The switch
 * exists so that step is a one-line change here.
 */
export type BackendKind = "fake" | "smol-local";

export interface DaemonOptions {
  readonly config: DaemonConfig;
  readonly backendKind?: BackendKind;
  /** Supply a backend directly (tests, or a future smol adapter). */
  readonly backend?: SandboxBackend;
  readonly clock?: Clock;
  readonly faults?: FaultInjector;
  readonly listen?: RpcListen;
  /** Skip §8.4 reconciliation. Tests only; never in production. */
  readonly skipRecovery?: boolean;
}

export interface Daemon {
  readonly config: DaemonConfig;
  readonly journal: Journal;
  readonly service: SandboxService;
  readonly backend: SandboxBackend;
  readonly grant: string;
  /** Populated by `start()`. */
  readonly recovery: ReconcileReport | null;
  readonly rpc: RpcServerHandle | null;
  start(): Promise<Daemon>;
  stop(): Promise<void>;
}

function constructBackend(options: DaemonOptions): SandboxBackend {
  if (options.backend !== undefined) return options.backend;
  const kind = options.backendKind ?? "fake";
  if (kind === "smol-local") {
    // §17 step 5, gated on A1 spike #3 (§15) which "gate[s] the teardown
    // semantics". Refusing is the honest answer; approximating is not (§3.1).
    throw new Error("the smol-local backend is not implemented yet (implementation step 5)");
  }
  return new FakeBackend({ host: FakeHost.at(options.config.stateRoot) });
}

export function createDaemon(options: DaemonOptions): Daemon {
  const clock = options.clock ?? new SystemClock();
  const faults = options.faults ?? NoopFaultInjector;
  const config = options.config;

  const journal = Journal.open({ stateRoot: config.stateRoot });
  const grant = ensureDevGrant(config.stateRoot);
  const backend = constructBackend(options);
  const mutex = new SessionMutex();
  const service = new SandboxService({ journal, clock, faults, mutex, backend, config });

  const listen: RpcListen =
    options.listen ?? { kind: "unix", socketPath: `${config.stateRoot}/${RPC_SOCKET_FILENAME}` };

  let recovery: ReconcileReport | null = null;
  let rpc: RpcServerHandle | null = null;
  let stopped = false;

  const daemon: Daemon = {
    config,
    journal,
    service,
    backend,
    grant,
    get recovery() {
      return recovery;
    },
    get rpc() {
      return rpc;
    },
    async start(): Promise<Daemon> {
      // §8.4: reconciliation runs before anything can connect.
      if (options.skipRecovery !== true) {
        recovery = await new Reconciler({ journal, backend, clock, config, faults }).run();
      }

      const context: RpcContext = {
        journal,
        service,
        clock,
        // Validated here, so an incoherent claim fails startup (§6.4).
        capabilities: buildCapabilities(backend, config),
        grant,
      };
      rpc = await startRpcServer({ context, clock, listen });
      return daemon;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      if (rpc !== null) await rpc.close();
      journal.close();
    },
  };

  return daemon;
}

/**
 * Process entrypoint: build a daemon from the environment, start it, and shut
 * down cleanly on SIGINT/SIGTERM.
 *
 * §3 F1 makes graceful shutdown a correctness matter, not a nicety: "Daemon
 * exit — clean or SIGKILL — kills every guest", so the journal must be closed
 * with every row telling the truth, and recovery (§8.4) picks up whatever was
 * in flight on the next start.
 */
export async function runDaemon(argv: readonly string[] = []): Promise<Daemon> {
  const stateRoot =
    process.env["SANDBOXD_STATE_ROOT"] ??
    `${process.env["HOME"] ?? "."}/.local/state/sandboxd`;
  const tcp = argv.includes("--tcp");

  const daemon = createDaemon({
    config: createDaemonConfig({ stateRoot }),
    ...(tcp ? { listen: { kind: "tcp" as const } } : {}),
  });

  await daemon.start();

  const shutdown = (): void => {
    void daemon.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return daemon;
}

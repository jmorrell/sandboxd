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

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { FakeBackend, FakeHost } from "./backend/fake.js";
import { SMOLMACHINES_VERSION, SmolLocalBackend } from "./backend/smol-local.js";
import type { SandboxBackend } from "./backend/types.js";
import { ensureDevGrant } from "./auth/grant.js";
import type { Clock } from "./clock.js";
import { SystemClock } from "./clock.js";
import type { DaemonConfig } from "./config.js";
import { createDaemonConfig } from "./config.js";
import { DeadlineExceededError, withDeadline } from "./deadline.js";
import { SandboxdException } from "./errors.js";
import type { FaultInjector } from "./faults.js";
import { NoopFaultInjector } from "./faults.js";
import { CommandService } from "./commands/service.js";
import { INLINE_SHIM, SHIM_TEXT } from "./commands/shim.js";
import { CommandSpool } from "./commands/spool.js";
import { Journal } from "./journal/db.js";
import { PINNED_IMAGE_PATTERN } from "./images/reference.js";
import { MaintenanceLoop } from "./maintenance.js";
import { CryptoIdSource } from "./sandboxes/naming.js";
import type { ReconcileReport } from "./recovery/reconcile.js";
import { Reconciler } from "./recovery/reconcile.js";
import { buildCapabilities } from "./rpc/capabilities.js";
import type { RpcListen, RpcServerHandle } from "./rpc/server.js";
import { startRpcServer } from "./rpc/server.js";
import type { RpcContext } from "./rpc/targets.js";
import { SandboxService } from "./sandboxes/service.js";
import { SessionMutex } from "./sessions/mutex.js";
import { WorkspaceService } from "./workspaces/service.js";
import {
  SANDBOXD_ATTRIBUTES,
  SpanKind,
  registerDaemonStateMetrics,
  withWideSpan,
} from "./telemetry/index.js";
import type { TelemetryRuntime } from "./telemetry/index.js";
import { startTelemetryFromEnvironment } from "./telemetry/runtime.js";

/** §6.2: the default listener path inside the state root. */
export const RPC_SOCKET_FILENAME = "rpc.sock";
export { PINNED_IMAGE_PATTERN } from "./images/reference.js";

/**
 * Which backend to construct. Production defaults to `smol-local`; the fake
 * is selected explicitly by test harnesses and is never a silent fallback.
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
  /** SDK lifetime handle. The OpenTelemetry API itself remains the code-facing seam. */
  readonly telemetryRuntime?: TelemetryRuntime;
}

export interface Daemon {
  readonly config: DaemonConfig;
  readonly journal: Journal;
  readonly service: SandboxService;
  readonly commands: CommandService;
  readonly workspaces: WorkspaceService;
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
  const kind = options.backendKind ?? "smol-local";
  if (kind === "smol-local") {
    return new SmolLocalBackend();
  }
  return new FakeBackend({ host: FakeHost.at(options.config.stateRoot) });
}

export function createDaemon(options: DaemonOptions): Daemon {
  const clock = options.clock ?? new SystemClock();
  const faults = options.faults ?? NoopFaultInjector;
  const config = options.config;

  const selectedBackend = options.backend?.id ?? options.backendKind ?? "smol-local";
  if (selectedBackend === "smol-local" && !PINNED_IMAGE_PATTERN.test(config.machineImage)) {
    throw new Error(
      "smol-local requires a digest-pinned machineImage (name@sha256:<64 lowercase hex>)",
    );
  }

  const journal = Journal.open({ stateRoot: config.stateRoot });
  const grant = ensureDevGrant(config.stateRoot);
  const backend = constructBackend(options);
  const mutex = new SessionMutex();
  const workspaces = new WorkspaceService({
    journal, clock, faults, mutex, backend, retentionDays: config.retentionDays,
  });
  const service = new SandboxService({
    journal,
    clock,
    faults,
    mutex,
    backend,
    config,
    finalCheckpointPolicy: async (request) => {
      if (request.discardWorkspace) return { skipped: "discarded" as const };
      try {
        return await withDeadline(
          clock,
          config.finalCheckpointTimeoutMs,
          "final-checkpoint",
          workspaces.createFinalCheckpoint(request.sessionId, request.operationId),
        );
      } catch (error) {
        if (request.reason === "destroy") throw error;
        if (error instanceof DeadlineExceededError) return { skipped: "timeout" as const };
        if (error instanceof SandboxdException && error.wire.code === "host-capacity") {
          return { skipped: "no-space" as const };
        }
        if (error instanceof SandboxdException && error.wire.code === "limit-exceeded") {
          return { skipped: "too-large" as const };
        }
        return { skipped: "corrupt" as const };
      }
    },
  });

  // §9: the command runtime. It depends on the journal and the backend, and
  // the sandbox service depends on it only through `CommandRuntime` (§9.4's
  // stop-order), so the cycle is broken by attaching it after construction.
  const spool = new CommandSpool({ journal, clock });
  const ids = new CryptoIdSource();
  const commands = new CommandService({
    journal,
    clock,
    faults,
    mutex,
    backend,
    config,
    spool,
    newCommandId: () => ids.commandId(),
  });
  service.attachCommandRuntime(commands);

  const listen: RpcListen =
    options.listen ?? { kind: "unix", socketPath: `${config.stateRoot}/${RPC_SOCKET_FILENAME}` };

  let recovery: ReconcileReport | null = null;
  let rpc: RpcServerHandle | null = null;
  let disposeStateMetrics: (() => void) | null = null;
  let stopped = false;
  const maintenanceReconciler = new Reconciler({ journal, backend, clock, config, faults });
  const maintenance = new MaintenanceLoop({
    journal,
    clock,
    expire: (sessionId) => service.expire(sessionId),
    collectGarbage: () => maintenanceReconciler.garbageCollect(),
  });

  const daemon: Daemon = {
    config,
    journal,
    service,
    commands,
    workspaces,
    backend,
    grant,
    get recovery() {
      return recovery;
    },
    get rpc() {
      return rpc;
    },
    async start(): Promise<Daemon> {
      return withWideSpan("sandboxd.start", {
        kind: SpanKind.INTERNAL,
        attributes: {
          [SANDBOXD_ATTRIBUTES.backendName]: backend.id,
          [SANDBOXD_ATTRIBUTES.backendVersion]: backend.version,
          "sandboxd.recovery.enabled": options.skipRecovery !== true,
          "sandboxd.rpc.transport": listen.kind,
        },
      }, async (span) => {
        // §8.4: reconciliation runs before anything can connect.
        if (options.skipRecovery !== true) {
          recovery = await new Reconciler({ journal, backend, clock, config, faults }).run();
        }

        maintenance.start();

        const context: RpcContext = {
          journal,
          service,
          commands,
          workspaces,
          clock,
          // Validated here, so an incoherent claim fails startup (§6.4).
          capabilities: buildCapabilities(backend, config),
          grant,
        };
        rpc = await startRpcServer({ context, clock, listen });
        if (options.telemetryRuntime?.enabled === true) {
          disposeStateMetrics = registerDaemonStateMetrics({
            journal,
            connectionCount: () => rpc?.connectionCount() ?? 0,
            inFlightCallCount: () => rpc?.inFlightCallCount() ?? 0,
          });
        }
        span.setAttribute("sandboxd.rpc.address_kind", listen.kind);
        return daemon;
      });
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      try {
        await withWideSpan("sandboxd.stop", {
          kind: SpanKind.INTERNAL,
          attributes: {
            [SANDBOXD_ATTRIBUTES.backendName]: backend.id,
            "sandboxd.rpc.connections": rpc?.connectionCount() ?? 0,
          },
        }, async () => {
          if (rpc !== null) await rpc.close();
          await maintenance.stop();
          disposeStateMetrics?.();
          disposeStateMetrics = null;
          commands.close();
          journal.close();
        });
      } finally {
        await options.telemetryRuntime?.shutdown();
      }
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
  const machineImage = process.env["SANDBOXD_MACHINE_IMAGE"];
  if (machineImage === undefined || !PINNED_IMAGE_PATTERN.test(machineImage)) {
    throw new Error(
      "SANDBOXD_MACHINE_IMAGE must be a digest-pinned OCI image (name@sha256:...)",
    );
  }

  const telemetryRuntime = startTelemetryFromEnvironment({
    backendName: "smol-local",
    backendVersion: SMOLMACHINES_VERSION,
  });
  const daemonOptions: DaemonOptions = tcp
    ? {
        config: createDaemonConfig({ stateRoot, machineImage }),
        listen: { kind: "tcp" },
        telemetryRuntime,
      }
    : {
        config: createDaemonConfig({ stateRoot, machineImage }),
        telemetryRuntime,
      };
  let daemon: Daemon;
  try {
    daemon = createDaemon(daemonOptions);
    await daemon.start();
  } catch (error) {
    await telemetryRuntime.shutdown();
    throw error;
  }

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

/**
 * Materialize the §9.2 shim inside a machine and return the path the backend's
 * exec will see.
 *
 * Idempotent and cheap: the text is fixed (`SHIM_TEXT`), so rewriting it before
 * every launch costs one small write and removes any question of a machine
 * created by an older daemon holding a stale shim.
 */
export function installShim(backend: SandboxBackend, machineName: string): string {
  const prefix = backend.guestPathPrefix(machineName);
  if (prefix === null) {
    // Run the fixed script inline. This avoids assuming that a base-VM file is
    // visible inside the persistent OCI overlay used by image machines.
    return INLINE_SHIM;
  }
  const hostPath = join(prefix, "sbx-shim.sh");
  writeFileSync(hostPath, SHIM_TEXT, { mode: 0o700 });
  return hostPath;
}

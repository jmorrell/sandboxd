/**
 * Daemon configuration. SPEC.md §12, §13, §8.5, §8.1.
 *
 * §12: "Config file is daemon-owned; nothing in it is settable via RPC."
 * Nothing in this module is reachable from a protocol target: config is
 * constructor-injected into the services that need it, exactly like the
 * `Clock` and `FaultInjector` seams of §5.
 *
 * The object is frozen on construction so a later component cannot mutate a
 * limit at runtime — an admission bound that can move is not a bound.
 */

import { totalmem } from "node:os";

import {
  GIB,
  PREVIEW_HOST_PORT_RANGE,
  SANDBOX_RESOURCE_BOUNDS,
  TTL_SECONDS_DEFAULT,
  TTL_SECONDS_MAX,
} from "@sandboxd/protocol";

export interface ResourceMaxima {
  readonly cpus: number;
  readonly memoryMb: number;
  readonly storageGb: number;
}

export interface DaemonConfig {
  /** §8.1: `~/.local/state/sandboxd/`, or a tempdir in tests. */
  readonly stateRoot: string;

  // ---- §12 resource policy ------------------------------------------------
  /**
   * Total host memory in MiB, used by §12's reservation formula. Injected
   * rather than measured so tests can pin it; {@link detectHostTotalMb} is the
   * production default.
   */
  readonly hostTotalMb: number;
  /** §12: `hostReserveMb (4096)`. */
  readonly hostReserveMb: number;
  /** §12: "<= 2 concurrent non-destroyed sandboxes". */
  readonly maxSandboxes: number;
  /** §12: "current `MemAvailable` >= 2048 MiB ... secondary live-pressure check". */
  readonly minHostMemAvailableMb: number;
  /** Resource allocation used for every sandbox; callers cannot override it. */
  readonly resourceAllocation: ResourceMaxima;
  /** Daemon-owned image passed to the backend. */
  readonly machineImage: string;
  /** Daemon-owned network policy passed to the backend. */
  readonly machineNetwork: "disabled" | "unrestricted";

  // ---- §8.5 lifecycle -----------------------------------------------------
  /** §8.5: "default TTL 4 h". */
  readonly ttlSecondsDefault: number;
  /** §8.5: "max 24 h". */
  readonly ttlSecondsMax: number;
  /** §8.5: "The 30 s bound on `Machine.delete` ... a timer on the daemon's promise". */
  readonly deleteMachineTimeoutMs: number;
  /** §9.4: "wait <= 10 s for streams to settle". */
  readonly stopSettleTimeoutMs: number;
  /**
   * Default `timeoutSeconds` when a caller omits it (§6.3 leaves the default
   * daemon-side; §6.4 advertises the maximum as `limits.maxCommandSeconds`).
   */
  readonly commandTimeoutSecondsDefault: number;
  /** §8.5: the final checkpoint's "120 s bound". */
  readonly finalCheckpointTimeoutMs: number;

  // ---- §13 retention ------------------------------------------------------
  /** §13: "deleted after `retentionDays` (default 7)". */
  readonly retentionDays: number;
  /** §8.2 [rev-6] / §13: "`ledgerRetentionDays`, default 90". */
  readonly ledgerRetentionDays: number;

  // ---- §11 preview --------------------------------------------------------
  /** §11: "allocates a host port from 42000–42099". */
  readonly previewHostPortRange: { readonly min: number; readonly max: number };

  // ---- §8.1 storage -------------------------------------------------------
  /** §8.1 [rev-8]: ">= 1 GiB free on the state volume, else `host-capacity`". */
  readonly minStateVolumeFreeBytes: number;
}

/** Everything §12/§13/§8.5 fixes by number, independent of the host. */
export const DAEMON_CONFIG_DEFAULTS = Object.freeze({
  hostReserveMb: 4096,
  maxSandboxes: 2,
  minHostMemAvailableMb: 2048,
  resourceAllocation: Object.freeze({
    cpus: SANDBOX_RESOURCE_BOUNDS.cpus.max,
    memoryMb: SANDBOX_RESOURCE_BOUNDS.memoryMb.max,
    storageGb: SANDBOX_RESOURCE_BOUNDS.storageGb.max,
  }),
  ttlSecondsDefault: TTL_SECONDS_DEFAULT,
  ttlSecondsMax: TTL_SECONDS_MAX,
  deleteMachineTimeoutMs: 30_000,
  stopSettleTimeoutMs: 10_000,
  commandTimeoutSecondsDefault: 300,
  finalCheckpointTimeoutMs: 120_000,
  retentionDays: 7,
  ledgerRetentionDays: 90,
  previewHostPortRange: Object.freeze({
    min: PREVIEW_HOST_PORT_RANGE.min,
    max: PREVIEW_HOST_PORT_RANGE.max,
  }),
  minStateVolumeFreeBytes: GIB,
  machineImage: "sandboxd-dev:unconfigured",
  machineNetwork: "unrestricted" as const,
} as const);

/** Host memory in MiB, floored. */
export function detectHostTotalMb(): number {
  return Math.floor(totalmem() / (1024 * 1024));
}

export type DaemonConfigInit = { readonly stateRoot: string } & Partial<Omit<DaemonConfig, "stateRoot">>;

/**
 * Build a frozen {@link DaemonConfig}. `hostTotalMb` defaults to the real host
 * so production needs no tuning; tests pin it to make §12's formula
 * deterministic.
 */
export function createDaemonConfig(init: DaemonConfigInit): DaemonConfig {
  const config: DaemonConfig = {
    stateRoot: init.stateRoot,
    hostTotalMb: init.hostTotalMb ?? detectHostTotalMb(),
    hostReserveMb: init.hostReserveMb ?? DAEMON_CONFIG_DEFAULTS.hostReserveMb,
    maxSandboxes: init.maxSandboxes ?? DAEMON_CONFIG_DEFAULTS.maxSandboxes,
    minHostMemAvailableMb:
      init.minHostMemAvailableMb ?? DAEMON_CONFIG_DEFAULTS.minHostMemAvailableMb,
    resourceAllocation: Object.freeze({
      ...DAEMON_CONFIG_DEFAULTS.resourceAllocation,
      ...(init.resourceAllocation ?? {}),
    }),
    machineImage: init.machineImage ?? DAEMON_CONFIG_DEFAULTS.machineImage,
    machineNetwork: init.machineNetwork ?? DAEMON_CONFIG_DEFAULTS.machineNetwork,
    ttlSecondsDefault: init.ttlSecondsDefault ?? DAEMON_CONFIG_DEFAULTS.ttlSecondsDefault,
    ttlSecondsMax: init.ttlSecondsMax ?? DAEMON_CONFIG_DEFAULTS.ttlSecondsMax,
    deleteMachineTimeoutMs:
      init.deleteMachineTimeoutMs ?? DAEMON_CONFIG_DEFAULTS.deleteMachineTimeoutMs,
    stopSettleTimeoutMs: init.stopSettleTimeoutMs ?? DAEMON_CONFIG_DEFAULTS.stopSettleTimeoutMs,
    commandTimeoutSecondsDefault:
      init.commandTimeoutSecondsDefault ?? DAEMON_CONFIG_DEFAULTS.commandTimeoutSecondsDefault,
    finalCheckpointTimeoutMs:
      init.finalCheckpointTimeoutMs ?? DAEMON_CONFIG_DEFAULTS.finalCheckpointTimeoutMs,
    retentionDays: init.retentionDays ?? DAEMON_CONFIG_DEFAULTS.retentionDays,
    ledgerRetentionDays: init.ledgerRetentionDays ?? DAEMON_CONFIG_DEFAULTS.ledgerRetentionDays,
    previewHostPortRange: Object.freeze({
      ...DAEMON_CONFIG_DEFAULTS.previewHostPortRange,
      ...(init.previewHostPortRange ?? {}),
    }),
    minStateVolumeFreeBytes:
      init.minStateVolumeFreeBytes ?? DAEMON_CONFIG_DEFAULTS.minStateVolumeFreeBytes,
  };
  return Object.freeze(config);
}

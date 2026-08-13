
/**
 * Immutable operator-owned daemon policy. RPC callers cannot change these
 * values; tests inject explicit limits for deterministic admission behavior.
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
  readonly stateRoot: string;

  readonly hostTotalMb: number;
  readonly hostReserveMb: number;
  /** Sandboxes whose durable disk is retained, including stopped sandboxes. */
  readonly maxRetainedSandboxes: number;
  /** Sandboxes that may hold a running VM and consume host RAM. */
  readonly maxRunningSandboxes: number;
  readonly minHostMemAvailableMb: number;
  /** Resource allocation used for every sandbox; callers cannot override it. */
  readonly resourceAllocation: ResourceMaxima;
  /** Daemon-owned image passed to the backend. */
  readonly machineImage: string;
  /** Daemon-owned network policy passed to the backend. */
  readonly machineNetwork: "disabled" | "unrestricted";

  readonly ttlSecondsDefault: number;
  readonly ttlSecondsMax: number;
  readonly deleteMachineTimeoutMs: number;
  readonly stopSettleTimeoutMs: number;
  readonly commandTimeoutSecondsDefault: number;
  readonly finalCheckpointTimeoutMs: number;
  readonly idleStopAfterMs: number;

  readonly retentionDays: number;
  readonly ledgerRetentionDays: number;

  readonly previewHostPortRange: { readonly min: number; readonly max: number };

  readonly minStateVolumeFreeBytes: number;
}

export const DAEMON_CONFIG_DEFAULTS = Object.freeze({
  hostReserveMb: 4096,
  maxRetainedSandboxes: 20,
  maxRunningSandboxes: 2,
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
  idleStopAfterMs: 60_000,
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

export function createDaemonConfig(init: DaemonConfigInit): DaemonConfig {
  const config: DaemonConfig = {
    stateRoot: init.stateRoot,
    hostTotalMb: init.hostTotalMb ?? detectHostTotalMb(),
    hostReserveMb: init.hostReserveMb ?? DAEMON_CONFIG_DEFAULTS.hostReserveMb,
    maxRetainedSandboxes:
      init.maxRetainedSandboxes ?? DAEMON_CONFIG_DEFAULTS.maxRetainedSandboxes,
    maxRunningSandboxes:
      init.maxRunningSandboxes ?? DAEMON_CONFIG_DEFAULTS.maxRunningSandboxes,
    minHostMemAvailableMb:
      init.minHostMemAvailableMb ?? DAEMON_CONFIG_DEFAULTS.minHostMemAvailableMb,
    resourceAllocation: Object.freeze(
      Object.assign({}, DAEMON_CONFIG_DEFAULTS.resourceAllocation, init.resourceAllocation),
    ),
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
    idleStopAfterMs: init.idleStopAfterMs ?? DAEMON_CONFIG_DEFAULTS.idleStopAfterMs,
    retentionDays: init.retentionDays ?? DAEMON_CONFIG_DEFAULTS.retentionDays,
    ledgerRetentionDays: init.ledgerRetentionDays ?? DAEMON_CONFIG_DEFAULTS.ledgerRetentionDays,
    previewHostPortRange: Object.freeze(
      Object.assign({}, DAEMON_CONFIG_DEFAULTS.previewHostPortRange, init.previewHostPortRange),
    ),
    minStateVolumeFreeBytes:
      init.minStateVolumeFreeBytes ?? DAEMON_CONFIG_DEFAULTS.minStateVolumeFreeBytes,
  };
  return Object.freeze(config);
}

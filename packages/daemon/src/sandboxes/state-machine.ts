
/**
 * Admission matrix for lifecycle and workspace operations. Transitional
 * states truthfully represent effects that recovery may need to complete.
 */

import type { SandboxState } from "@sandboxd/protocol";
import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import type { OperationKind } from "../operations/kinds.js";

export const ADMISSIBLE_STATES: Readonly<Record<OperationKind, readonly SandboxState[]>> =
  Object.freeze({
    // `create` mints the row; there is no prior state to check.
    create: [],
    "update-metadata": ["ready", "stopped", "failed"],
    exec: ["ready"],
    cancel: ["ready"],
    "put-workspace": ["ready"],
    "checkpoint-workspace": ["ready"],
    "restore-checkpoint": ["ready"],
    "write-file": ["ready"],
    stop: ["ready"],
    start: ["stopped"],
    destroy: ["ready", "stopped", "failed", "expired", "destroyed"],
    "fence-advance": [
      "creating",
      "ready",
      "stopping",
      "stopped",
      "starting",
      "importing",
      "checkpointing",
      "destroying",
      "failed",
      "expired",
    ],
    "test-effect": [
      "creating",
      "ready",
      "stopping",
      "stopped",
      "starting",
      "importing",
      "checkpointing",
      "destroying",
      "destroyed",
      "failed",
      "expired",
    ],
  });

export function assertAdmissible(state: SandboxState, kind: OperationKind): void {
  if (ADMISSIBLE_STATES[kind].includes(state)) return;
  throw failure(createSandboxdError("invalid-state"), {
    internalReason: `state-${state}`,
  });
}

export const TRANSITIONAL_SANDBOX_STATES = [
  "creating",
  "starting",
  "stopping",
  "importing",
  "checkpointing",
  "destroying",
] as const satisfies readonly SandboxState[];

export type TransitionalSandboxState = (typeof TRANSITIONAL_SANDBOX_STATES)[number];

export function isTransitionalSandboxState(state: SandboxState): state is TransitionalSandboxState {
  return (TRANSITIONAL_SANDBOX_STATES as readonly SandboxState[]).includes(state);
}

export const RECLAIMABLE_SANDBOX_STATES = [
  "destroyed",
  "failed",
  "expired",
] as const satisfies readonly SandboxState[];

export function isReclaimableSandboxState(state: SandboxState): boolean {
  return (RECLAIMABLE_SANDBOX_STATES as readonly SandboxState[]).includes(state);
}

export function countsAgainstSandboxQuota(state: SandboxState): boolean {
  return state !== "destroyed";
}

/**
 * The sandbox lifecycle state machine and the admissibility check every
 * operation runs at admit. SPEC.md §8.5, §6.1 [rev-1].
 *
 * §8.5:
 * ```text
 * creating -> ready <-> (stopping -> stopped -> starting) -> destroying -> destroyed
 * creating -> failed;  ready|stopped -> expired -> destroying;  any -> failed
 * ```
 *
 * §8.5 destruction order [R1-4, rev-1]: "one admit transaction moves the row
 * to `destroying`. That state — checked at every admit under the session mutex
 * — is what blocks all other mutations (`invalid-state`) from that instant ...
 * only replay of the same destroy (and reads, per retention) succeed."
 *
 * {@link assertAdmissible} is that check. Every lifecycle- and exec-shaped
 * operation calls it inside its admit transaction, so "blocked from that
 * instant" is enforced by the same transaction that recorded `destroying`.
 */

import type { SandboxState } from "@sandboxd/protocol";
import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import type { OperationKind } from "../operations/kinds.js";

/**
 * States from which each operation kind may be admitted.
 *
 * Judgment calls (SPEC.md fixes the diagram but not the full matrix):
 *
 * - **`destroy` from `destroyed`** is admitted so §8.5's "Destroy is
 *   idempotent, including on missing machines" holds for a *new* operation id,
 *   not merely for a replay of the same one.
 * - **`destroy` from `destroying` is refused.** §8.5 says only "replay of the
 *   same destroy" succeeds, and replay never reaches this check.
 * - **Transitional states (`creating`, `starting`, `stopping`, `importing`,
 *   `checkpointing`) admit nothing.** In a live daemon they are held under the
 *   session mutex and cannot be observed by another operation; they can only
 *   persist across a crash, and §8.4's recovery — not a concurrent caller — is
 *   what repairs them.
 * - **Workspace operations require `ready`.** §10.1/§10.2 build the new
 *   generation inside the guest, which a `stopped` machine cannot do.
 * - **`fence-advance` is admitted in every state except `destroyed`.** §8.7
 *   makes it authority management, not a resource mutation; refusing it while
 *   a sandbox is transitional would leave stale write authority alive exactly
 *   when an operator most wants to revoke it.
 */
export const ADMISSIBLE_STATES: Readonly<Record<OperationKind, readonly SandboxState[]>> =
  Object.freeze({
    // `create` mints the row; there is no prior state to check.
    create: [],
    exec: ["ready"],
    cancel: ["ready"],
    "put-workspace": ["ready"],
    "checkpoint-workspace": ["ready"],
    "restore-checkpoint": ["ready"],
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

/**
 * §6.1 [rev-1]: "`invalid-state` (operation not admissible in the resource's
 * current lifecycle state — e.g. `exec` on a stopped or destroying sandbox)".
 *
 * The internal reason names the state, which stays inside the daemon; the wire
 * error carries only the closed code and its fixed message.
 */
export function assertAdmissible(state: SandboxState, kind: OperationKind): void {
  if (ADMISSIBLE_STATES[kind].includes(state)) return;
  throw failure(createSandboxdError("invalid-state"), {
    internalReason: `state-${state}`,
  });
}

/** The transitional states §8.3 records at admit and §8.4 pass 3 repairs. */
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

/**
 * States §13 treats as "no longer holding host resources", i.e. the rows whose
 * ports are released and whose machines/disks pass 6 deletes. `failed` is
 * included because §8.4 pass 6 names it explicitly ("delete machines/disks
 * still present for `failed` or terminal rows").
 */
export const RECLAIMABLE_SANDBOX_STATES = [
  "destroyed",
  "failed",
  "expired",
] as const satisfies readonly SandboxState[];

export function isReclaimableSandboxState(state: SandboxState): boolean {
  return (RECLAIMABLE_SANDBOX_STATES as readonly SandboxState[]).includes(state);
}

/**
 * §12: "<= 2 concurrent non-destroyed sandboxes". `destroyed` is the only
 * state that stops counting against the quota — a `failed` sandbox may still
 * own a machine until pass 6 collects it.
 */
export function countsAgainstSandboxQuota(state: SandboxState): boolean {
  return state !== "destroyed";
}

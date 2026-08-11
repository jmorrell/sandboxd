/**
 * Closed lifecycle-state enumerations.
 *
 * SPEC.md §6.3 requires "closed state enumerations" for every wire type.
 */

import { z } from "zod";

// --------------------------------------------------------------------------
// Sandbox lifecycle (SPEC.md §8.5)
// --------------------------------------------------------------------------

/**
 * SPEC.md §8.5:
 *
 * ```text
 * creating -> ready <-> (stopping -> stopped -> starting) -> destroying -> destroyed
 * creating -> failed;  ready|stopped -> expired -> destroying;  any -> failed
 * ```
 *
 * §8.3 additionally names `importing` and `checkpointing` as transitional
 * resource states recorded in the admit transaction; the §8.5 diagram omits
 * them. They are included here (review decision on the flagged ambiguity):
 * the journal's `sandboxes.state` column holds them during §10.1 windows, and
 * `inspect()` must report them truthfully rather than projecting onto the
 * base state. Recovery (§8.4 pass 3) returns the sandbox to `ready`/`stopped`.
 */
export const SANDBOX_STATES = [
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
] as const;

export type SandboxState = (typeof SANDBOX_STATES)[number];

export const SandboxStateSchema = z.enum(SANDBOX_STATES);

/** Terminal sandbox states: no further transitions are possible. */
export const TERMINAL_SANDBOX_STATES = ["destroyed"] as const satisfies readonly SandboxState[];

// --------------------------------------------------------------------------
// Command states (SPEC.md §9.3)
// --------------------------------------------------------------------------

/**
 * SPEC.md §9.3: "Terminal states: `succeeded`, `failed`, `canceled`,
 * `interrupted`, `timeout`, plus non-terminal `accepted`, `running`, and
 * `cancel_requested`".
 *
 * The snake_case `cancel_requested` is transcribed verbatim from the spec.
 */
export const COMMAND_STATES = [
  "accepted",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "canceled",
  "interrupted",
  "timeout",
] as const;

export type CommandState = (typeof COMMAND_STATES)[number];

export const CommandStateSchema = z.enum(COMMAND_STATES);

/** SPEC.md §9.3 terminal command states. */
export const TERMINAL_COMMAND_STATES = [
  "succeeded",
  "failed",
  "canceled",
  "interrupted",
  "timeout",
] as const satisfies readonly CommandState[];

export type TerminalCommandState = (typeof TERMINAL_COMMAND_STATES)[number];

/**
 * SPEC.md §9.3: "`cancel_cause: "user" | "timeout" | "stop" | "destroy"` —
 * the cause decides which terminal state a settled or recovered cancellation
 * commits".
 */
export const CANCEL_CAUSES = ["user", "timeout", "stop", "destroy"] as const;

export type CancelCause = (typeof CANCEL_CAUSES)[number];

export const CancelCauseSchema = z.enum(CANCEL_CAUSES);

// --------------------------------------------------------------------------
// Operation states (SPEC.md §8.2)
// --------------------------------------------------------------------------

/**
 * SPEC.md §8.2: "States: `accepted -> running -> succeeded | failed |
 * outcome-unknown`; `outcome-unknown` is surfaced, never auto-retried."
 */
export const OPERATION_STATES = [
  "accepted",
  "running",
  "succeeded",
  "failed",
  "outcome-unknown",
] as const;

export type OperationState = (typeof OPERATION_STATES)[number];

export const OperationStateSchema = z.enum(OPERATION_STATES);

/** SPEC.md §8.2 terminal operation states, recorded in `operation_ledger`. */
export const TERMINAL_OPERATION_STATES = [
  "succeeded",
  "failed",
  "outcome-unknown",
] as const satisfies readonly OperationState[];

export type TerminalOperationState = (typeof TERMINAL_OPERATION_STATES)[number];

// --------------------------------------------------------------------------
// Checkpoint states (SPEC.md §8.1, §8.4 pass 1)
// --------------------------------------------------------------------------

/** SPEC.md §8.1 `checkpoints` table: `state: staging|committed|failed|deleted`. */
export const CHECKPOINT_STATES = [
  "staging",
  "committed",
  "failed",
  "deleted",
] as const;

export type CheckpointState = (typeof CHECKPOINT_STATES)[number];

export const CheckpointStateSchema = z.enum(CHECKPOINT_STATES);

import { z } from "zod";

// --------------------------------------------------------------------------
// Sandbox lifecycle
// --------------------------------------------------------------------------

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
// Command states
// --------------------------------------------------------------------------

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

export const TERMINAL_COMMAND_STATES = [
  "succeeded",
  "failed",
  "canceled",
  "interrupted",
  "timeout",
] as const satisfies readonly CommandState[];

export type TerminalCommandState = (typeof TERMINAL_COMMAND_STATES)[number];

export const CANCEL_CAUSES = ["user", "timeout", "stop", "destroy"] as const;

export type CancelCause = (typeof CANCEL_CAUSES)[number];

export const CancelCauseSchema = z.enum(CANCEL_CAUSES);

// --------------------------------------------------------------------------
// Operation states
// --------------------------------------------------------------------------

export const OPERATION_STATES = [
  "accepted",
  "running",
  "succeeded",
  "failed",
  "outcome-unknown",
] as const;

export type OperationState = (typeof OPERATION_STATES)[number];

export const OperationStateSchema = z.enum(OPERATION_STATES);

export const TERMINAL_OPERATION_STATES = [
  "succeeded",
  "failed",
  "outcome-unknown",
] as const satisfies readonly OperationState[];

export type TerminalOperationState = (typeof TERMINAL_OPERATION_STATES)[number];

// --------------------------------------------------------------------------
// Checkpoint states
// --------------------------------------------------------------------------

export const CHECKPOINT_STATES = [
  "staging",
  "committed",
  "failed",
  "deleted",
] as const;

export type CheckpointState = (typeof CHECKPOINT_STATES)[number];

export const CheckpointStateSchema = z.enum(CHECKPOINT_STATES);

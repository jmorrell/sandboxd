/**
 * The `commands` row (SPEC.md §8.1) and its projection onto the wire type
 * `CommandInfo` (§6.3).
 *
 * The command *runtime* (§9) arrives with implementation-order step 5; this
 * module exists now because §6's `session.command(commandId)` and §8.6's
 * command sturdy refs must be enforceable against rows that already exist —
 * recovery (§8.4 pass 2) writes them.
 */

import type { DatabaseSync } from "node:sqlite";

import type {
  CancelCause,
  CommandInfo,
  CommandReasonCode,
  CommandState,
} from "@sandboxd/protocol";
import { CommandInfoSchema, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";

export interface CommandRow {
  readonly command_id: string;
  readonly session_id: string;
  readonly operation_id: string;
  readonly argv_json: string;
  readonly cwd: string;
  /** §8.1 [rev-8]: names only; values are never persisted. */
  readonly env_names_json: string;
  readonly timeout_seconds: number;
  readonly state: CommandState;
  readonly cancel_cause: CancelCause | null;
  readonly exit_code: number | null;
  readonly reason_code: CommandReasonCode | null;
  readonly next_sequence: number;
  readonly spool_bytes: number;
  readonly earliest_retained_sequence: number;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly ended_at: number | null;
}

export const SELECT_COMMAND = `SELECT * FROM commands WHERE command_id = ?`;

export function loadCommandRow(db: DatabaseSync, commandId: string): CommandRow | undefined {
  return db.prepare(SELECT_COMMAND).get(commandId) as CommandRow | undefined;
}

/**
 * §6.1 [R1-1]: a command is only ever reached through a ref or a derived
 * target, so "no such command" is `invalid-reference`.
 */
export function requireCommandRow(db: DatabaseSync, commandId: string): CommandRow {
  const row = loadCommandRow(db, commandId);
  if (row === undefined) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "command-row-missing",
    });
  }
  return row;
}

/**
 * Project a journal row onto the client-visible `CommandInfo` (§6.3), parsed
 * by the protocol schema before it is returned.
 *
 * Withheld (per the protocol's own `CommandInfoSchema` note): `operation_id`,
 * `argv_json`, `env_names_json`, `cwd`.
 */
export function toCommandInfo(row: CommandRow): CommandInfo {
  return CommandInfoSchema.parse({
    commandId: row.command_id,
    sessionId: row.session_id,
    state: row.state,
    ...(row.exit_code === null ? {} : { exitCode: row.exit_code }),
    ...(row.reason_code === null ? {} : { reasonCode: row.reason_code }),
    ...(row.cancel_cause === null ? {} : { cancelCause: row.cancel_cause }),
    createdAt: row.created_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    nextSequence: row.next_sequence,
    earliestRetainedSequence: row.earliest_retained_sequence,
    spoolBytes: row.spool_bytes,
  });
}

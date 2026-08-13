/**
 * Journal command rows and their projection onto the wire `CommandInfo` type.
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
  /** Environment names only; values are never persisted. */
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
 * Commands are reached only through references or derived targets, so a
 * missing row is indistinguishable from any other invalid reference.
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
 * Project a journal row onto the client-visible `CommandInfo`, parsed
 * by the protocol schema before it is returned.
 *
 * Withheld (per the protocol's own `CommandInfoSchema` note): `operation_id`,
 * `argv_json`, `env_names_json`, `cwd`.
 */
export function toCommandInfo(row: CommandRow): CommandInfo {
  const info = {
    commandId: row.command_id,
    sessionId: row.session_id,
    state: row.state,
    exitCode: row.exit_code ?? undefined,
    reasonCode: row.reason_code ?? undefined,
    cancelCause: row.cancel_cause ?? undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
  } satisfies Parameters<typeof CommandInfoSchema.parse>[0];
  return CommandInfoSchema.parse(info);
}

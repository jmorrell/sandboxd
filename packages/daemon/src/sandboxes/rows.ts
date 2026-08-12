/**
 * The `sandboxes` row (SPEC.md §8.1) and its projection onto the wire type
 * `SandboxInfo` (§6.3).
 */

import type { DatabaseSync } from "node:sqlite";

import type { ErrorCode, SandboxInfo, SandboxState } from "@sandboxd/protocol";
import { SandboxInfoSchema, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";

export interface SandboxRow {
  readonly session_id: string;
  readonly display_name: string;
  readonly machine_name: string;
  readonly owner_id: string;
  readonly state: SandboxState;
  readonly fencing_generation: number;
  readonly workspace_generation: number;
  readonly cpus: number;
  readonly memory_mb: number;
  readonly storage_gb: number;
  readonly preview_host_port: number | null;
  readonly preview_guest_port: number | null;
  readonly ttl_seconds: number;
  readonly created_at: number;
  readonly expires_at: number;
  readonly destroyed_at: number | null;
  readonly last_error_code: ErrorCode | null;
}

export const SELECT_SANDBOX = `SELECT * FROM sandboxes WHERE session_id = ?`;

export function loadSandboxRow(db: DatabaseSync, sessionId: string): SandboxRow | undefined {
  return db.prepare(SELECT_SANDBOX).get(sessionId) as SandboxRow | undefined;
}

/**
 * §6.1 [R1-1, R1-12]: a sandbox is only ever reached through a sturdy ref or a
 * live capability, so "no such session" is `invalid-reference`, never
 * `not-found` (which §6.1 reserves for non-ref resources).
 */
export function requireSandboxRow(db: DatabaseSync, sessionId: string): SandboxRow {
  const row = loadSandboxRow(db, sessionId);
  if (row === undefined) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "session-row-missing",
    });
  }
  return row;
}

/**
 * Project a journal row onto the client-visible `SandboxInfo` (§6.3).
 *
 * The result is parsed by the protocol schema before it is returned, so a
 * daemon-side mistake (a state outside the vocabulary, a malformed display
 * name) fails here rather than reaching a client. Withheld fields —
 * `owner_id`, `machine_name`, `fencing_generation`, `preview_host_port`,
 * `destroyed_at` — are enumerated in the protocol's own `SandboxInfoSchema`
 * documentation.
 *
 * `stateReasonCode` (§6.1 [TL-10]) is **not** projected: §8.1's `sandboxes`
 * table has no column for it. Flagged as a spec gap in step 2a and still open.
 */
export function toSandboxInfo(row: SandboxRow): SandboxInfo {
  const info: Record<string, unknown> = {
    sessionId: row.session_id,
    displayName: row.display_name,
    state: row.state,
    resources: {
      configured: {
        cpus: row.cpus,
        memoryMb: row.memory_mb,
        storageGb: row.storage_gb,
      },
    },
    exposedPorts: row.preview_guest_port === null ? [] : [8787],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    workspaceGeneration: row.workspace_generation,
  };
  if (row.last_error_code !== null) info.lastErrorCode = row.last_error_code;
  return SandboxInfoSchema.parse(info);
}

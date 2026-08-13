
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

export function requireSandboxRow(db: DatabaseSync, sessionId: string): SandboxRow {
  const row = loadSandboxRow(db, sessionId);
  if (row === undefined) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "session-row-missing",
    });
  }
  return row;
}

export function toSandboxInfo(row: SandboxRow): SandboxInfo {
  const info: SandboxInfo = {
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

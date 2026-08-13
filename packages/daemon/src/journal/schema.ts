
import type { DatabaseSync } from "node:sqlite";

import {
  CANCEL_CAUSES,
  CHECKPOINT_STATES,
  COMMAND_EVENT_KINDS,
  COMMAND_REASON_CODES,
  COMMAND_STATES,
  ERROR_CODES,
  OPERATION_STATES,
  RESTORED_TARGET_KINDS,
  SANDBOX_STATES,
  TERMINAL_OPERATION_STATES,
} from "@sandboxd/protocol";

import { OPERATION_KINDS } from "../operations/kinds.js";

// --------------------------------------------------------------------------
// CHECK-constraint generation
// --------------------------------------------------------------------------

/**
 * Vocabulary members are code-shaped identifiers. Asserting that here means
 * the generated SQL can never contain a quote, so string interpolation into
 * DDL is provably safe.
 */
const VOCABULARY_MEMBER = /^[a-z][a-z0-9_-]*$/u;

function literals(values: readonly string[]): string {
  return values
    .map((value) => {
      if (!VOCABULARY_MEMBER.test(value)) {
        throw new Error(`vocabulary member is not code-shaped: ${JSON.stringify(value)}`);
      }
      return `'${value}'`;
    })
    .join(", ");
}

/** `CHECK (col IN (...))` for a NOT NULL enumerated column. */
export function checkEnum(column: string, values: readonly string[]): string {
  return `CHECK (${column} IN (${literals(values)}))`;
}

/** `CHECK (col IS NULL OR col IN (...))` for a nullable enumerated column. */
export function checkNullableEnum(column: string, values: readonly string[]): string {
  return `CHECK (${column} IS NULL OR ${column} IN (${literals(values)}))`;
}


const MIGRATION_1 = `
-- sandboxes(session_id PK, display_name UNIQUE, machine_name UNIQUE, owner_id,
--           state, fencing_generation, workspace_generation, cpus, memory_mb,
--           storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
--           created_at, expires_at, destroyed_at, last_error_code)
CREATE TABLE sandboxes (
  session_id           TEXT    NOT NULL PRIMARY KEY,
  display_name         TEXT    NOT NULL UNIQUE,
  machine_name         TEXT    NOT NULL UNIQUE,
  owner_id             TEXT    NOT NULL,
  state                TEXT    NOT NULL ${checkEnum("state", SANDBOX_STATES)},
  fencing_generation   INTEGER NOT NULL DEFAULT 1 CHECK (fencing_generation >= 1),
  workspace_generation INTEGER NOT NULL DEFAULT 0 CHECK (workspace_generation >= 0),
  cpus                 INTEGER NOT NULL,
  memory_mb            INTEGER NOT NULL,
  storage_gb           INTEGER NOT NULL,
  preview_host_port    INTEGER,
  preview_guest_port   INTEGER,
  ttl_seconds          INTEGER NOT NULL,
  created_at           INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  destroyed_at         INTEGER,
  last_error_code      TEXT ${checkNullableEnum("last_error_code", ERROR_CODES)}
) STRICT;

CREATE INDEX sandboxes_by_state ON sandboxes (state);
CREATE INDEX sandboxes_by_expires_at ON sandboxes (expires_at);
CREATE INDEX sandboxes_by_owner ON sandboxes (owner_id);

-- operations(owner_id, operation_id, kind, session_id, params_hash,
--            fencing_generation, state, result_json, created_at, updated_at,
--            PRIMARY KEY (owner_id, operation_id))
CREATE TABLE operations (
  owner_id           TEXT    NOT NULL,
  operation_id       TEXT    NOT NULL,
  kind               TEXT    NOT NULL ${checkEnum("kind", OPERATION_KINDS)},
  session_id         TEXT,
  params_hash        TEXT    NOT NULL CHECK (length(params_hash) = 64),
  fencing_generation INTEGER,
  state              TEXT    NOT NULL ${checkEnum("state", OPERATION_STATES)},
  result_json        TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (owner_id, operation_id)
) STRICT;

CREATE INDEX operations_by_updated_at ON operations (updated_at);
CREATE INDEX operations_by_session ON operations (session_id);

-- commands(command_id PK, session_id, operation_id, argv_json, cwd,
--          env_names_json,   -- names only; values are never persisted
--          timeout_seconds, state, cancel_cause, exit_code, reason_code,
--          next_sequence, spool_bytes, earliest_retained_sequence,
--          created_at, started_at, ended_at)
CREATE TABLE commands (
  command_id                 TEXT    NOT NULL PRIMARY KEY,
  session_id                 TEXT    NOT NULL,
  operation_id               TEXT    NOT NULL,
  argv_json                  TEXT    NOT NULL,
  cwd                        TEXT    NOT NULL,
  env_names_json             TEXT    NOT NULL,
  timeout_seconds            INTEGER NOT NULL,
  state                      TEXT    NOT NULL ${checkEnum("state", COMMAND_STATES)},
  cancel_cause               TEXT ${checkNullableEnum("cancel_cause", CANCEL_CAUSES)},
  exit_code                  INTEGER,
  reason_code                TEXT ${checkNullableEnum("reason_code", COMMAND_REASON_CODES)},
  next_sequence              INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
  spool_bytes                INTEGER NOT NULL DEFAULT 0 CHECK (spool_bytes >= 0),
  earliest_retained_sequence INTEGER NOT NULL DEFAULT 1 CHECK (earliest_retained_sequence >= 1),
  created_at                 INTEGER NOT NULL,
  started_at                 INTEGER,
  ended_at                   INTEGER
) STRICT;

CREATE INDEX commands_by_session ON commands (session_id);
CREATE INDEX commands_by_state ON commands (state);

-- command_output(command_id, sequence, kind, data BLOB, created_at,
--                PRIMARY KEY (command_id, sequence))
CREATE TABLE command_output (
  command_id TEXT    NOT NULL REFERENCES commands (command_id) ON DELETE CASCADE,
  sequence   INTEGER NOT NULL CHECK (sequence >= 1),
  kind       TEXT    NOT NULL ${checkEnum("kind", COMMAND_EVENT_KINDS)},
  data       BLOB,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (command_id, sequence)
) STRICT;

-- sturdy_refs(ref_hash PK, kind, session_id, command_id NULL, owner_id,
--             policy_json, fencing_generation, created_at, expires_at,
--             revoked_at)
CREATE TABLE sturdy_refs (
  ref_hash           TEXT    NOT NULL PRIMARY KEY,
  kind               TEXT    NOT NULL ${checkEnum("kind", RESTORED_TARGET_KINDS)},
  session_id         TEXT    NOT NULL,
  command_id         TEXT,
  owner_id           TEXT    NOT NULL,
  policy_json        TEXT    NOT NULL,
  fencing_generation INTEGER NOT NULL CHECK (fencing_generation >= 1),
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER,
  revoked_at         INTEGER,
  CHECK ((kind = 'command') = (command_id IS NOT NULL))
) STRICT;

CREATE INDEX sturdy_refs_by_session ON sturdy_refs (session_id);
CREATE INDEX sturdy_refs_by_command ON sturdy_refs (command_id);
CREATE INDEX sturdy_refs_by_expires_at ON sturdy_refs (expires_at);

-- checkpoints(checkpoint_id PK, session_id, operation_id, content_digest,
--             size_bytes, state, created_at, retained_until)
CREATE TABLE checkpoints (
  checkpoint_id  TEXT    NOT NULL PRIMARY KEY,
  session_id     TEXT    NOT NULL,
  operation_id   TEXT    NOT NULL,
  content_digest TEXT    CHECK (content_digest IS NULL OR length(content_digest) = 64),
  size_bytes     INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  state          TEXT    NOT NULL ${checkEnum("state", CHECKPOINT_STATES)},
  created_at     INTEGER NOT NULL,
  retained_until INTEGER
) STRICT;

CREATE INDEX checkpoints_by_session ON checkpoints (session_id);
CREATE INDEX checkpoints_by_state ON checkpoints (state);
CREATE INDEX checkpoints_by_retained_until ON checkpoints (retained_until);

-- events(seq PK AUTOINCREMENT, session_id, kind, detail_json, created_at)
CREATE TABLE events (
  seq         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT,
  kind        TEXT    NOT NULL,
  detail_json TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;

CREATE INDEX events_by_session_seq ON events (session_id, seq);
CREATE INDEX events_by_created_at ON events (created_at);

-- operation_ledger(owner_id, operation_id, kind, session_id, params_hash,
--                  terminal_outcome, created_at,
--                  PRIMARY KEY (owner_id, operation_id))
CREATE TABLE operation_ledger (
  owner_id         TEXT    NOT NULL,
  operation_id     TEXT    NOT NULL,
  kind             TEXT    NOT NULL ${checkEnum("kind", OPERATION_KINDS)},
  session_id       TEXT,
  params_hash      TEXT    NOT NULL CHECK (length(params_hash) = 64),
  terminal_outcome TEXT    NOT NULL ${checkEnum("terminal_outcome", TERMINAL_OPERATION_STATES)},
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (owner_id, operation_id)
) STRICT;

CREATE INDEX operation_ledger_by_created_at ON operation_ledger (created_at);
`;

/**
 * Forward-only migrations. Index `i` migrates `user_version` `i` → `i + 1`;
 * {@link SCHEMA_VERSION} is the resulting version. Never edit a landed entry.
 */
export const MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => {
    db.exec(MIGRATION_1);
  },
  (db) => {
    db.exec(`
      ALTER TABLE sandboxes ADD COLUMN description TEXT NOT NULL DEFAULT '';
      ALTER TABLE sandboxes ADD COLUMN repository TEXT;
      ALTER TABLE sandboxes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE sandboxes ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sandboxes ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0;
      UPDATE sandboxes
         SET updated_at = created_at,
             last_activity_at = created_at;
      CREATE INDEX sandboxes_by_owner_repository_activity
          ON sandboxes (owner_id, repository, last_activity_at DESC);
      CREATE INDEX sandboxes_by_last_activity_at
          ON sandboxes (last_activity_at);
    `);
  },
  (db) => {
    // Sandboxes created with the former four-hour default should receive the
    // new retention policy on upgrade. Explicitly shorter or longer TTLs are
    // preserved because they represent a caller choice.
    db.exec(`
      UPDATE sandboxes
         SET ttl_seconds = 2592000,
             expires_at = last_activity_at + 2592000000
       WHERE state != 'destroyed' AND ttl_seconds = 14400;
    `);
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export const JOURNAL_TABLES = [
  "sandboxes",
  "operations",
  "commands",
  "command_output",
  "sturdy_refs",
  "checkpoints",
  "events",
  "operation_ledger",
] as const;

export type JournalTable = (typeof JOURNAL_TABLES)[number];

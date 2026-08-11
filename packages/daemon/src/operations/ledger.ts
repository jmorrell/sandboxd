/**
 * `operation_ledger` maintenance. SPEC.md §8.2 [rev-6], §13.
 *
 * §8.2: "Idempotency outlives artifact retention [rev-6]: when operation rows
 * and artifacts are pruned at `retentionDays`, a compact `operation_ledger`
 * row (owner, operationId, kind, session, params hash, terminal outcome) is
 * retained for `ledgerRetentionDays` (default 90). Replaying an operation
 * whose artifacts are gone returns its recorded terminal outcome with
 * `details.artifactsExpired: true` — it never re-executes; a params mismatch
 * is still `operation-conflict`. Only after ledger expiry may an operation ID
 * be reused."
 *
 * §13: "command spools and journal rows tombstoned and deleted after
 * `retentionDays` (default 7) ... `operation_ledger` rows outlive every other
 * artifact (`ledgerRetentionDays`, default 90)".
 *
 * The replay side of this contract lives in `envelope.ts`; this module owns
 * the transition (operation row → ledger row) and the ledger's own expiry.
 */

import type { DatabaseSync } from "node:sqlite";

import type { TerminalOperationState } from "@sandboxd/protocol";

import type { Clock } from "../clock.js";
import type { Journal } from "../journal/db.js";

/** §13: "deleted after `retentionDays` (default 7)". */
export const DEFAULT_RETENTION_DAYS = 7;

/** §8.2 [rev-6] / §13: "`ledgerRetentionDays`, default 90". */
export const DEFAULT_LEDGER_RETENTION_DAYS = 90;

export const DAY_MS = 86_400_000;

/**
 * Rough per-row cost fed to the prune accounting of §8.1 [rev-8]. The exact
 * figure does not matter — the accounting only decides *when* to run a
 * TRUNCATE checkpoint plus `PRAGMA incremental_vacuum`, and it also consults
 * SQLite's own freelist.
 */
const OPERATION_ROW_OVERHEAD_BYTES = 192;

export interface PruneOperationsOptions {
  readonly retentionDays?: number;
  readonly ledgerRetentionDays?: number;
  /** Override the clock's instant (tests, or a sweep with a captured `now`). */
  readonly now?: number;
}

export interface PruneOperationsResult {
  /** Operation rows moved into the ledger and deleted. */
  readonly archived: number;
  /** Ledger rows deleted because they aged past `ledgerRetentionDays`. */
  readonly ledgerPruned: number;
  /** Bytes reported to the journal's prune accounting. */
  readonly freedBytes: number;
  /** Whether the §8.1 compaction ran as a result. */
  readonly compacted: boolean;
}

interface PrunableOperationRow {
  readonly owner_id: string;
  readonly operation_id: string;
  readonly kind: string;
  readonly session_id: string | null;
  readonly params_hash: string;
  readonly state: string;
  readonly result_bytes: number;
  readonly created_at: number;
}

const SELECT_PRUNABLE = `
  SELECT owner_id, operation_id, kind, session_id, params_hash, state, created_at,
         COALESCE(length(result_json), 0) AS result_bytes
    FROM operations
   WHERE updated_at < ?
     AND state IN ('succeeded', 'failed', 'outcome-unknown')`;

const INSERT_LEDGER = `
  INSERT INTO operation_ledger (owner_id, operation_id, kind, session_id, params_hash,
                                terminal_outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (owner_id, operation_id) DO UPDATE SET
       kind = excluded.kind,
       session_id = excluded.session_id,
       params_hash = excluded.params_hash,
       terminal_outcome = excluded.terminal_outcome,
       created_at = excluded.created_at`;

const DELETE_OPERATION = `DELETE FROM operations WHERE owner_id = ? AND operation_id = ?`;

const DELETE_EXPIRED_LEDGER = `DELETE FROM operation_ledger WHERE created_at < ?`;

/**
 * Insert (or refresh) one compact ledger row. Exposed so recovery and the
 * destroy path can archive a single operation without a full prune pass.
 */
export function recordLedgerRow(
  db: DatabaseSync,
  row: {
    ownerId: string;
    operationId: string;
    kind: string;
    sessionId: string | null;
    paramsHash: string;
    terminalOutcome: TerminalOperationState;
    createdAt: number;
  },
): void {
  db.prepare(INSERT_LEDGER).run(
    row.ownerId,
    row.operationId,
    row.kind,
    row.sessionId,
    row.paramsHash,
    row.terminalOutcome,
    row.createdAt,
  );
}

/**
 * Prune terminal operation rows into ledger rows, then expire ledger rows.
 *
 * Non-terminal (`accepted`/`running`) operation rows are never pruned: they
 * are §8.4's recovery input, and archiving one would assert a terminal outcome
 * that was never reached.
 *
 * **Judgment call (flagged).** §8.1 gives `operation_ledger` a `created_at`
 * column without saying whose instant it records. It carries the *operation's*
 * `created_at` here, so `ledgerRetentionDays` measures the age of the
 * operation id — matching §8.2's "Only after ledger expiry may an operation ID
 * be reused". A consequence: `ledgerRetentionDays` must exceed
 * `retentionDays`, or a row would be archived and immediately expired; the
 * defaults (90 vs 7) satisfy that and the function does not enforce it.
 */
export function pruneOperations(
  journal: Journal,
  clock: Clock,
  options: PruneOperationsOptions = {},
): PruneOperationsResult {
  const now = options.now ?? clock.now();
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const ledgerRetentionDays = options.ledgerRetentionDays ?? DEFAULT_LEDGER_RETENTION_DAYS;

  const operationCutoff = now - retentionDays * DAY_MS;
  const ledgerCutoff = now - ledgerRetentionDays * DAY_MS;

  let freedBytes = 0;

  const { archived, ledgerPruned } = journal.withTx((db) => {
    const rows = db.prepare(SELECT_PRUNABLE).all(operationCutoff) as unknown as PrunableOperationRow[];
    for (const row of rows) {
      recordLedgerRow(db, {
        ownerId: row.owner_id,
        operationId: row.operation_id,
        kind: row.kind,
        sessionId: row.session_id,
        paramsHash: row.params_hash,
        terminalOutcome: row.state as TerminalOperationState,
        createdAt: row.created_at,
      });
      db.prepare(DELETE_OPERATION).run(row.owner_id, row.operation_id);
      freedBytes += OPERATION_ROW_OVERHEAD_BYTES + Number(row.result_bytes ?? 0);
    }
    const deleted = Number(db.prepare(DELETE_EXPIRED_LEDGER).run(ledgerCutoff).changes);
    freedBytes += deleted * OPERATION_ROW_OVERHEAD_BYTES;
    return { archived: rows.length, ledgerPruned: deleted };
  });

  journal.prune.notePrunedBytes(freedBytes);
  const compacted = journal.prune.maybeCompact();

  return { archived, ledgerPruned, freedBytes, compacted };
}

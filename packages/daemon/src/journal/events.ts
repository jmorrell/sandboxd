/**
 * The `events` journal. SPEC.md §8.1 (`events(seq PK AUTOINCREMENT,
 * session_id, kind, detail_json, created_at)`) and §13.1 [TL-11].
 *
 * §13.1: "The `events` journal emits structured records (not log lines) for:
 * creation and development-ready latency; stop/start duration; command wall
 * time and output bytes; workspace size; checkpoint size and duration; preview
 * readiness; cleanup duration and failures. ... Filesystem deletion is mark
 * (journal) → unlink → finalize (journal); crash between phases is repaired by
 * recovery pass 6."
 *
 * The kind vocabulary is deliberately **open** (no CHECK constraint in
 * `schema.ts`): §13.1 describes a growing measurement set, not a closed state
 * vocabulary. The constant below is a registry for discoverability, not a
 * validator.
 */

import type { DatabaseSync } from "node:sqlite";

import type { JsonObject } from "../json.js";

/** Every event kind the daemon writes today. Extend freely (§13.1). */
export const DAEMON_EVENT_KINDS = [
  // Lifecycle (§8.5)
  "sandbox-created",
  "sandbox-create-failed",
  "sandbox-stopped",
  "sandbox-started",
  "sandbox-expired",
  "sandbox-destroyed",
  "sandbox-failed",
  /** §8.7 [R1-3]: the dev CLI advanced a session's fencing generation. */
  "fence-advanced",
  /** §8.5 [rev-4]: expiry's best-effort checkpoint could not be written. */
  "final-checkpoint-failed",

  // Recovery (§8.4)
  "recovery-started",
  "recovery-completed",
  "checkpoint-adopted",
  "checkpoint-abandoned",
  "command-terminalized",
  "command-launched",
  "sandbox-repaired",
  "reconnect-failed",

  // Cleanup, journaled mark → unlink → finalize (§13.1)
  "machine-delete-marked",
  "machine-delete-finalized",
  "checkpoint-delete-marked",
  "checkpoint-delete-finalized",
  "preview-port-released",
  "refs-revoked",
  "retention-pruned",
] as const;

export type DaemonEventKind = (typeof DAEMON_EVENT_KINDS)[number];

const INSERT_EVENT = `
  INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (?, ?, ?, ?)`;

/**
 * Append one structured event. Must be called inside the transaction that
 * makes the change it records — §8.4 requires "every repair updates resource
 * and operation rows in one transaction", and a measurement that outlives a
 * rollback is a lie.
 *
 * `detail` is a plain JSON object; §6.1 forbids raw messages, host paths and
 * env values, so callers pass codes and counts.
 */
export function appendEvent(
  db: DatabaseSync,
  event: {
    sessionId: string | null;
    kind: DaemonEventKind;
    detail?: JsonObject;
    now: number;
  },
): void {
  db.prepare(INSERT_EVENT).run(
    event.sessionId,
    event.kind,
    JSON.stringify(event.detail ?? {}),
    event.now,
  );
}

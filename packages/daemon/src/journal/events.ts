
import type { DatabaseSync } from "node:sqlite";

import type { JsonObject } from "../json.js";

export const DAEMON_EVENT_KINDS = [
  "sandbox-created",
  "sandbox-create-failed",
  "sandbox-stopped",
  "sandbox-started",
  "sandbox-expired",
  "sandbox-destroyed",
  "sandbox-failed",
  "fence-advanced",
  "final-checkpoint-failed",

  "recovery-started",
  "recovery-completed",
  "checkpoint-adopted",
  "checkpoint-abandoned",
  "command-terminalized",
  "command-launched",
  "sandbox-repaired",
  "reconnect-failed",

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

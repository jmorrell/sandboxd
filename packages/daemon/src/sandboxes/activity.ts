import type { DatabaseSync } from "node:sqlite";

/**
 * Record meaningful use and extend the sandbox lifetime from that instant.
 * The per-sandbox TTL remains durable so operator/test policy changes do not
 * retroactively shorten already-retained workspaces.
 */
export function touchSandboxActivity(
  db: DatabaseSync,
  sessionId: string,
  now: number,
): void {
  db.prepare(
    `UPDATE sandboxes
        SET last_activity_at = ?, expires_at = ? + ttl_seconds * 1000
      WHERE session_id = ? AND state != 'destroyed'`,
  ).run(now, now, sessionId);
}

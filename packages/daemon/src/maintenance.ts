
/**
 * Runtime expiry and retention loop. Startup recovery handles deadlines that
 * elapsed while the daemon was down; this loop applies the same durable work
 * while it remains running.
 */

import type { Clock, TimerHandle } from "./clock.js";
import type { Journal } from "./journal/db.js";
import { CheckpointIdSchema } from "@sandboxd/protocol";
import type { DestroyResult } from "@sandboxd/protocol";
import { performance } from "node:perf_hooks";
import { ROOT_CONTEXT } from "@opentelemetry/api";
import type { ReconcileReport } from "./recovery/reconcile.js";
import { SANDBOXD_ATTRIBUTES, recordMaintenance, withWideSpan } from "./telemetry/index.js";

export const MAINTENANCE_INTERVAL_MS = 60_000;

export interface MaintenanceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly expire: (sessionId: string) => Promise<DestroyResult | null>;
  readonly stopIdle: (sessionId: string, idleBefore: number) => Promise<unknown>;
  readonly idleStopAfterMs: number;
  readonly collectGarbage: () => Promise<ReconcileReport["gc"]>;
}

export class MaintenanceLoop {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #expire: MaintenanceDeps["expire"];
  readonly #stopIdle: MaintenanceDeps["stopIdle"];
  readonly #idleStopAfterMs: number;
  readonly #collectGarbage: MaintenanceDeps["collectGarbage"];
  #timer: TimerHandle | null = null;
  #running: Promise<void> | null = null;
  #active = false;

  constructor(deps: MaintenanceDeps) {
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#expire = deps.expire;
    this.#stopIdle = deps.stopIdle;
    this.#idleStopAfterMs = deps.idleStopAfterMs;
    this.#collectGarbage = deps.collectGarbage;
  }

  start(): void {
    if (this.#active) return;
    this.#active = true;
    this.#schedule();
  }

  async stop(): Promise<void> {
    this.#active = false;
    if (this.#timer !== null) {
      this.#clock.clearTimer(this.#timer);
      this.#timer = null;
    }
    await this.#running;
  }

  #schedule(): void {
    if (!this.#active) return;
    this.#timer = this.#clock.setTimer(MAINTENANCE_INTERVAL_MS, () => {
      this.#timer = null;
      this.#running = this.#sweep().finally(() => {
        this.#running = null;
        this.#schedule();
      });
    });
  }

  async #sweep(): Promise<void> {
    const startedAt = performance.now();
    try {
      return await withWideSpan("sandboxd.maintenance", { parentContext: ROOT_CONTEXT }, async (span) => {
        const idleBefore = this.#clock.now() - this.#idleStopAfterMs;
        const idleRows = this.#journal.queryAll<{ session_id: string }>(
          `SELECT session_id FROM sandboxes
            WHERE state = 'ready' AND last_activity_at <= ?
              AND NOT EXISTS (
                SELECT 1 FROM commands
                 WHERE commands.session_id = sandboxes.session_id
                   AND commands.state IN ('accepted', 'running', 'cancel_requested')
              )
            ORDER BY last_activity_at, session_id`,
          idleBefore,
        );
        let idleStopped = 0;
        let idleStopFailed = 0;
        for (const row of idleRows) {
          try {
            const result = await this.#stopIdle(row.session_id, idleBefore);
            if (result !== null) idleStopped += 1;
          } catch {
            idleStopFailed += 1;
          }
        }
        const rows = this.#journal.queryAll<{ session_id: string }>(
          `SELECT session_id FROM sandboxes
            WHERE state IN ('ready', 'stopped') AND expires_at <= ?
            ORDER BY expires_at, session_id`,
          this.#clock.now(),
        );
        let expired = 0;
        let expireFailed = 0;
        let finalCheckpointCommitted = 0;
        let finalCheckpointSkipped = 0;

        for (const row of rows) {
          // Expiry is best effort. One backend or checkpoint failure must not
          // prevent another overdue sandbox, nor retention, from being serviced.
          try {
            const result = await this.#expire(row.session_id);
            expired += 1;
            if (result !== null) {
              if (CheckpointIdSchema.safeParse(result.finalCheckpoint).success) {
                finalCheckpointCommitted += 1;
              } else {
                finalCheckpointSkipped += 1;
              }
            }
          } catch {
            expireFailed += 1;
            // The lifecycle path journals its own truthful failure state.
          }
        }

        let garbageCollection = "succeeded";
        let reclaimedBytes = 0;
        let checkpointsDeleted = 0;
        let sandboxesPruned = 0;
        let commandsPruned = 0;
        try {
          const gc = await this.#collectGarbage();
          reclaimedBytes = gc.reclaimedBytes;
          checkpointsDeleted = gc.checkpointsDeleted;
          sandboxesPruned = gc.sandboxesPruned;
          commandsPruned = gc.commandsPruned;
        } catch {
          garbageCollection = "failed";
          // Startup reconciliation retries every durable cleanup item. A runtime
          // maintenance failure is likewise retried by the next sweep.
        }
        const outcome = expireFailed === 0 && garbageCollection === "succeeded"
          ? "succeeded"
          : "partial";
        span.setAttributes({
          "sandboxd.maintenance.overdue": rows.length,
          "sandboxd.maintenance.idle_candidates": idleRows.length,
          "sandboxd.maintenance.idle_stopped": idleStopped,
          "sandboxd.maintenance.idle_stop_failed": idleStopFailed,
          "sandboxd.maintenance.expired": expired,
          "sandboxd.maintenance.expire_failed": expireFailed,
          "sandboxd.maintenance.final_checkpoint_committed": finalCheckpointCommitted,
          "sandboxd.maintenance.final_checkpoint_skipped": finalCheckpointSkipped,
          "sandboxd.maintenance.garbage_collection": garbageCollection,
          "sandboxd.maintenance.checkpoints_deleted": checkpointsDeleted,
          "sandboxd.maintenance.sandboxes_pruned": sandboxesPruned,
          "sandboxd.maintenance.commands_pruned": commandsPruned,
          [SANDBOXD_ATTRIBUTES.maintenanceReclaimedBytes]: reclaimedBytes,
          "sandboxd.maintenance.outcome": outcome,
        });
        recordMaintenance(outcome, performance.now() - startedAt, reclaimedBytes);
      });
    } catch (error) {
      recordMaintenance("failed", performance.now() - startedAt, 0);
      throw error;
    }
  }
}

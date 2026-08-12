/**
 * Runtime expiry and retention maintenance (SPEC.md §8.5, §13).
 *
 * Startup reconciliation handles everything that became due while sandboxd
 * was not running. This loop handles the same durable journal deadlines while
 * the daemon stays up. It deliberately uses the injected Clock: expiry tests
 * never wait for wall time, and changing the system clock is observed at the
 * next bounded sweep.
 */

import type { Clock, TimerHandle } from "./clock.js";
import type { Journal } from "./journal/db.js";

export const MAINTENANCE_INTERVAL_MS = 60_000;

export interface MaintenanceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly expire: (sessionId: string) => Promise<unknown>;
  readonly collectGarbage: () => Promise<unknown>;
}

export class MaintenanceLoop {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #expire: MaintenanceDeps["expire"];
  readonly #collectGarbage: MaintenanceDeps["collectGarbage"];
  #timer: TimerHandle | null = null;
  #running: Promise<void> | null = null;
  #active = false;

  constructor(deps: MaintenanceDeps) {
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#expire = deps.expire;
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
    const rows = this.#journal.queryAll<{ session_id: string }>(
      `SELECT session_id FROM sandboxes
        WHERE state IN ('ready', 'stopped') AND expires_at <= ?
        ORDER BY expires_at, session_id`,
      this.#clock.now(),
    );

    for (const row of rows) {
      // Expiry is best effort. One backend or checkpoint failure must not
      // prevent another overdue sandbox, nor retention, from being serviced.
      try {
        await this.#expire(row.session_id);
      } catch {
        // The lifecycle path journals its own truthful failure state.
      }
    }

    try {
      await this.#collectGarbage();
    } catch {
      // Startup reconciliation retries every durable cleanup item. A runtime
      // maintenance failure is likewise retried by the next sweep.
    }
  }
}

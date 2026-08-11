/**
 * The injectable clock.
 *
 * SPEC.md §5: "Test seams are constructor-injected, never RPC [R2-15]: a
 * `Clock` (controllable in tests; drives expiry/retention) ...". §8.5 ("Expiry
 * is journal-clock-based (`Clock` injectable)"), §9.4 ("the deadline is
 * `started_at + timeoutSeconds` on the injectable `Clock`") and §13.1 ("All
 * intervals run on the injectable `Clock`") are its three consumers.
 *
 * The interface is deliberately minimal: epoch milliseconds plus a
 * `setTimeout`-shaped, handle-based timer API. Anything a daemon component
 * needs to schedule (expiry sweeps, command deadlines, the 5 s SIGTERM→SIGKILL
 * escalation, retention passes) is expressible with those two operations, and
 * a `TestClock` can drive all of them deterministically.
 */

/** Opaque handle returned by {@link Clock.setTimer}. */
export interface TimerHandle {
  readonly id: number;
}

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
  /**
   * Schedule `callback` to run no earlier than `delayMs` from now. A negative
   * delay is clamped to zero. Timers due at the same instant fire in
   * scheduling order.
   */
  setTimer(delayMs: number, callback: () => void): TimerHandle;
  /** Cancel a pending timer. Cancelling an already-fired handle is a no-op. */
  clearTimer(handle: TimerHandle): void;
}

/** Wall-clock implementation backed by `Date.now` / `setTimeout`. */
export class SystemClock implements Clock {
  #nextId = 1;
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();

  now(): number {
    return Date.now();
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const id = this.#nextId;
    this.#nextId += 1;
    const timeout = setTimeout(
      () => {
        this.#timers.delete(id);
        callback();
      },
      Math.max(0, delayMs),
    );
    // Daemon timers must never hold the process open on their own; the RPC
    // listener is what keeps sandboxd alive.
    timeout.unref?.();
    this.#timers.set(id, timeout);
    return { id };
  }

  clearTimer(handle: TimerHandle): void {
    const timeout = this.#timers.get(handle.id);
    if (timeout === undefined) return;
    clearTimeout(timeout);
    this.#timers.delete(handle.id);
  }

  /** Cancel every outstanding timer (daemon shutdown). */
  clearAll(): void {
    for (const timeout of this.#timers.values()) clearTimeout(timeout);
    this.#timers.clear();
  }
}

interface PendingTimer {
  readonly id: number;
  readonly due: number;
  readonly seq: number;
  readonly callback: () => void;
}

/**
 * Manually advanced clock for tests.
 *
 * `advance(ms)` fires every timer that becomes due within the interval, in
 * `(dueTime, schedulingOrder)` order, moving `now()` to each timer's due time
 * *before* invoking it — so a callback that reads the clock sees the instant
 * it was scheduled for, and a callback that schedules another timer inside the
 * same window still fires within that window.
 */
export class TestClock implements Clock {
  #now: number;
  #nextId = 1;
  #seq = 0;
  readonly #timers = new Map<number, PendingTimer>();

  constructor(startEpochMs = Date.UTC(2026, 0, 1, 0, 0, 0)) {
    if (!Number.isSafeInteger(startEpochMs) || startEpochMs < 0) {
      throw new RangeError("TestClock start must be a non-negative safe integer");
    }
    this.#now = startEpochMs;
  }

  now(): number {
    return this.#now;
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const id = this.#nextId;
    this.#nextId += 1;
    this.#seq += 1;
    this.#timers.set(id, {
      id,
      due: this.#now + Math.max(0, delayMs),
      seq: this.#seq,
      callback,
    });
    return { id };
  }

  clearTimer(handle: TimerHandle): void {
    this.#timers.delete(handle.id);
  }

  /** Number of timers still pending. */
  get pendingTimerCount(): number {
    return this.#timers.size;
  }

  /** Advance time by `ms`, firing everything that becomes due. */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError("TestClock.advance requires a non-negative interval");
    }
    const target = this.#now + ms;
    for (;;) {
      const next = this.#earliestDueBy(target);
      if (next === undefined) break;
      this.#timers.delete(next.id);
      if (next.due > this.#now) this.#now = next.due;
      next.callback();
    }
    this.#now = target;
  }

  /** Advance to an absolute instant. Time never runs backwards. */
  setTime(epochMs: number): void {
    if (epochMs < this.#now) {
      throw new RangeError("TestClock cannot move backwards");
    }
    this.advance(epochMs - this.#now);
  }

  #earliestDueBy(target: number): PendingTimer | undefined {
    let best: PendingTimer | undefined;
    for (const timer of this.#timers.values()) {
      if (timer.due > target) continue;
      if (
        best === undefined ||
        timer.due < best.due ||
        (timer.due === best.due && timer.seq < best.seq)
      ) {
        best = timer;
      }
    }
    return best;
  }
}

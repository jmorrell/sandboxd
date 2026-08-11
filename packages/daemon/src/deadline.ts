/**
 * `Clock`-based bounds on backend promises. SPEC.md §8.5, §9.4.
 *
 * §8.5 teardown honesty [rev-2]: "The 30 s bound on `Machine.delete` is a
 * timer on the daemon's promise, not an abort of the native call: at 30 s the
 * operation resolves `outcome-unknown`, a late return is ignored, and
 * reconciliation decides the final state."
 *
 * That sentence is the whole contract of this module: the work keeps running,
 * the daemon simply stops waiting. Nothing here cancels anything, and the
 * timer is on the injectable `Clock` so §16 steps 15 and 17 can drive it.
 */

import type { Clock } from "./clock.js";

/** Thrown by {@link withDeadline} when the bound elapses first. */
export class DeadlineExceededError extends Error {
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`deadline exceeded at ${label}`);
    this.name = "DeadlineExceededError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Resolve with `work`, or reject with {@link DeadlineExceededError} once
 * `timeoutMs` elapses on `clock` — whichever happens first.
 *
 * A late settlement of `work` is dropped on the floor: no unhandled rejection
 * (the original promise keeps its own handler) and no state change.
 */
export function withDeadline<T>(
  clock: Clock,
  timeoutMs: number,
  label: string,
  work: Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = clock.setTimer(timeoutMs, () => {
      if (settled) return;
      settled = true;
      reject(new DeadlineExceededError(label, timeoutMs));
    });
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clock.clearTimer(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clock.clearTimer(timer);
        reject(error instanceof Error ? error : new Error("backend rejected"));
      },
    );
  });
}

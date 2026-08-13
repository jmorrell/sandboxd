/**
 * Clock-based bounds on backend promises. A deadline stops the daemon from
 * waiting; it does not cancel the underlying native call. Late settlement is
 * ignored and recovery determines durable state when necessary.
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
      (error) => {
        if (settled) return;
        settled = true;
        clock.clearTimer(timer);
        reject(error instanceof Error ? error : new Error("backend rejected"));
      },
    );
  });
}

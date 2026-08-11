/**
 * Per-connection in-flight call accounting. SPEC.md §6.2 [R1-7].
 *
 * "Limits: ... <= 32 in-flight calls per connection".
 *
 * ## What "in flight" means here (scope, stated honestly)
 *
 * A call is in flight from the moment its method body is entered until that
 * body settles. `guard()` already wraps every public method on every target,
 * so it is the per-call hook this needs — the counter is incremented before
 * the body runs and decremented in a `finally`, which makes the bound exact
 * with respect to *concurrently executing* work.
 *
 * It does **not** bound frames a peer has pipelined but that Cap'n Web has not
 * yet dispatched: that queue is inside the library, with no public hook. The
 * §6.2 message cap (1 MiB) bounds how much a peer can pipeline in one message
 * and the 16-connection ceiling bounds the rest, so the resource this limit
 * actually protects — concurrent daemon work per connection, each unit of
 * which can hold a session mutex, a SQLite transaction or a backend call — is
 * the thing being counted.
 *
 * The limiter is created per connection (in `server.ts`, beside the session)
 * and threaded through every target that connection hands out, exactly like
 * the §6.2 auth rate limiter.
 */

import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";

/** §6.2: "<= 32 in-flight calls per connection". */
export const MAX_IN_FLIGHT_CALLS = 32;

export class CallLimiter {
  readonly #limit: number;
  #inFlight = 0;
  #rejected = 0;
  #peak = 0;

  constructor(limit: number = MAX_IN_FLIGHT_CALLS) {
    this.#limit = limit;
  }

  get limit(): number {
    return this.#limit;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  /** Highest concurrency this connection reached. Diagnostics only. */
  get peak(): number {
    return this.#peak;
  }

  /** How many calls this connection has had refused. Diagnostics only. */
  get rejected(): number {
    return this.#rejected;
  }

  /**
   * Claim a slot, or refuse the call.
   *
   * §6.1 gives `limit-exceeded` the `{ limit }` payload precisely so a caller
   * can see the bound it hit and throttle to it, which is why the limit is
   * reported rather than being an opaque failure.
   */
  enter(): void {
    if (this.#inFlight >= this.#limit) {
      this.#rejected += 1;
      throw failure(
        createSandboxdError("limit-exceeded", { details: { limit: this.#limit } }),
        { internalReason: "in-flight-calls" },
      );
    }
    this.#inFlight += 1;
    if (this.#inFlight > this.#peak) this.#peak = this.#inFlight;
  }

  /** Release a slot. Never drops below zero, even if called out of order. */
  exit(): void {
    if (this.#inFlight > 0) this.#inFlight -= 1;
  }
}

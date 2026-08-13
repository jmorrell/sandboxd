import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";

/** Maximum concurrently executing calls on one connection. */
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
   * `limit-exceeded` carries `{ limit }` so a caller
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

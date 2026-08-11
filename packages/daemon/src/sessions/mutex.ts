/**
 * The per-session operation mutex. SPEC.md §8.3 [R2-1, R2-10].
 *
 * "Each session has one daemon-side async mutex. Every external effect
 * (`Machine.*` call, workspace/checkpoint filesystem work) runs inside a
 * three-phase envelope executed under that mutex ... Fence advancement
 * acquires the same mutex: admitted operations finish; later calls from the
 * old generation fail at admit, before any effect. ... Incompatible operations
 * (exec vs. import vs. lifecycle) serialize on the same mutex; commands run
 * concurrently after launch, but their launch and terminal transactions go
 * through it."
 *
 * Acquisition is strictly FIFO: waiters chain onto the previous holder's
 * release, so an operation can never be starved by later arrivals. Different
 * session ids are independent — that is the whole point of keying it per
 * session.
 *
 * No dependency: a promise chain per key, with the key dropped once its chain
 * drains so the map does not grow with destroyed sandboxes.
 */

export class SessionMutex {
  /** Tail of the FIFO chain for each key. Absent means "free". */
  readonly #tails = new Map<string, Promise<void>>();
  readonly #waiting = new Map<string, number>();

  /**
   * Run `fn` with exclusive access to `sessionId`. Rejections propagate to the
   * caller and never poison the queue: the lock is released in a `finally`.
   */
  async withSessionLock<T>(sessionId: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = this.#tails.get(sessionId) ?? Promise.resolve();

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // `previous` is itself a chain of never-rejecting promises, so `tail`
    // cannot reject and a failed operation does not break the queue.
    const tail = previous.then(() => held);
    this.#tails.set(sessionId, tail);
    this.#waiting.set(sessionId, (this.#waiting.get(sessionId) ?? 0) + 1);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      const remaining = (this.#waiting.get(sessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.#waiting.delete(sessionId);
        // Only clear the tail if nobody queued behind us in the meantime.
        if (this.#tails.get(sessionId) === tail) this.#tails.delete(sessionId);
      } else {
        this.#waiting.set(sessionId, remaining);
      }
    }
  }

  /** True while some caller holds or is queued for the lock. */
  isBusy(sessionId: string): boolean {
    return this.#tails.has(sessionId);
  }

  /** Holder plus queued waiters for `sessionId`. */
  queueDepth(sessionId: string): number {
    return this.#waiting.get(sessionId) ?? 0;
  }

  /** Session ids with any outstanding holder or waiter. */
  activeSessions(): string[] {
    return [...this.#tails.keys()];
  }
}

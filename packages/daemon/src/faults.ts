/**
 * The injectable fault injector.
 *
 * SPEC.md §5: "a `FaultInjector` (drop-response-after-commit,
 * crash-at-labeled-point)". Acceptance step 9 (lost response, §16) and step 16
 * (crash mid-import / mid-checkpoint) are its consumers.
 *
 * Constructor-injected, never reachable over RPC.
 */

/**
 * Thrown by an armed {@link FaultInjector.crashPoint}. It models *daemon
 * death*, not an operation failure: the operation envelope deliberately does
 * not resolve an operation whose effect died this way, because a dead daemon
 * writes no resolve transaction. Recovery (§8.4) is what terminalizes the row
 * that is left behind.
 */
export class InjectedCrashError extends Error {
  readonly label: string;

  constructor(label: string) {
    super(`injected crash at ${label}`);
    this.name = "InjectedCrashError";
    this.label = label;
  }
}

export function isInjectedCrash(value: unknown): value is InjectedCrashError {
  return value instanceof InjectedCrashError;
}

export interface FaultInjector {
  /**
   * A labeled point at which the daemon may be made to "die". Throws
   * {@link InjectedCrashError} when the label is armed; otherwise returns.
   */
  crashPoint(label: string): void;
  /**
   * Consulted *after* an operation's resolve transaction commits. `true` means
   * the response never reached the caller (§8.2 replay-after-lost-response).
   * The journal state is already durable and correct.
   */
  dropResponseAfterCommit(operationKey: string): boolean;
}

/**
 * NUL separator for {@link operationKey}. Written with `fromCharCode` rather
 * than an escape so no control character appears in this source file.
 */
const KEY_SEPARATOR = String.fromCharCode(0);

/**
 * The idempotency key of §8.2, `(owner_id, operation_id)`, flattened into the
 * single string {@link FaultInjector.dropResponseAfterCommit} takes. NUL is
 * the separator because operation ids are printable ASCII (protocol
 * `OperationIdSchema`), so the encoding is unambiguous.
 */
export function operationKey(ownerId: string, operationId: string): string {
  return `${ownerId}${KEY_SEPARATOR}${operationId}`;
}

/** Production injector: never crashes, never drops. */
export const NoopFaultInjector: FaultInjector = Object.freeze({
  crashPoint(): void {},
  dropResponseAfterCommit(): boolean {
    return false;
  },
});

/**
 * Test injector: arm/disarm by label, count visits and firings.
 *
 * Arming is *counted*: `armCrash(label)` fires once by default, which is what
 * a crash test wants (crash, restart, then let the retry through).
 */
export class TestFaultInjector implements FaultInjector {
  readonly #armedCrashes = new Map<string, number>();
  readonly #armedDrops = new Map<string, number>();
  readonly #visits = new Map<string, number>();
  readonly #firings = new Map<string, number>();

  /** Arm `label` to throw on its next `times` visits. `Infinity` is allowed. */
  armCrash(label: string, times = 1): void {
    if (times <= 0) {
      this.#armedCrashes.delete(label);
      return;
    }
    this.#armedCrashes.set(label, times);
  }

  disarmCrash(label: string): void {
    this.#armedCrashes.delete(label);
  }

  /** Arm a dropped response for `key` (see {@link operationKey}). */
  armDropResponse(key: string, times = 1): void {
    if (times <= 0) {
      this.#armedDrops.delete(key);
      return;
    }
    this.#armedDrops.set(key, times);
  }

  disarmDropResponse(key: string): void {
    this.#armedDrops.delete(key);
  }

  disarmAll(): void {
    this.#armedCrashes.clear();
    this.#armedDrops.clear();
  }

  crashPoint(label: string): void {
    this.#visits.set(label, (this.#visits.get(label) ?? 0) + 1);
    const remaining = this.#armedCrashes.get(label);
    if (remaining === undefined) return;
    if (remaining <= 1) this.#armedCrashes.delete(label);
    else this.#armedCrashes.set(label, remaining - 1);
    this.#firings.set(label, (this.#firings.get(label) ?? 0) + 1);
    throw new InjectedCrashError(label);
  }

  dropResponseAfterCommit(key: string): boolean {
    this.#visits.set(key, (this.#visits.get(key) ?? 0) + 1);
    const remaining = this.#armedDrops.get(key);
    if (remaining === undefined) return false;
    if (remaining <= 1) this.#armedDrops.delete(key);
    else this.#armedDrops.set(key, remaining - 1);
    this.#firings.set(key, (this.#firings.get(key) ?? 0) + 1);
    return true;
  }

  /** How many times a label/key was consulted. */
  visits(label: string): number {
    return this.#visits.get(label) ?? 0;
  }

  /** How many times a label/key actually produced a fault. */
  hits(label: string): number {
    return this.#firings.get(label) ?? 0;
  }

  /** Every label/key consulted so far — handy for discovering label names. */
  observedLabels(): string[] {
    return [...this.#visits.keys()].sort();
  }

  reset(): void {
    this.disarmAll();
    this.#visits.clear();
    this.#firings.clear();
  }
}

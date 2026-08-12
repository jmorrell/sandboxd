/**
 * Throwable wrappers around the protocol's wire errors.
 *
 * SPEC.md §6.1: "One module owns every externally visible string ... Raw SDK
 * errors, host paths, stack traces, env values, and archive member names never
 * leave the daemon; journal rows store internal reason codes plus sanitized
 * detail."
 *
 * `@sandboxd/protocol` owns the *values* (`createSandboxdError`). This module
 * owns the *exception* that carries one, plus the internal-reason discipline:
 * an internal reason is a short closed-vocabulary token, never a message.
 */

import type { SandboxdError, TerminalOperationState } from "@sandboxd/protocol";
import { z } from "zod";

/**
 * Internal reason codes are daemon-private breadcrumbs persisted next to a
 * failed operation's sanitized wire code (§8.2 `result_json`). They must look
 * like a code, never like a message — the pattern is what stops an SDK error
 * string from being smuggled into the journal.
 */
export const INTERNAL_REASON_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

/** Fallback used when a caller supplies something that is not a reason code. */
export const UNCLASSIFIED_INTERNAL_REASON = "unclassified";
const InternalReasonSchema = z.string().regex(INTERNAL_REASON_PATTERN);

/**
 * Coerce an arbitrary value into a safe internal reason code. Anything that is
 * not already a short lowercase token collapses to
 * {@link UNCLASSIFIED_INTERNAL_REASON}, so no free text can reach a journal row.
 */
export function sanitizeInternalReason<T>(value: T): string {
  const result = InternalReasonSchema.safeParse(value);
  return result.success ? result.data : UNCLASSIFIED_INTERNAL_REASON;
}

export interface SandboxdExceptionInit {
  /** Daemon-private classification; never crosses the RPC boundary. */
  readonly internalReason?: string | undefined;
  /**
   * Set when this exception *is* a recorded operation outcome being replayed
   * (§8.2). Daemon-side callers and tests can read the exact recorded terminal
   * state even when the wire code has to summarize it.
   */
  readonly terminalOutcome?: TerminalOperationState | undefined;
  readonly cause?: unknown;
}

/**
 * The daemon-side throwable form of a {@link SandboxdError}.
 *
 * `message` is the protocol's fixed template for the code — nothing else. The
 * RPC layer serializes `wire` verbatim; everything else on this object stays
 * inside the daemon.
 */
export class SandboxdException extends Error {
  readonly wire: SandboxdError;
  readonly internalReason: string | undefined;
  readonly terminalOutcome: TerminalOperationState | undefined;

  constructor(wire: SandboxdError, init: SandboxdExceptionInit = {}) {
    super(wire.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "SandboxdException";
    this.wire = wire;
    this.internalReason =
      init.internalReason === undefined
        ? undefined
        : sanitizeInternalReason(init.internalReason);
    this.terminalOutcome = init.terminalOutcome;
  }

  get code(): SandboxdError["code"] {
    return this.wire.code;
  }
}

/** Convenience constructor: `throw failure(createSandboxdError("fenced"))`. */
export function failure(
  wire: SandboxdError,
  init: SandboxdExceptionInit = {},
): SandboxdException {
  return new SandboxdException(wire, init);
}

export function isSandboxdException<T>(value: T): value is T & SandboxdException {
  return value instanceof SandboxdException;
}

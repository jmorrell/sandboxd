/**
 * The RPC error boundary. SPEC.md §6.1.
 *
 * "One module owns every externally visible string: RPC errors, command
 * `error` events, `last_error`, journal `detail_json`, and log lines all pass
 * through it. ... Raw SDK errors, host paths, stack traces, env values, and
 * archive member names never leave the daemon".
 *
 * `@sandboxd/protocol` owns the error *values*; this module owns their
 * **encoding on the wire** and, more importantly, the guarantee that nothing
 * else can reach a client.
 *
 * ## The encoding
 *
 * The encoding is **protocol**, not daemon policy: `@sandboxd/protocol`'s
 * error module defines it and both ends import `encodeWireError` /
 * `decodeWireError` from there, so the daemon and the client cannot drift.
 * In short: an RPC failure is an `Error` whose `message` is
 * `JSON.stringify(SandboxdError)` and which carries no other properties.
 *
 * What *this* module owns is enforcing it.
 *
 * ## Two independent gates
 *
 * 1. Every RPC method body runs inside {@link guard}, which converts anything
 *    thrown into a {@link SandboxdRpcError}.
 * 2. The session's `onSendError` hook ({@link sanitizeOutgoingError}) is
 *    applied by Cap'n Web to *every* error it serializes — including ones no
 *    method body produced, such as "no such method", argument-count errors and
 *    internal RPC faults. That is the gate that makes §6.1's "one module owns
 *    every externally visible string" true rather than aspirational.
 *
 * Both strip the stack. Cap'n Web's default is already to omit it, but the
 * default applies to the *original* error, whose message would then leak; a
 * replacement error carries its own fresh stack (pointing at daemon source
 * paths) unless it is removed explicitly.
 */

import type { SandboxdError } from "@sandboxd/protocol";
import { createSandboxdError, decodeWireError, encodeWireError } from "@sandboxd/protocol";

import { SandboxdException } from "../errors.js";
import {
  SANDBOXD_ATTRIBUTES,
  SpanKind,
  setMainSpanError,
  withWideSpan,
} from "../telemetry/index.js";
import type { Attributes } from "@opentelemetry/api";
import type { RpcSessionTelemetry } from "../telemetry/index.js";
import type { CallLimiter } from "./call-limiter.js";
import { recordRpcCall } from "../telemetry/operational-metrics.js";
import { performance } from "node:perf_hooks";

/** Marks an error that has already been reduced to a protocol error. */
export const SANDBOXD_RPC_ERROR_NAME = "SandboxdRpcError";

/**
 * The only error type this daemon throws across an RPC boundary.
 *
 * `message` is the JSON encoding; `wire` is the same value kept in structured
 * form for daemon-side callers and tests. Only `message` crosses.
 */
export class SandboxdRpcError extends Error {
  readonly wire: SandboxdError;

  constructor(wire: SandboxdError) {
    super(encodeWireError(wire));
    this.name = SANDBOXD_RPC_ERROR_NAME;
    this.wire = wire;
  }
}

/**
 * Re-exported so daemon code has one import for the error boundary. The
 * encoding itself is protocol, not daemon policy — see the wire-encoding
 * section of `@sandboxd/protocol`'s error module.
 */
export { decodeWireError, encodeWireError };

/** Remove a stack without leaving the property enumerable or absent-but-getter. */
function stripStack<E extends Error>(error: E): E {
  Object.defineProperty(error, "stack", {
    value: undefined,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return error;
}

/**
 * The opaque fallback. Every unrecognized throw becomes this and nothing else:
 * no message, no cause, no code beyond `backend-failure`.
 */
export function opaqueRpcError(): SandboxdRpcError {
  return new SandboxdRpcError(createSandboxdError("backend-failure"));
}

/**
 * Reduce any thrown value to a {@link SandboxdRpcError}.
 *
 * A {@link SandboxdException} carries a protocol error already — that is the
 * whole point of the daemon's internal error type — so its `wire` is used
 * verbatim. Everything else (an SDK throw, a `TypeError`, a string, a Zod
 * error) collapses to `backend-failure`: §6.1 forbids raw messages, and
 * guessing a more specific code from an unknown throw would be a lie.
 */
export function toRpcError(cause: unknown): SandboxdRpcError {
  if (cause instanceof SandboxdRpcError) return cause;
  if (cause instanceof SandboxdException) return new SandboxdRpcError(cause.wire);
  return opaqueRpcError();
}

/**
 * Wrap an RPC method body. Every public method on every target uses this, so
 * there is no path from domain code to the wire that skips sanitization.
 *
 * It is also the per-call hook §6.2's "<= 32 in-flight calls per connection"
 * needs: `limiter.enter()` runs synchronously before the body (an async
 * function executes up to its first `await` on call), so concurrent calls are
 * counted at dispatch and the excess is refused with `limit-exceeded` without
 * the body ever running. `limiter` is explicit rather than optional so a new
 * target cannot silently opt out of the bound; pass `null` only where no
 * connection owns the call.
 */
export interface RpcCallDescriptor {
  readonly capability: "Bootstrap" | "SandboxControl" | "SandboxSession" | "Command";
  readonly method: string;
  readonly attributes?: Attributes;
  readonly session?: RpcSessionTelemetry;
}

export function guard<T>(
  limiter: CallLimiter | null,
  descriptor: RpcCallDescriptor,
  body: () => T | Promise<T>,
): Promise<T> {
  const attributes: Attributes = {
    [SANDBOXD_ATTRIBUTES.rpcCapability]: descriptor.capability,
    [SANDBOXD_ATTRIBUTES.rpcMethod]: descriptor.method,
    ...descriptor.attributes,
  };
  if (descriptor.session !== undefined) {
    attributes[SANDBOXD_ATTRIBUTES.rpcConnectionId] = descriptor.session.connectionId;
  }
  const spanOptions = descriptor.session === undefined
    ? { kind: SpanKind.SERVER, attributes }
    : { kind: SpanKind.SERVER, attributes, parentContext: descriptor.session.context };
  return withWideSpan(`sandboxd.rpc ${descriptor.capability}.${descriptor.method}`, spanOptions, async (span) => {
    const startedAt = performance.now();
    let outcome = "failed";
    let entered = false;
    try {
      if (limiter !== null) {
        span.setAttribute(SANDBOXD_ATTRIBUTES.rpcLimit, limiter.limit);
        limiter.enter();
        entered = true;
        span.setAttribute(SANDBOXD_ATTRIBUTES.rpcInFlight, limiter.inFlight);
      }
      const result = await body();
      span.setAttribute(SANDBOXD_ATTRIBUTES.rpcOutcome, "succeeded");
      outcome = "succeeded";
      return result;
    } catch (thrown) {
      const rpcError = toRpcError(thrown);
      const errorAttributes: Attributes = {
        [SANDBOXD_ATTRIBUTES.rpcOutcome]: "failed",
        [SANDBOXD_ATTRIBUTES.errorCode]: rpcError.wire.code,
        [SANDBOXD_ATTRIBUTES.errorRetryable]: rpcError.wire.retryable,
      };
      if (thrown instanceof SandboxdException && thrown.internalReason !== undefined) {
        errorAttributes[SANDBOXD_ATTRIBUTES.errorReason] = thrown.internalReason;
      }
      setMainSpanError(errorAttributes);
      throw stripStack(rpcError);
    } finally {
      if (entered) limiter?.exit();
      recordRpcCall(descriptor.method, outcome, performance.now() - startedAt);
    }
  });
}

/**
 * A bare `Error` carrying only the encoded protocol error.
 *
 * **Not** a {@link SandboxdRpcError}: Cap'n Web propagates an error's own
 * enumerable properties, so a subclass with a `wire` field would put a second,
 * structured copy of the payload on the wire. That copy happens to be
 * sanitized, but §6.1 asks for *one* externally visible representation, and
 * anything reachable through an own property is a channel a future field could
 * leak through. The rich type stays inside the daemon; only this crosses.
 * (Verified by test, not assumed.)
 */
function bareWireError(wire: SandboxdError): Error {
  return stripStack(new Error(encodeWireError(wire)));
}

/**
 * Cap'n Web's `onSendError` hook: the last gate before serialization.
 *
 * Returns a stack-free, property-free `Error` whose message is a protocol
 * error JSON. An error that already went through {@link guard} keeps its
 * (already sanitized) payload; anything else — including errors Cap'n Web
 * itself raises, which no method body ever sees — becomes an opaque
 * `backend-failure`.
 */
export function sanitizeOutgoingError(error: Error): Error {
  if (error instanceof SandboxdRpcError) return bareWireError(error.wire);
  // Defence in depth: a message that already *is* a valid wire error (for
  // instance one that crossed a nested session) is preserved; nothing else is.
  const decoded = decodeWireError(error.message);
  if (decoded !== null) return bareWireError(decoded);
  return bareWireError(opaqueRpcError().wire);
}

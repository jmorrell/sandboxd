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
 * error) collapses to `backend-failure`. Raw internal messages cannot cross
 * the boundary, and guessing a more specific code would be misleading.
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
 * It is also the per-call hook for the in-flight limit: `limiter.enter()`
 * runs synchronously before the body (an async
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
 * structured copy of the payload on the wire. Anything reachable through an
 * own property is a channel a future field could leak through. The rich type
 * stays inside the daemon; only this bare error crosses.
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

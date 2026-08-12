import { randomUUID } from "node:crypto";

import { ROOT_CONTEXT, SpanKind, context, createContextKey, trace } from "@opentelemetry/api";
import type { Context, Span } from "@opentelemetry/api";

import type { Clock, TimerHandle } from "../clock.js";
import { SystemClock } from "../clock.js";
import {
  INSTRUMENTATION_NAME,
  SANDBOXD_ATTRIBUTES,
  SERVICE_VERSION,
} from "./attributes.js";

const tracer = trace.getTracer(INSTRUMENTATION_NAME, SERVICE_VERSION);
const RPC_SESSION_SPAN_KEY = createContextKey("sandboxd-rpc-session-span");

/** Keep long-lived connection roots bounded without changing connection identity. */
export const RPC_SESSION_ROTATION_MS = 30_000;

/** One RPC client connection, represented by bounded root-span segments. */
export class RpcSessionTelemetry {
  readonly connectionId = randomUUID();
  readonly #clock: Clock;
  #context: Context;
  #span: Span;
  #segment = 0;
  #rotationTimer: TimerHandle | null = null;
  #ended = false;

  constructor(transport: "unix" | "tcp", clock: Clock = new SystemClock()) {
    this.#clock = clock;
    this.#span = this.#startSegment(transport);
    this.#context = this.#contextFor(this.#span);
    this.#scheduleRotation(transport);
  }

  /** Current root context; calls begun before a rotation retain their parent. */
  get context(): Context {
    return this.#context;
  }

  #contextFor(span: Span): Context {
    return trace.setSpan(
      ROOT_CONTEXT.setValue(RPC_SESSION_SPAN_KEY, span),
      span,
    );
  }

  #startSegment(transport: "unix" | "tcp"): Span {
    return tracer.startSpan("sandboxd.rpc.session", {
      kind: SpanKind.SERVER,
      attributes: {
        [SANDBOXD_ATTRIBUTES.main]: true,
        [SANDBOXD_ATTRIBUTES.rpcConnectionId]: this.connectionId,
        [SANDBOXD_ATTRIBUTES.rpcSessionSegment]: this.#segment,
        "sandboxd.rpc.transport": transport,
      },
    }, ROOT_CONTEXT);
  }

  #scheduleRotation(transport: "unix" | "tcp"): void {
    this.#rotationTimer = this.#clock.setTimer(RPC_SESSION_ROTATION_MS, () => {
      this.#rotationTimer = null;
      if (this.#ended) return;

      this.#span.setAttribute(SANDBOXD_ATTRIBUTES.rpcSessionEndReason, "rotation");
      this.#span.end();
      this.#segment += 1;
      this.#span = this.#startSegment(transport);
      this.#context = this.#contextFor(this.#span);
      this.#scheduleRotation(transport);
    });
  }

  end(options: { inFlight: number; peak: number; rejected: number }): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.#rotationTimer !== null) {
      this.#clock.clearTimer(this.#rotationTimer);
      this.#rotationTimer = null;
    }
    this.#span.setAttributes({
      "sandboxd.rpc.in_flight_at_close": options.inFlight,
      "sandboxd.rpc.peak_in_flight": options.peak,
      "sandboxd.rpc.rejected_calls": options.rejected,
      [SANDBOXD_ATTRIBUTES.rpcSessionEndReason]: "connection_close",
    });
    this.#span.end();
  }
}

/** The connection root carried through child RPC contexts, if one exists. */
export function activeRpcSessionContext(): Context | undefined {
  const value = context.active().getValue(RPC_SESSION_SPAN_KEY);
  return value instanceof Object && "spanContext" in value
    ? trace.setSpan(ROOT_CONTEXT, value as Span)
    : undefined;
}

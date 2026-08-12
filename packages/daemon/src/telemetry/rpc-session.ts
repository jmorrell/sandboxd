import { randomUUID } from "node:crypto";

import { ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import type { Context, Span } from "@opentelemetry/api";

import {
  INSTRUMENTATION_NAME,
  SANDBOXD_ATTRIBUTES,
  SERVICE_VERSION,
} from "./attributes.js";

const tracer = trace.getTracer(INSTRUMENTATION_NAME, SERVICE_VERSION);

/** One bounded RPC client session, from WebSocket acceptance through close. */
export class RpcSessionTelemetry {
  readonly connectionId = randomUUID();
  readonly context: Context;
  readonly #span: Span;
  #ended = false;

  constructor(transport: "unix" | "tcp") {
    this.#span = tracer.startSpan("sandboxd.rpc.session", {
      kind: SpanKind.SERVER,
      attributes: {
        [SANDBOXD_ATTRIBUTES.main]: true,
        [SANDBOXD_ATTRIBUTES.rpcConnectionId]: this.connectionId,
        "sandboxd.rpc.transport": transport,
      },
    }, ROOT_CONTEXT);
    this.context = trace.setSpan(ROOT_CONTEXT, this.#span);
  }

  end(options: { inFlight: number; peak: number; rejected: number }): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#span.setAttributes({
      "sandboxd.rpc.in_flight_at_close": options.inFlight,
      "sandboxd.rpc.peak_in_flight": options.peak,
      "sandboxd.rpc.rejected_calls": options.rejected,
    });
    this.#span.end();
  }
}

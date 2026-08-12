import {
  SpanKind,
  SpanStatusCode,
  context,
  createContextKey,
  trace,
} from "@opentelemetry/api";
import type { Attributes, Context, Link, Span, SpanOptions } from "@opentelemetry/api";

import {
  INSTRUMENTATION_NAME,
  SANDBOXD_ATTRIBUTES,
  SERVICE_VERSION,
} from "./attributes.js";

const MAIN_SPAN_KEY = createContextKey("sandboxd-main-wide-span");
const tracer = trace.getTracer(INSTRUMENTATION_NAME, SERVICE_VERSION);

export interface WideSpanOptions {
  readonly kind?: SpanKind;
  readonly attributes?: Attributes;
  readonly links?: Link[];
  readonly parentContext?: Context;
}

/**
 * Run one unit of work with a span that remains addressable as the main wide
 * event even while narrower child spans become active.
 */
export function withWideSpan<T>(
  name: string,
  options: WideSpanOptions,
  body: (span: Span) => T | Promise<T>,
): Promise<T> {
  const spanOptions: SpanOptions = {};
  if (options.kind !== undefined) spanOptions.kind = options.kind;
  spanOptions.attributes = { [SANDBOXD_ATTRIBUTES.main]: true };
  if (options.attributes !== undefined) {
    Object.assign(spanOptions.attributes, options.attributes);
  }
  if (options.links !== undefined) spanOptions.links = options.links;

  const parentContext = options.parentContext ?? context.active();
  return tracer.startActiveSpan(name, spanOptions, parentContext, async (span) => {
    const mainContext = context.active().setValue(MAIN_SPAN_KEY, span);
    try {
      return await context.with(mainContext, () => body(span));
    } catch (error) {
      // Never record the exception: its message and stack are outside the
      // telemetry data policy. The boundary that sanitized it adds fields.
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function mainSpan(): Span | undefined {
  const value = context.active().getValue(MAIN_SPAN_KEY);
  return value instanceof Object && "spanContext" in value ? value as Span : undefined;
}

export function setMainSpanAttributes(attributes: Attributes): void {
  mainSpan()?.setAttributes(attributes);
}

export function addMainSpanEvent(name: string, attributes?: Attributes): void {
  mainSpan()?.addEvent(name, attributes);
}

export function setMainSpanError(attributes?: Attributes): void {
  const span = mainSpan();
  if (span === undefined) return;
  if (attributes !== undefined) span.setAttributes(attributes);
  span.setStatus({ code: SpanStatusCode.ERROR });
}

export function linksToMainSpan(): Link[] {
  const span = mainSpan();
  return span === undefined ? [] : [{ context: span.spanContext() }];
}

export { SpanKind };

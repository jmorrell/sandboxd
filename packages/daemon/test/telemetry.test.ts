import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../src/errors.js";
import { TestClock } from "../src/clock.js";
import { CallLimiter } from "../src/rpc/call-limiter.js";
import { guard } from "../src/rpc/wire-errors.js";
import {
  SANDBOXD_ATTRIBUTES,
  RpcSessionTelemetry,
  addMainSpanEvent,
  linksToMainSpan,
  setMainSpanAttributes,
  telemetryEnabled,
  withWideSpan,
} from "../src/telemetry/index.js";

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor(exporter);
const sdk = new NodeSDK({
  spanProcessors: [processor],
});

beforeAll(() => {
  sdk.start();
});

afterAll(async () => {
  await sdk.shutdown();
});

describe("telemetry configuration", () => {
  it("requires explicit enablement", () => {
    expect(telemetryEnabled({})).toBe(false);
    expect(telemetryEnabled({ SANDBOXD_OTEL_ENABLED: "0" })).toBe(false);
    expect(telemetryEnabled({ SANDBOXD_OTEL_ENABLED: "1" })).toBe(true);
  });
});

describe("wide spans", () => {
  it("marks the wide span as main and enriches it through child spans", async () => {
    exporter.reset();

    await withWideSpan("sandboxd.test.wide", {}, async () => {
      await trace.getTracer("sandboxd-test").startActiveSpan(
        "sandboxd.test.child",
        async (child) => {
          setMainSpanAttributes({ "sandboxd.test.result": "ok" });
          addMainSpanEvent("sandboxd.test.phase", { "sandboxd.test.phase": "child" });
          expect(linksToMainSpan()).toHaveLength(1);
          child.end();
        },
      );
    });
    await processor.forceFlush();

    const spans = exporter.getFinishedSpans();
    expect(spans.map(({ name }) => name)).toEqual([
      "sandboxd.test.child",
      "sandboxd.test.wide",
    ]);
    const wide = spans.find(({ name }) => name === "sandboxd.test.wide");
    const child = spans.find(({ name }) => name === "sandboxd.test.child");

    expect(wide?.attributes).toMatchObject({
      [SANDBOXD_ATTRIBUTES.main]: true,
      "sandboxd.test.result": "ok",
    });
    expect(wide?.events).toEqual([
      expect.objectContaining({
        name: "sandboxd.test.phase",
        attributes: { "sandboxd.test.phase": "child" },
      }),
    ]);
    expect(child?.attributes[SANDBOXD_ATTRIBUTES.main]).toBeUndefined();
  });

  it("records failure status without copying an exception message", async () => {
    exporter.reset();

    await expect(
      withWideSpan("sandboxd.test.failure", {}, () => {
        throw new Error("secret path /Users/example/private");
      }),
    ).rejects.toThrow("secret path");
    await processor.forceFlush();

    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).not.toBe(0);
    expect(span?.status.message).toBeUndefined();
    expect(span?.events).toEqual([]);
  });
});

describe("RPC wide spans", () => {
  it("groups calls under a connection root with a stable correlation id", async () => {
    exporter.reset();
    const session = new RpcSessionTelemetry("unix");

    await guard(
      null,
      { capability: "SandboxControl", method: "capabilities", session },
      () => "result",
    );
    session.end({ inFlight: 0, peak: 1, rejected: 0 });
    await processor.forceFlush();

    const spans = exporter.getFinishedSpans();
    const root = spans.find(({ name }) => name === "sandboxd.rpc.session");
    const call = spans.find(({ name }) => name.endsWith("SandboxControl.capabilities"));
    expect(call?.spanContext().traceId).toBe(root?.spanContext().traceId);
    expect(call?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(call?.attributes[SANDBOXD_ATTRIBUTES.rpcConnectionId]).toBe(
      root?.attributes[SANDBOXD_ATTRIBUTES.rpcConnectionId],
    );
  });

  it("rotates long-lived connections while preserving each call's parent segment", async () => {
    exporter.reset();
    const clock = new TestClock();
    const session = new RpcSessionTelemetry("unix", clock);
    let releaseFirst!: () => void;
    const firstCall = guard(
      null,
      { capability: "SandboxControl", method: "first", session },
      async () => {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return "first";
      },
    );

    // The first call started under segment zero and remains there while its
    // parent is rotated out. A new call observes segment one.
    clock.advance(30_000);
    await guard(
      null,
      { capability: "SandboxControl", method: "second", session },
      () => "second",
    );
    releaseFirst();
    await firstCall;
    session.end({ inFlight: 0, peak: 1, rejected: 0 });
    await processor.forceFlush();

    const spans = exporter.getFinishedSpans();
    const roots = spans.filter(({ name }) => name === "sandboxd.rpc.session");
    const first = spans.find(({ name }) => name.endsWith("SandboxControl.first"));
    const second = spans.find(({ name }) => name.endsWith("SandboxControl.second"));
    expect(roots).toHaveLength(2);
    expect(roots.map((span) => span.attributes[SANDBOXD_ATTRIBUTES.rpcSessionSegment])).toEqual([0, 1]);
    expect(roots.map((span) => span.attributes[SANDBOXD_ATTRIBUTES.rpcSessionEndReason])).toEqual([
      "rotation",
      "connection_close",
    ]);
    expect(new Set(roots.map((span) => span.attributes[SANDBOXD_ATTRIBUTES.rpcConnectionId]))).toHaveLength(1);
    expect(first?.parentSpanContext?.spanId).toBe(roots[0]?.spanContext().spanId);
    expect(second?.parentSpanContext?.spanId).toBe(roots[1]?.spanContext().spanId);
    expect(first?.spanContext().traceId).not.toBe(second?.spanContext().traceId);
  });

  it("records stable method, admission, identity, and success attributes", async () => {
    exporter.reset();

    await expect(guard(
      new CallLimiter(2),
      {
        capability: "SandboxSession",
        method: "inspect",
        attributes: { [SANDBOXD_ATTRIBUTES.sessionId]: "session-test" },
      },
      () => "result",
    )).resolves.toBe("result");
    await processor.forceFlush();

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("sandboxd.rpc SandboxSession.inspect");
    expect(span?.attributes).toMatchObject({
      main: true,
      "rpc.method": "inspect",
      "sandboxd.rpc.capability": "SandboxSession",
      "sandboxd.rpc.in_flight": 1,
      "sandboxd.rpc.limit": 2,
      "sandboxd.rpc.outcome": "succeeded",
      "sandboxd.session.id": "session-test",
    });
  });

  it("records only sanitized error fields", async () => {
    exporter.reset();

    await expect(guard(
      null,
      { capability: "Bootstrap", method: "authenticate" },
      () => {
        throw failure(createSandboxdError("invalid-reference"), {
          internalReason: "grant-invalid",
          cause: new Error("secret grant value"),
        });
      },
    )).rejects.toMatchObject({ wire: { code: "invalid-reference" } });
    await processor.forceFlush();

    const [span] = exporter.getFinishedSpans();
    expect(span?.attributes).toMatchObject({
      "sandboxd.error.code": "invalid-reference",
      "sandboxd.error.internal_reason": "grant-invalid",
      "sandboxd.error.retryable": false,
      "sandboxd.rpc.outcome": "failed",
    });
    expect(JSON.stringify({
      attributes: span?.attributes,
      events: span?.events,
      links: span?.links,
      name: span?.name,
      resource: span?.resource.attributes,
      status: span?.status,
    })).not.toContain("secret grant value");
  });
});

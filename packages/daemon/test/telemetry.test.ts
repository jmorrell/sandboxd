import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  SANDBOXD_ATTRIBUTES,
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

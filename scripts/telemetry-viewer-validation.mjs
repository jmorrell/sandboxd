const DEFAULT_RPC_ENDPOINT = "http://localhost:8000/rpc";
const MAX_TIME_NS = "9223372036854775807";
const ALLOWED_RESOURCE_ATTRIBUTES = new Set([
  "service.name",
  "service.version",
  "service.instance.id",
  "deployment.environment.name",
  "sandboxd.telemetry.schema_version",
  "sandboxd.backend.name",
  "sandboxd.backend.version",
]);

/** Validate one exact sandboxd process against otel-desktop-viewer's JSON-RPC API. */
export async function validateViewerTelemetry(options) {
  const endpoint = options.endpoint ?? DEFAULT_RPC_ENDPOINT;
  const startNs = millisecondsToNanoseconds(options.startedAtMs);
  const endNs = MAX_TIME_NS;
  const traces = await waitFor(async () => {
    const found = await spansForInstance(endpoint, startNs, endNs, options.instanceId);
    return hasEverySpan(found, options.requiredSpanNames) ? found : undefined;
  }, options.timeoutMs ?? 10_000);

  const serialized = JSON.stringify(traces);
  for (const sensitive of options.sensitiveValues ?? []) {
    if (serialized.includes(sensitive)) {
      throw new Error(`viewer telemetry contains forbidden sentinel ${JSON.stringify(sensitive)}`);
    }
  }

  for (const span of traces) {
    const resourceKeys = attributeMap(span.resource?.attributes ?? []);
    for (const key of resourceKeys.keys()) {
      if (!ALLOWED_RESOURCE_ATTRIBUTES.has(key)) {
        throw new Error(`viewer telemetry contains forbidden resource attribute ${key}`);
      }
    }
    if (isWideSpan(span.name) && attributeMap(span.attributes ?? []).get("main") !== "true") {
      throw new Error(`wide span ${span.name} is missing main=true`);
    }
  }

  const metrics = await waitFor(async () => {
    const summaries = await rpc(endpoint, "searchMetricSummaries", [startNs, endNs]);
    const names = new Set(summaries.map((summary) => summary.name));
    return options.requiredMetricNames.every((name) => names.has(name)) ? summaries : undefined;
  }, options.timeoutMs ?? 10_000);

  for (const name of options.requiredMetricNames) {
    const summary = metrics.find((candidate) => candidate.name === name);
    if (summary === undefined) throw new Error(`viewer metric ${name} disappeared`);
    const metric = await rpc(endpoint, "getMetric", [summary.id, startNs, endNs]);
    const pointCount = metric.timeseries.reduce(
      (count, series) => count + series.datapoints.length,
      0,
    );
    if (pointCount === 0) throw new Error(`viewer metric ${name} has no datapoints`);
  }

  return {
    metricNames: options.requiredMetricNames,
    spanCount: traces.length,
    traceIds: [...new Set(traces.map((span) => span.traceID))],
  };
}

async function spansForInstance(endpoint, startNs, endNs, instanceId) {
  const summaries = await rpc(endpoint, "searchTraces", [startNs, endNs]);
  const spans = [];
  for (const summary of summaries) {
    if (summary.rootSpan?.serviceName !== "sandboxd") continue;
    const trace = await rpc(endpoint, "searchSpans", [summary.traceID]);
    for (const entry of trace.spans) {
      const span = entry.spanData;
      const resource = attributeMap(span.resource?.attributes ?? []);
      if (resource.get("service.instance.id") === instanceId) spans.push(span);
    }
  }
  return spans;
}

function hasEverySpan(spans, requiredNames) {
  const names = new Set(spans.map((span) => span.name));
  return requiredNames.every((name) => names.has(name));
}

function isWideSpan(name) {
  return name === "sandboxd.start" ||
    name === "sandboxd.stop" ||
    name === "sandboxd.recovery" ||
    name === "sandboxd.maintenance" ||
    name === "sandboxd.command" ||
    name === "sandboxd.rpc.session" ||
    name.startsWith("sandboxd.rpc ");
}

function attributeMap(attributes) {
  return new Map(attributes.map((attribute) => [attribute.key, attribute.value]));
}

async function waitFor(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    try {
      const result = await probe();
      if (result !== undefined) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  if (lastError !== undefined) throw lastError;
  throw new Error(`viewer telemetry did not arrive within ${timeoutMs}ms`);
}

async function rpc(endpoint, method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`viewer JSON-RPC returned HTTP ${response.status}`);
  const body = await response.json();
  if (body.error !== undefined) {
    throw new Error(`viewer JSON-RPC ${method} failed with ${body.error.code}`);
  }
  return body.result;
}

function millisecondsToNanoseconds(milliseconds) {
  return (BigInt(milliseconds) * 1_000_000n).toString();
}

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LifecycleHarness } from "./lifecycle-harness.js";
import { OWNER, createLifecycleHarness, createRequest } from "./lifecycle-harness.js";

let harness: LifecycleHarness;

beforeEach(() => {
  harness = createLifecycleHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("sandbox discovery metadata", () => {
  it("persists initial metadata and filters tags with exact AND semantics", async () => {
    const matching = await harness.service.create(OWNER, createRequest("create-a", {
      description: "Wrangler app with dependencies installed",
      repository: "https://github.com/example/app",
      tags: { runtime: "node", framework: "wrangler" },
    }));
    await harness.service.create(OWNER, createRequest("create-b", {
      description: "Different app",
      repository: "https://github.com/example/app",
      tags: { runtime: "node", framework: "next" },
    }));

    const listed = harness.service.listSandboxes(OWNER, {
      repository: "https://github.com/example/app",
      tags: { runtime: "node", framework: "wrangler" },
    });

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: matching.sessionId,
      description: "Wrangler app with dependencies installed",
      tags: { runtime: "node", framework: "wrangler" },
    });
  });

  it("updates metadata idempotently and records activity", async () => {
    const created = await harness.service.create(OWNER, createRequest("create"));
    harness.clock.advance(1_000);
    const request = {
      ownerId: OWNER,
      sessionId: created.sessionId,
      fencingGeneration: 1,
      operationId: "metadata",
      description: "Ready for browser tests",
      tags: { browser: "playwright" },
    } as const;

    await harness.service.updateMetadata(request);
    await harness.service.updateMetadata(request);

    expect(harness.service.listSandboxes(OWNER)[0]).toMatchObject({
      description: "Ready for browser tests",
      tags: { browser: "playwright" },
      updatedAt: harness.clock.now(),
      lastActivityAt: harness.clock.now(),
    });
  });

  it("opens only owner-scoped, non-destroyed sandboxes", async () => {
    const created = await harness.service.create(OWNER, createRequest("create"));
    expect(harness.service.open(OWNER, created.sessionId).sessionId).toBe(created.sessionId);
    expect(() => harness.service.open("another-owner", created.sessionId)).toThrow();
  });
});

import { describe, expect, it } from "vitest";

import {
  CreateSandboxRequestSchema,
  ListSandboxesRequestSchema,
  SANDBOX_DESCRIPTION_MAX_BYTES,
  SandboxSummarySchema,
  UpdateSandboxMetadataRequestSchema,
} from "../src/index.js";
import { VALID_OPERATION_ID, VALID_SANDBOX_ID, VALID_DISPLAY_NAME } from "./helpers.js";

describe("sandbox discovery metadata", () => {
  it("accepts metadata during create and update", () => {
    const metadata = {
      description: "Wrangler app with dependencies installed",
      repository: "https://github.com/example/app",
      tags: { runtime: "node", framework: "wrangler" },
    };
    expect(CreateSandboxRequestSchema.safeParse({ operationId: VALID_OPERATION_ID, ...metadata }).success).toBe(true);
    expect(UpdateSandboxMetadataRequestSchema.safeParse({ operationId: VALID_OPERATION_ID, ...metadata }).success).toBe(true);
  });

  it("rejects credentials, oversized descriptions, and unbounded tags", () => {
    expect(CreateSandboxRequestSchema.safeParse({
      operationId: VALID_OPERATION_ID,
      repository: "https://token@example.com/app",
    }).success).toBe(false);
    expect(UpdateSandboxMetadataRequestSchema.safeParse({
      operationId: VALID_OPERATION_ID,
      description: "x".repeat(SANDBOX_DESCRIPTION_MAX_BYTES + 1),
    }).success).toBe(false);
    expect(ListSandboxesRequestSchema.safeParse({
      tags: Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`tag${index}`, "x"])),
    }).success).toBe(false);
  });

  it("validates summaries and exact-match list filters", () => {
    expect(ListSandboxesRequestSchema.safeParse({
      repository: "github.com/example/app",
      tags: { runtime: "node" },
      states: ["ready", "stopped"],
    }).success).toBe(true);
    expect(SandboxSummarySchema.safeParse({
      sessionId: VALID_SANDBOX_ID,
      displayName: VALID_DISPLAY_NAME,
      description: "ready",
      tags: {},
      state: "ready",
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 3,
    }).success).toBe(true);
  });
});

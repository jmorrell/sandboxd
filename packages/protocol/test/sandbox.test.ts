import { describe, expect, it } from "vitest";

import {
  CHECKPOINT_SKIPPED_REASONS,
  CreateSandboxRequestSchema,
  DestroyResultSchema,
  DestroySandboxRequestSchema,
  PREVIEW_GUEST_PORT,
  SANDBOX_RESOURCE_BOUNDS,
  SandboxInfoSchema,
  SandboxResourceInfoSchema,
  TTL_SECONDS_MAX,
} from "../src/index.js";
import {
  expectAccepts,
  expectRejects,
  VALID_CHECKPOINT_ID,
  VALID_COMMAND_ID,
  VALID_DISPLAY_NAME,
  VALID_OPERATION_ID,
  VALID_SANDBOX_ID,
  withField,
  without,
} from "./helpers.js";

const BASE_CREATE = {
  operationId: VALID_OPERATION_ID,
  resources: { cpus: 1, memoryMb: 1024, storageGb: 4 },
} as const;

describe("CreateSandboxRequest (§6.3, §11, §12)", () => {
  it.each([
    ["the minimal form", BASE_CREATE],
    ["the maximum resources (§12)", withField(BASE_CREATE, { resources: { cpus: 2, memoryMb: 3072, storageGb: 10 } })],
    ["the minimum resources", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 256, storageGb: 1 } })],
    ["a 24 h ttl (§8.5 max)", withField(BASE_CREATE, { ttlSeconds: TTL_SECONDS_MAX })],
    ["a 1 s ttl", withField(BASE_CREATE, { ttlSeconds: 1 })],
    ["no ports", withField(BASE_CREATE, { ports: [] })],
    ["the single predeclared preview port", withField(BASE_CREATE, { ports: [{ guest: PREVIEW_GUEST_PORT }] })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(CreateSandboxRequestSchema, value);
  });

  it.each([
    ["missing operationId", without(BASE_CREATE, "operationId")],
    ["missing resources", without(BASE_CREATE, "resources")],
    ["cpus of 0", withField(BASE_CREATE, { resources: { cpus: 0, memoryMb: 1024, storageGb: 4 } })],
    ["cpus of 3 (§12 max is 2)", withField(BASE_CREATE, { resources: { cpus: 3, memoryMb: 1024, storageGb: 4 } })],
    ["fractional cpus", withField(BASE_CREATE, { resources: { cpus: 1.5, memoryMb: 1024, storageGb: 4 } })],
    ["memoryMb over 3072", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 3073, storageGb: 4 } })],
    ["memoryMb of 0", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 0, storageGb: 4 } })],
    ["storageGb over 10", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 1024, storageGb: 11 } })],
    ["storageGb of 0", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 1024, storageGb: 0 } })],
    ["an unknown resource key", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 1024, storageGb: 4, gpus: 1 } })],
    ["a missing resource key", withField(BASE_CREATE, { resources: { cpus: 1, memoryMb: 1024 } })],
    ["ttlSeconds over 24 h", withField(BASE_CREATE, { ttlSeconds: TTL_SECONDS_MAX + 1 })],
    ["ttlSeconds of 0", withField(BASE_CREATE, { ttlSeconds: 0 })],
    ["fractional ttlSeconds", withField(BASE_CREATE, { ttlSeconds: 1.5 })],
    ["two port declarations (§11: only one)", withField(BASE_CREATE, { ports: [{ guest: 8787 }, { guest: 8787 }] })],
    ["a caller-chosen guest port", withField(BASE_CREATE, { ports: [{ guest: 3000 }] })],
    ["a caller-chosen host port", withField(BASE_CREATE, { ports: [{ guest: 8787, host: 42000 }] })],
    ["a caller-chosen address", withField(BASE_CREATE, { ports: [{ guest: 8787, address: "0.0.0.0" }] })],
    ["an unknown top-level key", withField(BASE_CREATE, { image: "alpine:3" })],
    ["a network request (§12 default-deny)", withField(BASE_CREATE, { network: true })],
    ["a caller-supplied displayName", withField(BASE_CREATE, { displayName: VALID_DISPLAY_NAME })],
  ])("rejects %s", (_label, value) => {
    expectRejects(CreateSandboxRequestSchema, value);
  });

  it("mirrors the §12 resource maxima", () => {
    expect(SANDBOX_RESOURCE_BOUNDS.cpus.max).toBe(2);
    expect(SANDBOX_RESOURCE_BOUNDS.memoryMb.max).toBe(3072);
    expect(SANDBOX_RESOURCE_BOUNDS.storageGb.max).toBe(10);
  });
});

describe("SandboxResourceInfo (§6.3 [TL-11])", () => {
  it.each([
    ["configured only", { configured: { cpus: 2, memoryMb: 3072, storageGb: 10 } }],
    [
      "an empty observed object",
      { configured: { cpus: 1, memoryMb: 512, storageGb: 1 }, observed: {} },
    ],
    [
      "a fully observed object",
      {
        configured: { cpus: 1, memoryMb: 512, storageGb: 1 },
        observed: {
          hostMemAvailableMb: 8192,
          workspaceBytes: 0,
          retainedOutputBytes: 1024,
          checkpointBytes: 4096,
        },
      },
    ],
  ])("accepts %s", (_label, value) => {
    expectAccepts(SandboxResourceInfoSchema, value);
  });

  it.each([
    ["missing configured", { observed: {} }],
    ["a partial configured block", { configured: { cpus: 1, memoryMb: 512 } }],
    ["an unknown observed key", { configured: { cpus: 1, memoryMb: 512, storageGb: 1 }, observed: { gpuBytes: 1 } }],
    ["negative observed bytes", { configured: { cpus: 1, memoryMb: 512, storageGb: 1 }, observed: { workspaceBytes: -1 } }],
    ["fractional observed bytes", { configured: { cpus: 1, memoryMb: 512, storageGb: 1 }, observed: { workspaceBytes: 1.5 } }],
    ["an unknown top-level key", { configured: { cpus: 1, memoryMb: 512, storageGb: 1 }, hostPath: "/home" }],
  ])("rejects %s", (_label, value) => {
    expectRejects(SandboxResourceInfoSchema, value);
  });
});

const BASE_INFO = {
  sessionId: VALID_SANDBOX_ID,
  displayName: VALID_DISPLAY_NAME,
  state: "ready",
  resources: { configured: { cpus: 1, memoryMb: 1024, storageGb: 4 } },
  hasPreview: true,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_014_400_000,
  workspaceGeneration: 0,
} as const;

describe("SandboxInfo (§6.3: explicit client-visible fields)", () => {
  it.each([
    ["the minimal ready form", BASE_INFO],
    ["a failed sandbox with both reason and error codes", withField(BASE_INFO, {
      state: "failed",
      stateReasonCode: "guest-boot-failed",
      lastErrorCode: "backend-failure",
    })],
    ["an expired sandbox", withField(BASE_INFO, { state: "expired" })],
    ["a destroyed sandbox", withField(BASE_INFO, { state: "destroyed" })],
    ["no preview", withField(BASE_INFO, { hasPreview: false })],
    ["a later workspace generation", withField(BASE_INFO, { workspaceGeneration: 7 })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(SandboxInfoSchema, value);
  });

  it.each([
    ["a command id as sessionId", withField(BASE_INFO, { sessionId: VALID_COMMAND_ID })],
    ["a malformed displayName", withField(BASE_INFO, { displayName: "brave_otter_a2b3" })],
    ["an unknown state", withField(BASE_INFO, { state: "suspended" })],
    ["an unknown stateReasonCode", withField(BASE_INFO, { stateReasonCode: "who-knows" })],
    ["a command reason code in stateReasonCode", withField(BASE_INFO, { stateReasonCode: "daemon-restart" })],
    ["an unknown lastErrorCode", withField(BASE_INFO, { lastErrorCode: "kaboom" })],
    ["a negative workspaceGeneration", withField(BASE_INFO, { workspaceGeneration: -1 })],
    ["a negative createdAt", withField(BASE_INFO, { createdAt: -1 })],
    ["missing expiresAt (§8.5: expiry always applies)", without(BASE_INFO, "expiresAt")],
    ["missing hasPreview", without(BASE_INFO, "hasPreview")],
    ["missing resources", without(BASE_INFO, "resources")],
    ["the owner id (authorization state, §8.6)", withField(BASE_INFO, { ownerId: "jmorrell" })],
    ["the fencing generation (§8.7)", withField(BASE_INFO, { fencingGeneration: 3 })],
    ["the host machine name (§6.1: host detail stays internal)", withField(BASE_INFO, { machineName: "sbx-brave-otter-a2b3" })],
    ["the allocated host port", withField(BASE_INFO, { previewHostPort: 42000 })],
    ["a free-text last error", withField(BASE_INFO, { lastError: "ENOSPC: /home/jmorrell" })],
  ])("rejects %s", (_label, value) => {
    expectRejects(SandboxInfoSchema, value);
  });
});

describe("destroy (§6, §8.5)", () => {
  it.each([
    ["the minimal request", { operationId: VALID_OPERATION_ID }],
    ["an explicit discard", { operationId: VALID_OPERATION_ID, discardWorkspace: true }],
    ["an explicit keep", { operationId: VALID_OPERATION_ID, discardWorkspace: false }],
  ])("accepts %s", (_label, value) => {
    expectAccepts(DestroySandboxRequestSchema, value);
  });

  it.each([
    ["a missing operationId", { discardWorkspace: true }],
    ["a non-boolean discardWorkspace", { operationId: VALID_OPERATION_ID, discardWorkspace: "yes" }],
    ["an unknown key", { operationId: VALID_OPERATION_ID, force: true }],
  ])("rejects %s", (_label, value) => {
    expectRejects(DestroySandboxRequestSchema, value);
  });
});

describe("DestroyResult (§8.5: checkpointId | { skipped: reasonCode })", () => {
  it("accepts a committed final checkpoint", () => {
    expectAccepts(DestroyResultSchema, { finalCheckpoint: VALID_CHECKPOINT_ID });
  });

  it.each(CHECKPOINT_SKIPPED_REASONS)("accepts skipped: %s", (reason) => {
    expectAccepts(DestroyResultSchema, { finalCheckpoint: { skipped: reason } });
  });

  it.each([
    ["a malformed checkpoint id", { finalCheckpoint: "chk_short" }],
    ["a sandbox id", { finalCheckpoint: VALID_SANDBOX_ID }],
    ["an unknown skipped reason", { finalCheckpoint: { skipped: "because" } }],
    ["a free-text skip explanation", { finalCheckpoint: { skipped: "no space left on /home/jmorrell" } }],
    ["an extra key alongside skipped", { finalCheckpoint: { skipped: "no-space", detail: "x" } }],
    ["an empty object", { finalCheckpoint: {} }],
    ["null", { finalCheckpoint: null }],
    ["a missing finalCheckpoint", {}],
    ["an unknown top-level key", { finalCheckpoint: VALID_CHECKPOINT_ID, deleted: true }],
  ])("rejects %s", (_label, value) => {
    expectRejects(DestroyResultSchema, value);
  });
});

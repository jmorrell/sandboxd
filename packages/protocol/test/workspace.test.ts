import { describe, expect, it } from "vitest";

import {
  MAX_COMPRESSED_TRANSFER_BYTES,
  MAX_EXPANDED_TRANSFER_BYTES,
  PutWorkspaceRequestSchema,
  WorkspaceCheckpointSchema,
  WorkspaceRevisionSchema,
} from "../src/index.js";
import {
  expectAccepts,
  expectRejects,
  VALID_CHECKPOINT_ID,
  VALID_OPERATION_ID,
  VALID_SANDBOX_ID,
  VALID_SHA256,
  withField,
  without,
} from "./helpers.js";

const BASE_PUT = {
  operationId: VALID_OPERATION_ID,
  archiveSha256: VALID_SHA256,
  compressedSizeBytes: 1024,
  expandedSizeBytes: 8192,
  gzip: true,
} as const;

describe("PutWorkspaceRequest (§10.2)", () => {
  it("bounds match the spec", () => {
    expect(MAX_COMPRESSED_TRANSFER_BYTES).toBe(512 * 1024 * 1024);
    expect(MAX_EXPANDED_TRANSFER_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });

  it.each([
    ["the minimal form", BASE_PUT],
    ["gzip: false", withField(BASE_PUT, { gzip: false })],
    ["one byte each", withField(BASE_PUT, { compressedSizeBytes: 1, expandedSizeBytes: 1 })],
    [
      "exactly the declared maxima",
      withField(BASE_PUT, {
        compressedSizeBytes: MAX_COMPRESSED_TRANSFER_BYTES,
        expandedSizeBytes: MAX_EXPANDED_TRANSFER_BYTES,
      }),
    ],
    ["a digest of all f", withField(BASE_PUT, { archiveSha256: "f".repeat(64) })],
    ["a digest of all 0", withField(BASE_PUT, { archiveSha256: "0".repeat(64) })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(PutWorkspaceRequestSchema, value);
  });

  it.each([
    ["missing operationId (§8.2)", without(BASE_PUT, "operationId")],
    ["missing archiveSha256", without(BASE_PUT, "archiveSha256")],
    ["missing gzip", without(BASE_PUT, "gzip")],
    ["missing compressedSizeBytes", without(BASE_PUT, "compressedSizeBytes")],
    ["missing expandedSizeBytes", without(BASE_PUT, "expandedSizeBytes")],
    ["an uppercase hex digest", withField(BASE_PUT, { archiveSha256: "A".repeat(64) })],
    ["a 63-character digest", withField(BASE_PUT, { archiveSha256: "a".repeat(63) })],
    ["a 65-character digest", withField(BASE_PUT, { archiveSha256: "a".repeat(65) })],
    ["a non-hex digest", withField(BASE_PUT, { archiveSha256: "g".repeat(64) })],
    ["a prefixed digest", withField(BASE_PUT, { archiveSha256: `sha256:${"a".repeat(64)}` })],
    ["zero compressed bytes", withField(BASE_PUT, { compressedSizeBytes: 0 })],
    ["zero expanded bytes", withField(BASE_PUT, { expandedSizeBytes: 0 })],
    ["negative compressed bytes", withField(BASE_PUT, { compressedSizeBytes: -1 })],
    ["fractional compressed bytes", withField(BASE_PUT, { compressedSizeBytes: 1.5 })],
    ["compressed bytes over 512 MiB", withField(BASE_PUT, { compressedSizeBytes: MAX_COMPRESSED_TRANSFER_BYTES + 1 })],
    ["expanded bytes over 2 GiB", withField(BASE_PUT, { expandedSizeBytes: MAX_EXPANDED_TRANSFER_BYTES + 1 })],
    ["a non-boolean gzip", withField(BASE_PUT, { gzip: "yes" })],
    ["an unknown key", withField(BASE_PUT, { path: "/workspace" })],
    ["a caller-supplied extraction root", withField(BASE_PUT, { destination: "/etc" })],
  ])("rejects %s", (_label, value) => {
    expectRejects(PutWorkspaceRequestSchema, value);
  });
});

describe("WorkspaceRevision (§10.1)", () => {
  it.each([
    ["the first activated generation", { generation: 1, activatedAt: 1_700_000_000_000 }],
    ["a later generation with a size", { generation: 9, sizeBytes: 4096, activatedAt: 0 }],
    ["a zero-byte workspace", { generation: 1, sizeBytes: 0, activatedAt: 0 }],
  ])("accepts %s", (_label, value) => {
    expectAccepts(WorkspaceRevisionSchema, value);
  });

  it.each([
    ["generation 0 (never returned as a revision)", { generation: 0, activatedAt: 0 }],
    ["a negative generation", { generation: -1, activatedAt: 0 }],
    ["a fractional generation", { generation: 1.5, activatedAt: 0 }],
    ["a missing activatedAt", { generation: 1 }],
    ["a negative activatedAt", { generation: 1, activatedAt: -1 }],
    ["negative sizeBytes", { generation: 1, sizeBytes: -1, activatedAt: 0 }],
    ["an unknown key", { generation: 1, activatedAt: 0, path: "/ws/gen-1" }],
  ])("rejects %s", (_label, value) => {
    expectRejects(WorkspaceRevisionSchema, value);
  });
});

const BASE_CHECKPOINT = {
  checkpointId: VALID_CHECKPOINT_ID,
  sessionId: VALID_SANDBOX_ID,
  contentDigest: VALID_SHA256,
  sizeBytes: 4096,
  state: "committed",
  createdAt: 1_700_000_000_000,
  retainedUntil: 1_700_604_800_000,
} as const;

describe("WorkspaceCheckpoint (§10.3, §8.1)", () => {
  it.each([
    ["a committed checkpoint", BASE_CHECKPOINT],
    ["a staging checkpoint", withField(BASE_CHECKPOINT, { state: "staging" })],
    ["a failed checkpoint", withField(BASE_CHECKPOINT, { state: "failed" })],
    ["a deleted checkpoint", withField(BASE_CHECKPOINT, { state: "deleted" })],
    ["a zero-byte checkpoint", withField(BASE_CHECKPOINT, { sizeBytes: 0 })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(WorkspaceCheckpointSchema, value);
  });

  it.each([
    ["a sandbox id as checkpointId", withField(BASE_CHECKPOINT, { checkpointId: VALID_SANDBOX_ID })],
    ["a checkpoint id as sessionId", withField(BASE_CHECKPOINT, { sessionId: VALID_CHECKPOINT_ID })],
    ["an uppercase digest", withField(BASE_CHECKPOINT, { contentDigest: "A".repeat(64) })],
    ["an unknown state", withField(BASE_CHECKPOINT, { state: "pending" })],
    ["negative sizeBytes", withField(BASE_CHECKPOINT, { sizeBytes: -1 })],
    ["fractional sizeBytes", withField(BASE_CHECKPOINT, { sizeBytes: 1.5 })],
    ["a missing retainedUntil (§13)", without(BASE_CHECKPOINT, "retainedUntil")],
    ["a missing contentDigest", without(BASE_CHECKPOINT, "contentDigest")],
    ["a host path (§6.1)", withField(BASE_CHECKPOINT, { path: "/home/jmorrell/state/checkpoints" })],
    ["an internal operationId", withField(BASE_CHECKPOINT, { operationId: VALID_OPERATION_ID })],
    [
      "a claim of process preservation (§10.3)",
      withField(BASE_CHECKPOINT, { includesProcesses: true }),
    ],
  ])("rejects %s", (_label, value) => {
    expectRejects(WorkspaceCheckpointSchema, value);
  });
});

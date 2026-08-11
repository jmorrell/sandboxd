import { describe, it } from "vitest";

import { RestoredTargetInfoSchema } from "../src/index.js";
import {
  expectAccepts,
  expectRejects,
  VALID_COMMAND_ID,
  VALID_DISPLAY_NAME,
  VALID_SANDBOX_ID,
} from "./helpers.js";

const SANDBOX_INFO = {
  sessionId: VALID_SANDBOX_ID,
  displayName: VALID_DISPLAY_NAME,
  state: "ready",
  resources: { configured: { cpus: 1, memoryMb: 1024, storageGb: 4 } },
  hasPreview: false,
  createdAt: 0,
  expiresAt: 14_400_000,
  workspaceGeneration: 0,
};

const COMMAND_INFO = {
  commandId: VALID_COMMAND_ID,
  sessionId: VALID_SANDBOX_ID,
  state: "running",
  createdAt: 0,
  nextSequence: 1,
  earliestRetainedSequence: 1,
  spoolBytes: 0,
};

describe("RestoredTarget info (§6, §6.3)", () => {
  it.each([
    ["a session target", { kind: "session", info: SANDBOX_INFO }],
    ["a command target", { kind: "command", info: COMMAND_INFO }],
  ])("accepts %s", (_label, value) => {
    expectAccepts(RestoredTargetInfoSchema, value);
  });

  it.each([
    ["an unknown kind", { kind: "checkpoint", info: SANDBOX_INFO }],
    ["a missing kind", { info: SANDBOX_INFO }],
    ["command info under the session kind", { kind: "session", info: COMMAND_INFO }],
    ["session info under the command kind", { kind: "command", info: SANDBOX_INFO }],
    ["a missing info", { kind: "session" }],
    ["an unknown extra key", { kind: "session", info: SANDBOX_INFO, ref: "sr_x" }],
    ["a leaked owner id", { kind: "session", info: SANDBOX_INFO, ownerId: "jmorrell" }],
  ])("rejects %s", (_label, value) => {
    expectRejects(RestoredTargetInfoSchema, value);
  });
});

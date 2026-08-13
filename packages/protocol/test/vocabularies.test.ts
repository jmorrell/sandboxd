import { describe, expect, it } from "vitest";

import {
  CANCEL_CAUSES,
  CancelCauseSchema,
  CHECKPOINT_STATES,
  CheckpointStateSchema,
  COMMAND_REASON_CODES,
  COMMAND_STATES,
  CommandReasonCodeSchema,
  CommandStateSchema,
  ERROR_CODES,
  ErrorCodeSchema,
  OPERATION_STATES,
  OperationStateSchema,
  PERMISSIONS,
  PermissionSchema,
  PROTOCOL_VERSION,
  SANDBOX_REASON_CODES,
  SANDBOX_STATES,
  SandboxReasonCodeSchema,
  SandboxStateSchema,
  TERMINAL_COMMAND_STATES,
  TERMINAL_OPERATION_STATES,
} from "../src/index.js";
import { expectAccepts, expectRejects } from "./helpers.js";

/**
 * Enumerate every protocol vocabulary so additions and removals require an
 * explicit test update.
 */
const VOCABULARIES = [
  {
    name: "ERROR_CODES",
    values: ERROR_CODES,
    schema: ErrorCodeSchema,
    expected: [
      "invalid-argument",
      "invalid-reference",
      "operation-conflict",
      "fenced",
      "not-found",
      "host-capacity",
      "limit-exceeded",
      "cursor-pruned",
      "subscriber-lagged",
      "backend-failure",
      "outcome-unknown",
      "invalid-state",
    ],
  },
  {
    name: "COMMAND_REASON_CODES",
    values: COMMAND_REASON_CODES,
    schema: CommandReasonCodeSchema,
    expected: [
      "launch-failed",
      "timeout",
      "canceled",
      "daemon-restart",
      "guest-stop",
      "stream-lost",
    ],
  },
  {
    name: "SANDBOX_REASON_CODES",
    values: SANDBOX_REASON_CODES,
    schema: SandboxReasonCodeSchema,
    expected: [
      "backend-starting",
      "image-unavailable",
      "image-pull-failed",
      "host-capacity",
      "guest-boot-failed",
      "guest-agent-unavailable",
      "process-launch-failed",
      "process-interrupted",
      "preview-not-ready",
      "preview-unreachable",
      "workspace-corrupt",
      "backend-unavailable",
    ],
  },
  {
    name: "SANDBOX_STATES including transitional states",
    values: SANDBOX_STATES,
    schema: SandboxStateSchema,
    expected: [
      "creating",
      "ready",
      "stopping",
      "stopped",
      "starting",
      "importing",
      "checkpointing",
      "destroying",
      "destroyed",
      "failed",
      "expired",
    ],
  },
  {
    name: "COMMAND_STATES",
    values: COMMAND_STATES,
    schema: CommandStateSchema,
    expected: [
      "accepted",
      "running",
      "cancel_requested",
      "succeeded",
      "failed",
      "canceled",
      "interrupted",
      "timeout",
    ],
  },
  {
    name: "CANCEL_CAUSES",
    values: CANCEL_CAUSES,
    schema: CancelCauseSchema,
    expected: ["user", "timeout", "stop", "destroy"],
  },
  {
    name: "OPERATION_STATES",
    values: OPERATION_STATES,
    schema: OperationStateSchema,
    expected: ["accepted", "running", "succeeded", "failed", "outcome-unknown"],
  },
  {
    name: "CHECKPOINT_STATES",
    values: CHECKPOINT_STATES,
    schema: CheckpointStateSchema,
    expected: ["staging", "committed", "failed", "deleted"],
  },
  {
    name: "PERMISSIONS",
    values: PERMISSIONS,
    schema: PermissionSchema,
    expected: [
      "inspect",
      "exec",
      "command.read",
      "command.cancel",
      "workspace.read",
      "workspace.write",
      "lifecycle",
    ],
  },
] as const;

describe.each(VOCABULARIES)("$name", ({ values, schema, expected }) => {
  it("has exactly the declared members in declaration order", () => {
    expect([...values]).toEqual(expected);
  });

  it("has no duplicates", () => {
    expect(new Set(values).size).toBe(values.length);
  });

  it("accepts every member", () => {
    for (const value of values) expectAccepts(schema, value);
  });

  it.each([
    ["unknown value", "definitely-not-a-member"],
    ["empty string", ""],
    ["uppercase variant", String(values[0]).toUpperCase()],
    ["non-string", 1],
    ["null", null],
  ])("rejects %s", (_label, value) => {
    expectRejects(schema, value);
  });
});

describe("derived subsets", () => {
  it("defines five terminal command states", () => {
    expect([...TERMINAL_COMMAND_STATES]).toEqual([
      "succeeded",
      "failed",
      "canceled",
      "interrupted",
      "timeout",
    ]);
  });

  it("defines three terminal operation states", () => {
    expect([...TERMINAL_OPERATION_STATES]).toEqual([
      "succeeded",
      "failed",
      "outcome-unknown",
    ]);
  });
});

describe("PROTOCOL_VERSION", () => {
  it("is 1", () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

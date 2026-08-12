import { describe, it } from "vitest";

import {
  CommandEventSchema,
  CommandInfoSchema,
  EVENT_DATA_MAX_BYTES,
} from "../src/index.js";
import {
  expectAccepts,
  expectRejects,
  VALID_COMMAND_ID,
  VALID_SANDBOX_ID,
  withField,
  without,
} from "./helpers.js";

const BASE_INFO = {
  commandId: VALID_COMMAND_ID,
  sessionId: VALID_SANDBOX_ID,
  state: "running",
  createdAt: 1_700_000_000_000,
} as const;

describe("CommandInfo (§6.3, §9.3, §9.5)", () => {
  it.each([
    ["the minimal running form", BASE_INFO],
    [
      "a settled success",
      withField(BASE_INFO, {
        state: "succeeded",
        exitCode: 0,
        startedAt: 1_700_000_000_100,
        endedAt: 1_700_000_001_000,
      }),
    ],
    [
      "a cancellation in flight",
      withField(BASE_INFO, { state: "cancel_requested", cancelCause: "user" }),
    ],
    [
      "a daemon-restart interruption (§8.4 pass 2)",
      withField(BASE_INFO, { state: "interrupted", reasonCode: "daemon-restart" }),
    ],
    [
      "a timeout with cause",
      withField(BASE_INFO, {
        state: "timeout",
        reasonCode: "timeout",
        cancelCause: "timeout",
      }),
    ],
    ["exit code 255", withField(BASE_INFO, { state: "failed", exitCode: 255 })],
    ["createdAt at the epoch", withField(BASE_INFO, { createdAt: 0 })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(CommandInfoSchema, value);
  });

  it.each([
    ["a sandbox id in commandId", withField(BASE_INFO, { commandId: VALID_SANDBOX_ID })],
    ["a command id in sessionId", withField(BASE_INFO, { sessionId: VALID_COMMAND_ID })],
    ["an unknown state", withField(BASE_INFO, { state: "cancelled" })],
    ["camelCase cancel_requested", withField(BASE_INFO, { state: "cancelRequested" })],
    ["an unknown reason code", withField(BASE_INFO, { reasonCode: "oom" })],
    ["an unknown cancel cause", withField(BASE_INFO, { cancelCause: "expiry" })],
    ["a negative exit code", withField(BASE_INFO, { exitCode: -1 })],
    ["an exit code over 255", withField(BASE_INFO, { exitCode: 256 })],
    ["a fractional exit code", withField(BASE_INFO, { exitCode: 1.5 })],
    ["a negative createdAt", withField(BASE_INFO, { createdAt: -1 })],
    ["missing commandId", without(BASE_INFO, "commandId")],
    ["missing state", without(BASE_INFO, "state")],
    ["the argv the caller supplied (not client-visible)", withField(BASE_INFO, { argv: ["ls"] })],
    ["env values (never leave the daemon, §6.1)", withField(BASE_INFO, { env: { A: "1" } })],
    ["an internal operationId", withField(BASE_INFO, { operationId: "op-1" })],
  ])("rejects %s", (_label, value) => {
    expectRejects(CommandInfoSchema, value);
  });
});

describe("CommandEvent (§6 key rules: strict discriminated union)", () => {
  it.each([
    ["stdout", { sequence: 1, kind: "stdout", data: new Uint8Array([1, 2, 3]) }],
    ["stderr", { sequence: 2, kind: "stderr", data: new Uint8Array() }],
    ["exit", { sequence: 3, kind: "exit", exitCode: 0 }],
    ["exit with 255", { sequence: 3, kind: "exit", exitCode: 255 }],
    ["error", { sequence: 4, kind: "error", reasonCode: "timeout" }],
    ["a large but in-bound payload", { sequence: 1, kind: "stdout", data: new Uint8Array(64 * 1024) }],
  ])("accepts %s", (_label, value) => {
    expectAccepts(CommandEventSchema, value);
  });

  it.each([
    ["sequence 0 (§6: sequence starts at 1)", { sequence: 0, kind: "exit", exitCode: 0 }],
    ["a negative sequence", { sequence: -1, kind: "exit", exitCode: 0 }],
    ["a fractional sequence", { sequence: 1.5, kind: "exit", exitCode: 0 }],
    ["a missing sequence", { kind: "exit", exitCode: 0 }],
    ["an unknown kind", { sequence: 1, kind: "stdin", data: new Uint8Array() }],
    ["a missing kind", { sequence: 1, data: new Uint8Array() }],
  ])("rejects %s", (_label, value) => {
    expectRejects(CommandEventSchema, value);
  });

  it.each([
    ["exit carrying data", { sequence: 1, kind: "exit", exitCode: 0, data: new Uint8Array() }],
    ["exit carrying reasonCode", { sequence: 1, kind: "exit", exitCode: 0, reasonCode: "timeout" }],
    ["stdout carrying exitCode", { sequence: 1, kind: "stdout", data: new Uint8Array(), exitCode: 0 }],
    [
      "stdout carrying reasonCode",
      { sequence: 1, kind: "stdout", data: new Uint8Array(), reasonCode: "timeout" },
    ],
    ["stderr carrying exitCode", { sequence: 1, kind: "stderr", data: new Uint8Array(), exitCode: 0 }],
    ["error carrying data", { sequence: 1, kind: "error", reasonCode: "timeout", data: new Uint8Array() }],
    ["error carrying exitCode", { sequence: 1, kind: "error", reasonCode: "timeout", exitCode: 1 }],
  ])("rejects cross-variant field: %s", (_label, value) => {
    expectRejects(CommandEventSchema, value);
  });

  it.each([
    ["stdout without data", { sequence: 1, kind: "stdout" }],
    ["exit without exitCode", { sequence: 1, kind: "exit" }],
    ["error without reasonCode", { sequence: 1, kind: "error" }],
  ])("rejects missing variant payload: %s", (_label, value) => {
    expectRejects(CommandEventSchema, value);
  });

  it.each([
    ["a string payload", { sequence: 1, kind: "stdout", data: "hello" }],
    ["a plain array payload", { sequence: 1, kind: "stdout", data: [1, 2, 3] }],
    ["an ArrayBuffer payload", { sequence: 1, kind: "stdout", data: new ArrayBuffer(4) }],
    ["a base64 string payload", { sequence: 1, kind: "stdout", data: "aGVsbG8=" }],
  ])("rejects non-Uint8Array payload: %s", (_label, value) => {
    expectRejects(CommandEventSchema, value);
  });

  it("rejects a payload over the 1 MiB message bound (§6.2)", () => {
    expectRejects(CommandEventSchema, {
      sequence: 1,
      kind: "stdout",
      data: new Uint8Array(EVENT_DATA_MAX_BYTES + 1),
    });
  });

  it("rejects an unknown reason code on an error event", () => {
    expectRejects(CommandEventSchema, { sequence: 1, kind: "error", reasonCode: "oom-killed" });
  });
});

import { describe, expect, it } from "vitest";

import {
  createSandboxdError,
  CursorPrunedDetailsSchema,
  ERROR_CODES,
  ERROR_MESSAGE_TEMPLATES,
  ERROR_RETRYABLE_DEFAULTS,
  LimitExceededDetailsSchema,
  OperationConflictDetailsSchema,
  SandboxdErrorSchema,
  decodeWireError,
  encodeWireError,
  type ErrorCode,
  type SandboxdError,
} from "../src/index.js";
import {
  ascii,
  expectAccepts,
  expectRejects,
  NUL,
  type TestRecord,
  type TestValue,
  VALID_OPERATION_ID,
} from "./helpers.js";

describe("message templates (§6.1: 'message templates are fixed')", () => {
  it.each(ERROR_CODES)("%s has a non-empty fixed template", (code) => {
    const template = ERROR_MESSAGE_TEMPLATES[code];
    expect(template).toEqual(expect.any(String));
    expect(template.length).toBeGreaterThan(0);
  });

  it("templates are parameter-free (no interpolation slots)", () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_MESSAGE_TEMPLATES[code]).not.toMatch(/[{}$%]/u);
    }
  });

  it("templates are distinct per code", () => {
    const messages = ERROR_CODES.map((code) => ERROR_MESSAGE_TEMPLATES[code]);
    expect(new Set(messages).size).toBe(messages.length);
  });

  it("rejects an error whose message is not its code's template", () => {
    expectRejects(SandboxdErrorSchema, {
      code: "fenced",
      message: "raw SDK error: /home/jmorrell/state exploded",
      retryable: false,
    });
  });

  it("rejects an error carrying another code's template", () => {
    expectRejects(SandboxdErrorSchema, {
      code: "fenced",
      message: ERROR_MESSAGE_TEMPLATES["not-found"],
      retryable: false,
    });
  });
});

describe("retryable defaults (§6.1, §8.2)", () => {
  const EXPECTED = {
    "invalid-argument": false,
    "invalid-reference": false,
    "operation-conflict": false,
    fenced: false,
    "not-found": false,
    "host-capacity": true,
    "limit-exceeded": false,
    "cursor-pruned": false,
    "subscriber-lagged": true,
    "backend-failure": true,
    "outcome-unknown": false,
    "invalid-state": false,
  };

  it.each(ERROR_CODES)("%s", (code) => {
    expect(ERROR_RETRYABLE_DEFAULTS[code]).toBe(EXPECTED[code]);
  });

  it("outcome-unknown is never auto-retryable (§8.2)", () => {
    expect(ERROR_RETRYABLE_DEFAULTS["outcome-unknown"]).toBe(false);
  });
});

describe("createSandboxdError", () => {
  it("fills message and retryable from the fixed tables", () => {
    const error = createSandboxdError("host-capacity");
    expect(error).toEqual({
      code: "host-capacity",
      message: ERROR_MESSAGE_TEMPLATES["host-capacity"],
      retryable: true,
    });
  });

  it("allows an explicit retryable override", () => {
    expect(createSandboxdError("backend-failure", { retryable: false }).retryable).toBe(
      false,
    );
  });

  it("carries cursor-pruned details (§9.5)", () => {
    expect(
      createSandboxdError("cursor-pruned", { details: { earliestRetainedSequence: 42 } }),
    ).toEqual({
      code: "cursor-pruned",
      message: ERROR_MESSAGE_TEMPLATES["cursor-pruned"],
      retryable: false,
      details: { earliestRetainedSequence: 42 },
    });
  });

  it.each([
    ["cursor-pruned", { earliestRetainedSequence: 0 }],
    ["limit-exceeded", { limit: -1 }],
    ["operation-conflict", { operationId: "" }],
  ] as const)("throws on invalid %s details", (code, details) => {
    expect(() =>
      // @ts-expect-error deliberately invalid details for a runtime check
      createSandboxdError(code, { details }),
    ).toThrow();
  });

  it("throws when a code requiring details is constructed without them", () => {
    // @ts-expect-error details are required for limit-exceeded
    expect(() => createSandboxdError("limit-exceeded")).toThrow();
  });

  it("supports the §8.2 artifactsExpired replay marker", () => {
    const error = createSandboxdError("outcome-unknown", {
      details: { artifactsExpired: true },
    });
    expect(error.details).toEqual({ artifactsExpired: true });
  });
});

describe("SandboxdErrorSchema wire shape", () => {
  const generic = (code: ErrorCode, extra: TestRecord = {}) => ({
    code,
    message: ERROR_MESSAGE_TEMPLATES[code],
    retryable: ERROR_RETRYABLE_DEFAULTS[code],
    ...extra,
  });

  it.each([
    ["invalid-argument", generic("invalid-argument")],
    ["invalid-state with artifactsExpired", generic("invalid-state", { details: { artifactsExpired: true } })],
    ["cursor-pruned", generic("cursor-pruned", { details: { earliestRetainedSequence: 1 } })],
    ["limit-exceeded", generic("limit-exceeded", { details: { limit: 0 } })],
    [
      "operation-conflict",
      generic("operation-conflict", { details: { operationId: VALID_OPERATION_ID } }),
    ],
    [
      "cursor-pruned + artifactsExpired",
      generic("cursor-pruned", {
        details: { earliestRetainedSequence: 9, artifactsExpired: true },
      }),
    ],
  ])("accepts %s", (_label, value) => {
    expectAccepts(SandboxdErrorSchema, value);
  });

  it.each([
    ["unknown code", { code: "kaboom", message: "x", retryable: false }],
    ["unknown top-level key", generic("fenced", { detail: "leak" })],
    ["missing retryable", { code: "fenced", message: ERROR_MESSAGE_TEMPLATES.fenced }],
    ["non-boolean retryable", generic("fenced", { retryable: "yes" })],
    ["cursor-pruned without details", { ...generic("cursor-pruned") }],
    ["limit-exceeded without details", { ...generic("limit-exceeded") }],
    ["operation-conflict without details", { ...generic("operation-conflict") }],
    [
      "cursor-pruned with wrong detail key",
      generic("cursor-pruned", { details: { limit: 1 } }),
    ],
    [
      "cursor-pruned with extra detail key",
      generic("cursor-pruned", { details: { earliestRetainedSequence: 1, limit: 2 } }),
    ],
    [
      "sequence below 1",
      generic("cursor-pruned", { details: { earliestRetainedSequence: 0 } }),
    ],
    [
      "non-integer sequence",
      generic("cursor-pruned", { details: { earliestRetainedSequence: 1.5 } }),
    ],
    ["negative limit", generic("limit-exceeded", { details: { limit: -1 } })],
    [
      "artifactsExpired: false (true-only marker)",
      generic("fenced", { details: { artifactsExpired: false } }),
    ],
    ["details on a code that takes none, with payload", generic("fenced", { details: { limit: 1 } })],
    [
      "operationId with NUL",
      generic("operation-conflict", { details: { operationId: `op${NUL}1` } }),
    ],
    [
      "operationId over 128 chars",
      generic("operation-conflict", { details: { operationId: ascii(129) } }),
    ],
  ])("rejects %s", (_label, value) => {
    expectRejects(SandboxdErrorSchema, value);
  });
});

describe("details schemas in isolation", () => {
  it("cursor-pruned requires a sequence >= 1", () => {
    expectAccepts(CursorPrunedDetailsSchema, { earliestRetainedSequence: 1 });
    expectRejects(CursorPrunedDetailsSchema, { earliestRetainedSequence: 0 });
  });

  it("limit-exceeded admits 0 but not negatives", () => {
    expectAccepts(LimitExceededDetailsSchema, { limit: 0 });
    expectRejects(LimitExceededDetailsSchema, { limit: -1 });
  });

  it("operation-conflict validates the operation id", () => {
    expectAccepts(OperationConflictDetailsSchema, { operationId: VALID_OPERATION_ID });
    expectRejects(OperationConflictDetailsSchema, { operationId: ascii(129) });
  });
});

// --------------------------------------------------------------------------
// The wire encoding (SPEC.md §6.1)
// --------------------------------------------------------------------------

describe("wire encoding", () => {
  it("round-trips every code, details included", () => {
    const errors: SandboxdError[] = [
      createSandboxdError("invalid-reference"),
      createSandboxdError("fenced"),
      createSandboxdError("backend-failure"),
      createSandboxdError("limit-exceeded", { details: { limit: 32 } }),
      createSandboxdError("cursor-pruned", { details: { earliestRetainedSequence: 7 } }),
      createSandboxdError("operation-conflict", { details: { operationId: "op-1" } }),
      createSandboxdError("not-found", { details: { artifactsExpired: true } }),
    ];
    for (const error of errors) {
      const encoded = encodeWireError(error);
      expect(encoded).toEqual(expect.any(String));
      expect(decodeWireError(encoded)).toEqual(error);
    }
  });

  it("decodes from a thrown Error as well as a string", () => {
    const error = createSandboxdError("fenced");
    expect(decodeWireError(new Error(encodeWireError(error)))).toEqual(error);
  });

  type DecodeInput = TestValue | Error;
  const notWireErrors: ReadonlyArray<[label: string, value: DecodeInput]> = [
    ["plain text", "something went wrong"],
    ["empty string", ""],
    ["valid JSON that is not an error", '{"hello":"world"}'],
    ["a code with no message", '{"code":"fenced"}'],
    ["a code with the wrong message", '{"code":"fenced","message":"nope","retryable":false}'],
    ["an unknown code", '{"code":"kaboom","message":"x","retryable":false}'],
    ["limit-exceeded without its details", '{"code":"limit-exceeded","message":"A protocol limit was exceeded.","retryable":false}'],
    ["null", null],
    ["a number", 42],
    ["an object", { code: "fenced" }],
    ["an Error with a non-JSON message", new Error("kaboom")],
  ];

  it.each(notWireErrors)("returns null for %s", (_label, value) => {
    expect(decodeWireError(value)).toBeNull();
  });

  it("never lets an unvalidated payload through", () => {
    // A message that parses but carries an extra field is rejected: the schema
    // is strict, so no unreviewed data can ride along (§6.1).
    const smuggled = JSON.stringify({
      ...createSandboxdError("fenced"),
      hostPath: "/Users/someone/secret",
    });
    expect(decodeWireError(smuggled)).toBeNull();
  });
});

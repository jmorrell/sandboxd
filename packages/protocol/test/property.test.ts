import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ARG_MAX_BYTES,
  ARGV_MAX_TOTAL_BYTES,
  CommandOutputEventSchema,
  CommandOutputSchema,
  ExecRequestSchema,
  ReadOutputRequestSchema,
  utf8ByteLength,
} from "../src/index.js";

const operationIdArbitrary = fc
  .string({ minLength: 1, maxLength: 24 })
  .filter((value) => /^[\x20-\x7e]+$/u.test(value));

const safeArgArbitrary = fc
  .string({ maxLength: 48 })
  .filter((value) => !value.includes("\u0000"));

describe("protocol boundary properties", () => {
  it("accepts generated bounded exec requests and rejects unknown fields", () => {
    fc.assert(
      fc.property(
        operationIdArbitrary,
        fc.array(safeArgArbitrary, { minLength: 1, maxLength: 12 }),
        (operationId, argv) => {
          const request = { operationId, argv };
          expect(ExecRequestSchema.safeParse(request).success).toBe(true);
          expect(
            ExecRequestSchema.safeParse({ ...request, unexpected: "must be rejected" }).success,
          ).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces argv byte bounds rather than JavaScript character counts", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: ARG_MAX_BYTES + 1 }),
        (length) => {
          const value = "é".repeat(Math.floor(length / 2));
          const bytes = utf8ByteLength(value);
          const accepted = ExecRequestSchema.safeParse({
            operationId: "property-test",
            argv: [value],
          }).success;
          expect(accepted).toBe(bytes <= ARG_MAX_BYTES);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16 }),
        (count) => {
          const argv = Array.from({ length: count }, () => "a".repeat(ARG_MAX_BYTES));
          const accepted = ExecRequestSchema.safeParse({
            operationId: "property-test",
            argv,
          }).success;
          expect(accepted).toBe(count * ARG_MAX_BYTES <= ARGV_MAX_TOTAL_BYTES);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("keeps output schemas strict and read requests bounded", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (stdout, stderr) => {
        expect(
          CommandOutputSchema.safeParse({ stdout, stderr, retention: "complete" }).success,
        ).toBe(true);
        expect(
          CommandOutputSchema.safeParse({
            stdout,
            stderr,
            retention: "complete",
            sequence: 1,
          }).success,
        ).toBe(false);
        expect(CommandOutputEventSchema.safeParse({ kind: "stdout", text: stdout }).success).toBe(
          true,
        );
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 8 * 1024 * 1024 + 1 }), (maxBytes) => {
        expect(ReadOutputRequestSchema.safeParse({ maxBytes }).success).toBe(
          maxBytes >= 1 && maxBytes <= 8 * 1024 * 1024,
        );
      }),
      { numRuns: 100 },
    );
  });
});

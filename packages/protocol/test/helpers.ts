import { expect } from "vitest";
import type { ZodType } from "zod";

/** JSON-like values used by schema fixtures, including deliberately invalid values. */
export type TestValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array<ArrayBufferLike>
  | ArrayBuffer
  | readonly TestValue[]
  | { readonly [key: string]: TestValue };

export type TestRecord = { readonly [key: string]: TestValue };

/** Table row: a labelled value that a schema must accept. */
export type AcceptCase = [label: string, value: TestValue];
/** Table row: a labelled value that a schema must reject. */
export type RejectCase = [label: string, value: TestValue];

export function expectAccepts(schema: ZodType, value: TestValue): void {
  const result = schema.safeParse(value);
  if (!result.success) {
    expect.fail(
      `expected accept, got issues: ${JSON.stringify(
        result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      )}`,
    );
  }
}

export function expectRejects(schema: ZodType, value: TestValue): void {
  const result = schema.safeParse(value);
  expect(result.success, "expected reject, but the schema accepted the value").toBe(false);
}

/** Deep-clone a fixture and apply a patch, so tables never share mutable state. */
export function withField<T extends TestRecord>(
  base: T,
  patch: TestRecord,
): TestRecord {
  return { ...base, ...patch };
}

/** Remove a key from a fixture (for "required field missing" rows). */
export function without<T extends TestRecord>(
  base: T,
  key: string,
): TestRecord {
  const { [key]: _removed, ...copy } = base;
  return copy;
}

/** A string of `count` ASCII characters (1 byte each). */
export const ascii = (count: number, char = "a"): string => char.repeat(count);

/** A string of `count` two-byte UTF-8 characters. */
export const twoByte = (count: number): string => "é".repeat(count);

export const NUL = "\u0000";

// Canonical valid identifiers reused across the tables.
export const VALID_SANDBOX_ID = "sbx_abcdefghijklmnopqrstuvwxyz";
export const VALID_COMMAND_ID = "cmd_abcdefghijklmnopqrstuvwxyz";
export const VALID_CHECKPOINT_ID = "chk_abcdefghijklmnopqrstuvwxyz";
export const VALID_DISPLAY_NAME = "brave-otter-a2b3";
export const VALID_STURDY_REF = `sr_${"A".repeat(43)}`;
export const VALID_SHA256 = "a".repeat(64);
export const VALID_OPERATION_ID = "op-0001";

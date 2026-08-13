/**
 * Shared numeric/string primitives and pure helpers.
 *
 * Runtime-neutral: this module (and every module in this package) imports
 * nothing but `zod`. No Node builtins, no DOM APIs at runtime.
 */

import { z } from "zod";

// --------------------------------------------------------------------------
// Byte-size constants
// --------------------------------------------------------------------------

export const KIB = 1024;
export const MIB = 1024 * 1024;
export const GIB = 1024 * 1024 * 1024;

// --------------------------------------------------------------------------
// Pure string helpers
// --------------------------------------------------------------------------

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function containsNul(value: string): boolean {
  return value.includes("\u0000");
}

/** True when the string contains any C0/C1 control character or DEL. */
export function containsControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function normalizeAbsolutePath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

export const WORKSPACE_ROOT = "/workspace";

/**
 * True when `path` lexically normalizes to `/workspace` or a path below it.
 * `/workspacex` is *not* below `/workspace`.
 */
export function isWithinWorkspace(path: string): boolean {
  const normalized = normalizeAbsolutePath(path);
  if (normalized === null) return false;
  return (
    normalized === WORKSPACE_ROOT || normalized.startsWith(`${WORKSPACE_ROOT}/`)
  );
}

// --------------------------------------------------------------------------
// Numeric schemas
// --------------------------------------------------------------------------

export const NonNegativeIntSchema = z.int().min(0);

/** Positive safe integer (>= 1). */
export const PositiveIntSchema = z.int().min(1);

/** Byte count on the wire: non-negative safe integer. */
export const ByteSizeSchema = z.int().min(0);

/** Epoch milliseconds. Non-negative safe integer. */
export const EpochMillisSchema = z.int().min(0);

export const SequenceSchema = z.int().min(1);

/**
 * A sequence *cursor* (`events({ after })`). `after: 0` means "from the
 * beginning"; sequence 1 is the first event that can exist.
 */
export const SequenceCursorSchema = z.int().min(0);

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u, {
  error: "must be a 64-character lowercase hex SHA-256 digest",
});

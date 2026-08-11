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

/**
 * UTF-8 byte length of a JS string, computed without `TextEncoder` so the
 * package stays free of host globals.
 *
 * SPEC.md §9.1 states argv/env bounds in bytes ("each arg <= 8 KiB"), not
 * characters, so every size bound in this package that the spec expresses in
 * bytes is measured with this function rather than `String.length`.
 *
 * A lone surrogate counts as 3 bytes, matching the U+FFFD replacement that
 * every conforming UTF-8 encoder emits for it.
 */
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

/** True when the string contains a NUL (`U+0000`). SPEC.md §9.1. */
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

/**
 * Lexically normalize an absolute POSIX path.
 *
 * Returns `null` when the input is not absolute or contains any `..` segment.
 * SPEC.md §9.1 requires cwd to be "lexically normalized" and to resolve to
 * `/workspace` or below; the daemon additionally re-resolves in-guest with
 * symlink-escape rejection immediately before exec.
 *
 * Judgment call: `..` is rejected outright rather than resolved, so that a
 * path can never *appear* to stay inside the workspace by traversing out and
 * back (`/workspace/../workspace`). Rejection is strictly more conservative.
 */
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

/** The guest workspace root. SPEC.md §10.1. */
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

/** Non-negative safe integer. SPEC.md §6.3 ("byte sizes are safe integers"). */
export const NonNegativeIntSchema = z.int().min(0);

/** Positive safe integer (>= 1). */
export const PositiveIntSchema = z.int().min(1);

/** Byte count on the wire: non-negative safe integer. */
export const ByteSizeSchema = z.int().min(0);

/** Epoch milliseconds. Non-negative safe integer. */
export const EpochMillisSchema = z.int().min(0);

/**
 * A daemon-assigned event sequence number. SPEC.md §6 key rules: contiguous,
 * starting at 1.
 */
export const SequenceSchema = z.int().min(1);

/**
 * A sequence *cursor* (`events({ after })`). `after: 0` means "from the
 * beginning"; sequence 1 is the first event that can exist.
 */
export const SequenceCursorSchema = z.int().min(0);

/** Lowercase hex SHA-256 digest. SPEC.md §10.2, §10.3. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u, {
  error: "must be a 64-character lowercase hex SHA-256 digest",
});

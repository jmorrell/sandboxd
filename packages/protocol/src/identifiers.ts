/**
 * Identifier and naming schemas. SPEC.md §7 (identity and naming) and §8.6
 * (sturdy references).
 */

import { z } from "zod";

// --------------------------------------------------------------------------
// Opaque crypto-random resource IDs
// --------------------------------------------------------------------------

/**
 * SPEC.md §7: "IDs: `sbx_…`, `cmd_…` (crypto-random, opaque, never
 * authority)".
 *
 * Judgment call (SPEC.md does not fix the encoding or length): the random
 * suffix is 26 characters of RFC 4648 lowercase base32 (`[a-z2-7]`), i.e.
 * 130 bits of entropy. Rationale:
 * - lowercase-only and free of `-`/`_`/`+`/`/` so IDs are safe as *filesystem
 *   names* — §10.3 names checkpoint files `<checkpointId>.tar.gz`, and
 *   case-insensitive host filesystems would collapse a mixed-case encoding;
 * - >= 128 bits so IDs are unguessable even though §7 states they are never
 *   authority.
 */
export const ID_SUFFIX_LENGTH = 26;

const ID_SUFFIX_PATTERN = "[a-z2-7]{26}";

function idSchema(prefix: string, label: string) {
  return z.string().regex(new RegExp(`^${prefix}_${ID_SUFFIX_PATTERN}$`, "u"), {
    error: `must be a ${label} of the form ${prefix}_<26 base32 chars>`,
  });
}

/** `sbx_…` — a sandbox session id. SPEC.md §7. */
export const SandboxIdSchema = idSchema("sbx", "sandbox id");
export type SandboxId = z.infer<typeof SandboxIdSchema>;

/** `cmd_…` — a command id. SPEC.md §7. */
export const CommandIdSchema = idSchema("cmd", "command id");
export type CommandId = z.infer<typeof CommandIdSchema>;

/**
 * `chk_…` — a workspace-checkpoint id.
 *
 * Judgment call: SPEC.md §8.1 has a `checkpoint_id` column and §10.3 names
 * checkpoint files by it, but never states a prefix. `chk_` is chosen for
 * consistency with `sbx_`/`cmd_`.
 */
export const CheckpointIdSchema = idSchema("chk", "checkpoint id");
export type CheckpointId = z.infer<typeof CheckpointIdSchema>;

// --------------------------------------------------------------------------
// Caller-supplied operation id
// --------------------------------------------------------------------------

export const OPERATION_ID_MAX_LENGTH = 128;

/**
 * SPEC.md §7: "caller supplies `operationId` (<= 128 chars)"; §8.2 makes it
 * half of the `(owner_id, operation_id)` idempotency key.
 *
 * Judgment call: restricted to printable ASCII (`U+0020`–`U+007E`). §6.1
 * requires control characters to be escaped in all log output and forbids
 * unsanitized strings from leaving the daemon; since operation IDs are
 * caller-chosen and land in journal rows and log lines, rejecting control
 * characters (NUL included) at the boundary is cheaper than escaping them
 * everywhere. Printable ASCII also makes "chars" and "bytes" identical, so
 * the <= 128 bound is unambiguous.
 */
export const OperationIdSchema = z
  .string()
  .min(1)
  .max(OPERATION_ID_MAX_LENGTH)
  .regex(/^[\x20-\x7e]+$/u, {
    error: "operationId must contain only printable ASCII characters",
  });

export type OperationId = z.infer<typeof OperationIdSchema>;

// --------------------------------------------------------------------------
// Display name
// --------------------------------------------------------------------------

export const DISPLAY_NAME_MAX_WORD_LENGTH = 24;
export const DISPLAY_NAME_SUFFIX_LENGTH = 4;

/**
 * SPEC.md §7: "`displayName`: `adjective-noun-suffix4` from curated in-repo
 * word lists, crypto-random, 4-char base32 suffix, unique in the journal".
 *
 * Only the *format* is protocol. The word lists are deliberately not part of
 * this package: SPEC.md places them in-repo on the daemon side, and baking
 * them into the protocol would make adding a word a protocol change.
 *
 * The per-word length bound (24) is a judgment call; the spec bounds only the
 * suffix. It exists so the derived smol machine name `sbx-<displayName>`
 * (§7) has a bounded length.
 */
export const DisplayNameSchema = z.string().regex(/^[a-z]{1,24}-[a-z]{1,24}-[a-z2-7]{4}$/u, {
  error: "displayName must be adjective-noun-suffix4 (lowercase, 4-char base32 suffix)",
});

export type DisplayName = z.infer<typeof DisplayNameSchema>;

/** SPEC.md §7: "smol machine name = `sbx-<displayName>`". */
export const MACHINE_NAME_PREFIX = "sbx-";

// --------------------------------------------------------------------------
// Sturdy references
// --------------------------------------------------------------------------

/** base64url of 32 bytes is exactly 43 unpadded characters. */
export const STURDY_REF_BODY_LENGTH = 43;

/**
 * SPEC.md §8.6: "`sr_<base64url(32 bytes)>`".
 *
 * Exactly `sr_` plus 43 unpadded base64url characters; no padding is
 * accepted, so the encoding is canonical and a length check alone
 * distinguishes a well-formed ref (cf. §12's fixed-size constant-time grant
 * compare).
 */
export const SturdyRefSchema = z.string().regex(/^sr_[A-Za-z0-9_-]{43}$/u, {
  error: "must be sr_ followed by 43 base64url characters",
});

export type SturdyRef = z.infer<typeof SturdyRefSchema>;

/** SPEC.md §8.6: refs appear in logs only as a 6-char hash prefix. */
export const REF_LOG_PREFIX_LENGTH = 6;

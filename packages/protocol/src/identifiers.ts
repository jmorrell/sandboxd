import { z } from "zod";

// --------------------------------------------------------------------------
// Opaque crypto-random resource IDs
// --------------------------------------------------------------------------

export const ID_SUFFIX_LENGTH = 26;

const ID_SUFFIX_PATTERN = "[a-z2-7]{26}";

function idSchema(prefix: string, label: string) {
  return z.string().regex(new RegExp(`^${prefix}_${ID_SUFFIX_PATTERN}$`, "u"), {
    error: `must be a ${label} of the form ${prefix}_<26 base32 chars>`,
  });
}

export const SandboxIdSchema = idSchema("sbx", "sandbox id");
export type SandboxId = z.infer<typeof SandboxIdSchema>;

export const CommandIdSchema = idSchema("cmd", "command id");
export type CommandId = z.infer<typeof CommandIdSchema>;

export const CheckpointIdSchema = idSchema("chk", "checkpoint id");
export type CheckpointId = z.infer<typeof CheckpointIdSchema>;

// --------------------------------------------------------------------------
// Caller-supplied operation id
// --------------------------------------------------------------------------

export const OPERATION_ID_MAX_LENGTH = 128;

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

export const DisplayNameSchema = z.string().regex(/^[a-z]{1,24}-[a-z]{1,24}-[a-z2-7]{4}$/u, {
  error: "displayName must be adjective-noun-suffix4 (lowercase, 4-char base32 suffix)",
});

export type DisplayName = z.infer<typeof DisplayNameSchema>;

export const MACHINE_NAME_PREFIX = "sbx-";

// --------------------------------------------------------------------------
// Sturdy references
// --------------------------------------------------------------------------

/** base64url of 32 bytes is exactly 43 unpadded characters. */
export const STURDY_REF_BODY_LENGTH = 43;

export const SturdyRefSchema = z.string().regex(/^sr_[A-Za-z0-9_-]{43}$/u, {
  error: "must be sr_ followed by 43 base64url characters",
});

export type SturdyRef = z.infer<typeof SturdyRefSchema>;

export const REF_LOG_PREFIX_LENGTH = 6;

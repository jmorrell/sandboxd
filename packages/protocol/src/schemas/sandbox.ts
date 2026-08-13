import { z } from "zod";

import { ErrorCodeSchema } from "../errors.js";
import {
  CheckpointIdSchema,
  DisplayNameSchema,
  OperationIdSchema,
  SandboxIdSchema,
} from "../identifiers.js";
import {
  ByteSizeSchema,
  EpochMillisSchema,
  NonNegativeIntSchema,
} from "../primitives.js";
import { SandboxReasonCodeSchema } from "../reason-codes.js";
import { SandboxStateSchema } from "../states.js";

export const SANDBOX_DESCRIPTION_MAX_BYTES = 4 * 1024;
export const SANDBOX_REPOSITORY_MAX_BYTES = 2 * 1024;
export const SANDBOX_TAG_MAX_ENTRIES = 32;
export const SANDBOX_TAG_KEY_MAX_BYTES = 64;
export const SANDBOX_TAG_VALUE_MAX_BYTES = 256;

const boundedUtf8 = (maxBytes: number) => z.string().refine(
  (value) => new TextEncoder().encode(value).byteLength <= maxBytes,
  { error: `must be at most ${maxBytes} UTF-8 bytes` },
);

export const SandboxDescriptionSchema = boundedUtf8(SANDBOX_DESCRIPTION_MAX_BYTES);
export const SandboxRepositorySchema = boundedUtf8(SANDBOX_REPOSITORY_MAX_BYTES)
  .min(1)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.username.length === 0 && parsed.password.length === 0;
    } catch {
      // SCP-style Git identities such as git@github.com:owner/repo are not
      // URLs and their conventional username is not an embedded credential.
      return true;
    }
  }, { error: "repository must not contain credentials" });
export const SandboxTagKeySchema = boundedUtf8(SANDBOX_TAG_KEY_MAX_BYTES)
  .min(1)
  .regex(/^[a-z][a-z0-9._-]*$/u);
export const SandboxTagValueSchema = boundedUtf8(SANDBOX_TAG_VALUE_MAX_BYTES);
export const SandboxTagsSchema = z.record(SandboxTagKeySchema, SandboxTagValueSchema)
  .refine((tags) => Object.keys(tags).length <= SANDBOX_TAG_MAX_ENTRIES, {
    error: `tags must have at most ${SANDBOX_TAG_MAX_ENTRIES} entries`,
  });
export type SandboxTags = z.infer<typeof SandboxTagsSchema>;

export const SandboxMetadataSchema = z.strictObject({
  description: SandboxDescriptionSchema,
  repository: SandboxRepositorySchema.optional(),
  tags: SandboxTagsSchema.optional(),
});
export type SandboxMetadata = z.infer<typeof SandboxMetadataSchema>;

export const UpdateSandboxMetadataRequestSchema = SandboxMetadataSchema.extend({
  operationId: OperationIdSchema,
});
export type UpdateSandboxMetadataRequest = z.infer<typeof UpdateSandboxMetadataRequestSchema>;

export const ListSandboxesRequestSchema = z.strictObject({
  repository: SandboxRepositorySchema.optional(),
  tags: SandboxTagsSchema.optional(),
  states: z.array(SandboxStateSchema).max(16).refine(
    (states) => new Set(states).size === states.length,
    { error: "states must not contain duplicates" },
  ).optional(),
});
export type ListSandboxesRequest = z.infer<typeof ListSandboxesRequestSchema>;

export const SandboxSummarySchema = z.strictObject({
  sessionId: SandboxIdSchema,
  displayName: DisplayNameSchema,
  description: SandboxDescriptionSchema,
  repository: SandboxRepositorySchema.optional(),
  tags: SandboxTagsSchema,
  state: SandboxStateSchema,
  createdAt: EpochMillisSchema,
  updatedAt: EpochMillisSchema,
  lastActivityAt: EpochMillisSchema,
});
export type SandboxSummary = z.infer<typeof SandboxSummarySchema>;

// --------------------------------------------------------------------------
// Resource bounds
// --------------------------------------------------------------------------

export const SANDBOX_RESOURCE_BOUNDS = Object.freeze({
  cpus: { min: 1, max: 2 },
  /** min 256 MiB: judgment call — below this no useful guest boots. */
  memoryMb: { min: 256, max: 3072 },
  /** min 1 GiB: judgment call — the smallest whole-GiB disk. */
  storageGb: { min: 1, max: 10 },
});

export const SandboxResourceRequestSchema = z.strictObject({
  cpus: z.int().min(SANDBOX_RESOURCE_BOUNDS.cpus.min).max(SANDBOX_RESOURCE_BOUNDS.cpus.max),
  memoryMb: z
    .int()
    .min(SANDBOX_RESOURCE_BOUNDS.memoryMb.min)
    .max(SANDBOX_RESOURCE_BOUNDS.memoryMb.max),
  storageGb: z
    .int()
    .min(SANDBOX_RESOURCE_BOUNDS.storageGb.min)
    .max(SANDBOX_RESOURCE_BOUNDS.storageGb.max),
});

export type SandboxResourceRequest = z.infer<typeof SandboxResourceRequestSchema>;

// --------------------------------------------------------------------------
// Exposed port declaration (portable HTTPS ingress)
// --------------------------------------------------------------------------

/** the current implementation permits only guest port 8787 and at most one declaration. */
export const PREVIEW_GUEST_PORT = 8787 as const;

export const PortDeclarationSchema = z.strictObject({
  guest: z.literal(PREVIEW_GUEST_PORT),
});

export type PortDeclaration = z.infer<typeof PortDeclarationSchema>;

/**
 * Exactly zero or one entry: allows a single predeclared loopback port
 * and "No caller-supplied addresses or ports". An empty array is admitted so
 * a caller can be explicit about wanting no preview.
 */
export const PortDeclarationsSchema = z.array(PortDeclarationSchema).max(1);

// --------------------------------------------------------------------------
// CreateSandboxRequest
// --------------------------------------------------------------------------

export const TTL_SECONDS_MAX = 30 * 24 * 60 * 60;
export const TTL_SECONDS_DEFAULT = TTL_SECONDS_MAX;

export const CreateSandboxRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  description: SandboxDescriptionSchema.optional(),
  repository: SandboxRepositorySchema.optional(),
  tags: SandboxTagsSchema.optional(),

  ttlSeconds: z.int().min(1).max(TTL_SECONDS_MAX).optional(),
  exposePorts: PortDeclarationsSchema.optional(),
});

export type CreateSandboxRequest = z.infer<typeof CreateSandboxRequestSchema>;

// --------------------------------------------------------------------------
// SandboxResourceInfo
// --------------------------------------------------------------------------

export const SandboxResourceInfoSchema = z.strictObject({
  configured: z.strictObject({
    cpus: NonNegativeIntSchema,
    memoryMb: NonNegativeIntSchema,
    storageGb: NonNegativeIntSchema,
  }),
  observed: z
    .strictObject({
      hostMemAvailableMb: NonNegativeIntSchema.optional(),
      workspaceBytes: ByteSizeSchema.optional(),
      retainedOutputBytes: ByteSizeSchema.optional(),
      checkpointBytes: ByteSizeSchema.optional(),
    })
    .optional(),
});

export type SandboxResourceInfo = z.infer<typeof SandboxResourceInfoSchema>;

// --------------------------------------------------------------------------
// SandboxInfo
// --------------------------------------------------------------------------

export const SandboxInfoSchema = z.strictObject({
  sessionId: SandboxIdSchema,
  displayName: DisplayNameSchema,
  state: SandboxStateSchema,

  stateReasonCode: SandboxReasonCodeSchema.optional(),
  resources: SandboxResourceInfoSchema,
  /** Guest ports declared for exposed HTTPS ingress. */
  exposedPorts: z.array(z.literal(PREVIEW_GUEST_PORT)),
  createdAt: EpochMillisSchema,

  expiresAt: EpochMillisSchema,

  workspaceGeneration: NonNegativeIntSchema,

  lastErrorCode: ErrorCodeSchema.optional(),
});

export type SandboxInfo = z.infer<typeof SandboxInfoSchema>;

// --------------------------------------------------------------------------
// destroy
// --------------------------------------------------------------------------

export const DestroySandboxRequestSchema = z.strictObject({
  operationId: OperationIdSchema,

  discardWorkspace: z.boolean().optional(),
});

export type DestroySandboxRequest = z.infer<typeof DestroySandboxRequestSchema>;

export const CHECKPOINT_SKIPPED_REASONS = [
  "discarded",
  "no-space",
  "too-large",
  "corrupt",
  "timeout",
  "commands-unsettled",
] as const;

export type CheckpointSkippedReason = (typeof CHECKPOINT_SKIPPED_REASONS)[number];

export const CheckpointSkippedReasonSchema = z.enum(CHECKPOINT_SKIPPED_REASONS);

export const DestroyResultSchema = z.strictObject({
  finalCheckpoint: z.union([
    CheckpointIdSchema,
    z.strictObject({ skipped: CheckpointSkippedReasonSchema }),
  ]),
});

export type DestroyResult = z.infer<typeof DestroyResultSchema>;

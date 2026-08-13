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

export const TTL_SECONDS_MAX = 86_400;
export const TTL_SECONDS_DEFAULT = 14_400;

export const CreateSandboxRequestSchema = z.strictObject({
  operationId: OperationIdSchema,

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

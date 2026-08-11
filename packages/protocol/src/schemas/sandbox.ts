/**
 * Sandbox wire types: `CreateSandboxRequest`, `SandboxResourceInfo`,
 * `SandboxInfo`, `DestroyResult`. SPEC.md §6.3, §8.5, §11, §12.
 */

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
// Resource bounds (SPEC.md §12)
// --------------------------------------------------------------------------

/**
 * SPEC.md §12: "per sandbox cpus <= 2, memoryMb <= 3072, storageGb <= 10".
 *
 * The spec states only maxima. The minima below are judgment calls: they are
 * the smallest values that can host a booted guest at all, and they exist so
 * a caller cannot request a zero- or negative-sized sandbox that the backend
 * would have to silently reinterpret. Both are documented as reviewable.
 */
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
// Preview port declaration (SPEC.md §11)
// --------------------------------------------------------------------------

/** SPEC.md §11: "`create` may declare `ports: [{ guest: 8787 }]` (only 8787)." */
export const PREVIEW_GUEST_PORT = 8787 as const;

export const PortDeclarationSchema = z.strictObject({
  guest: z.literal(PREVIEW_GUEST_PORT),
});

export type PortDeclaration = z.infer<typeof PortDeclarationSchema>;

/**
 * Exactly zero or one entry: §11 allows a single predeclared loopback port
 * and "No caller-supplied addresses or ports". An empty array is admitted so
 * a caller can be explicit about wanting no preview.
 */
export const PortDeclarationsSchema = z.array(PortDeclarationSchema).max(1);

// --------------------------------------------------------------------------
// CreateSandboxRequest (SPEC.md §6.3)
// --------------------------------------------------------------------------

/** SPEC.md §8.5: "default TTL 4 h, max 24 h". */
export const TTL_SECONDS_MAX = 86_400;
export const TTL_SECONDS_DEFAULT = 14_400;

export const CreateSandboxRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  resources: SandboxResourceRequestSchema,
  /**
   * Optional: SPEC.md §8.5 gives a daemon-side default of 4 h and a maximum
   * of 24 h, so omission is meaningful and the default is not encoded here.
   */
  ttlSeconds: z.int().min(1).max(TTL_SECONDS_MAX).optional(),
  ports: PortDeclarationsSchema.optional(),
});

export type CreateSandboxRequest = z.infer<typeof CreateSandboxRequestSchema>;

// --------------------------------------------------------------------------
// SandboxResourceInfo (SPEC.md §6.3 [TL-11])
// --------------------------------------------------------------------------

/**
 * Transcribed from SPEC.md §6.3. `configured` echoes the admitted maxima
 * (§12: "Admission reserves configured maxima, not current usage");
 * `observed` carries the live measurements of §13.1, each independently
 * optional because a backend may not be able to measure it.
 */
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
// SandboxInfo (SPEC.md §6.3)
// --------------------------------------------------------------------------

/**
 * The explicit enumeration of client-visible sandbox fields that SPEC.md §6.3
 * requires. Everything else in the §8.1 `sandboxes` row — `owner_id`,
 * `machine_name`, `fencing_generation`, `preview_host_port`, `destroyed_at` —
 * is deliberately **not** on the wire:
 * - `owner_id` and `fencing_generation` are authorization state (§8.6, §8.7);
 *   exposing the generation would invite clients to reason about fencing
 *   instead of handling `fenced`.
 * - `machine_name` and `preview_host_port` are host facts; §6.1 keeps host
 *   detail inside the daemon and §11 surfaces the preview through
 *   `PreviewInfo` only.
 *
 * Judgment call — `hasPreview`: §6.3's field list (per the implementation
 * brief) says "preview presence". Modelled as a boolean rather than an
 * embedded `PreviewInfo` because §11's `localUrl` only exists once the port
 * is allocated and the preview is reachable, whereas presence is decided at
 * create time; callers get the details from `preview()`.
 */
export const SandboxInfoSchema = z.strictObject({
  sessionId: SandboxIdSchema,
  displayName: DisplayNameSchema,
  state: SandboxStateSchema,
  /** SPEC.md §6.1 [TL-10]: structured condition behind the current state. */
  stateReasonCode: SandboxReasonCodeSchema.optional(),
  resources: SandboxResourceInfoSchema,
  /** Whether this sandbox declared the §11 preview port at create time. */
  hasPreview: z.boolean(),
  createdAt: EpochMillisSchema,
  /** SPEC.md §8.5: expiry is journal-clock-based and always set. */
  expiresAt: EpochMillisSchema,
  /**
   * SPEC.md §10.1: the journal's authoritative active generation. 0 means no
   * import or checkpoint restore has activated a generation yet.
   */
  workspaceGeneration: NonNegativeIntSchema,
  /** SPEC.md §8.1 `last_error_code`; §8.4 pass 5 sets it on reconnect failure. */
  lastErrorCode: ErrorCodeSchema.optional(),
});

export type SandboxInfo = z.infer<typeof SandboxInfoSchema>;

// --------------------------------------------------------------------------
// destroy (SPEC.md §6, §8.5)
// --------------------------------------------------------------------------

export const DestroySandboxRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  /** SPEC.md §8.5 [rev-4]: skip the final checkpoint deliberately. */
  discardWorkspace: z.boolean().optional(),
});

export type DestroySandboxRequest = z.infer<typeof DestroySandboxRequestSchema>;

/**
 * Why no final checkpoint was written.
 *
 * Judgment call: SPEC.md §8.5 requires
 * `finalCheckpoint: checkpointId | { skipped: reasonCode }` but never
 * enumerates the reason codes. This closed set is derived from the causes the
 * spec names:
 * - `discarded` — `destroy({ discardWorkspace: true })` (§8.5 [rev-4]);
 * - `no-space` — "space" (§8.5); §8.1's >= 1 GiB free-volume admission;
 * - `too-large` — the per-sandbox 512 MiB checkpoint budget (§13);
 * - `corrupt` — "corruption" (§8.5); §8.4 pass 1 digest mismatch;
 * - `timeout` — the "120 s bound" on the final checkpoint (§8.5);
 * - `commands-unsettled` — "if commands cannot settle" (§8.5, §9.4).
 *
 * On the *explicit* destroy path these conditions fail the operation
 * (§8.5 safe default); the skipped form is what expiry's best-effort path and
 * `discardWorkspace: true` report.
 */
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

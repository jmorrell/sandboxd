/**
 * Workspace wire types: `PutWorkspaceRequest`, `WorkspaceRevision`,
 * `WorkspaceCheckpoint`. SPEC.md §10.1, §10.2, §10.3.
 */

import { z } from "zod";

import {
  CheckpointIdSchema,
  OperationIdSchema,
  SandboxIdSchema,
} from "../identifiers.js";
import {
  ByteSizeSchema,
  EpochMillisSchema,
  GIB,
  MIB,
  NonNegativeIntSchema,
  PositiveIntSchema,
  Sha256HexSchema,
} from "../primitives.js";
import { CheckpointStateSchema } from "../states.js";

// --------------------------------------------------------------------------
// Transfer bounds (SPEC.md §10.2)
// --------------------------------------------------------------------------

/** "<= 512 MiB compressed". */
export const MAX_COMPRESSED_TRANSFER_BYTES = 512 * MIB;
/** "<= 2 GiB expanded total". */
export const MAX_EXPANDED_TRANSFER_BYTES = 2 * GIB;
/** "<= 512 MiB per file". */
export const MAX_TRANSFER_FILE_BYTES = 512 * MIB;
/** "<= 64 KiB PAX/extended metadata per entry". */
export const MAX_TRANSFER_ENTRY_METADATA_BYTES = 64 * 1024;
/** "<= 100k entries". */
export const MAX_TRANSFER_ENTRIES = 100_000;
/** "path <= 1 KiB". */
export const MAX_TRANSFER_PATH_BYTES = 1024;
/** "depth <= 64". */
export const MAX_TRANSFER_PATH_DEPTH = 64;

/**
 * SPEC.md §10.2: "`PutWorkspaceRequest` declares
 * `{ operationId, archiveSha256, compressedSizeBytes, expandedSizeBytes,
 * gzip }` up front so the idempotency hash is complete before streaming."
 *
 * All sizes are *positive* safe integers: a declared transfer of zero bytes
 * has nothing to hash and nothing to reserve, and §10.2 reserves
 * `expandedSizeBytes` against the storage quota at admit.
 *
 * Note the declaration is a *claim*: §10.2 requires the trusted parser to
 * fail the import if the actual stream exceeds it, and the in-guest digest
 * to be recomputed immediately before extraction.
 */
export const PutWorkspaceRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  archiveSha256: Sha256HexSchema,
  compressedSizeBytes: PositiveIntSchema.max(MAX_COMPRESSED_TRANSFER_BYTES),
  expandedSizeBytes: PositiveIntSchema.max(MAX_EXPANDED_TRANSFER_BYTES),
  gzip: z.boolean(),
});

export type PutWorkspaceRequest = z.infer<typeof PutWorkspaceRequestSchema>;

// --------------------------------------------------------------------------
// WorkspaceRevision (SPEC.md §10.1)
// --------------------------------------------------------------------------

/**
 * The result of activating a new workspace generation — returned by
 * `putWorkspace` and `restoreWorkspaceCheckpoint`.
 *
 * Judgment calls (SPEC.md names the type in §6/§6.3 but never lists its
 * fields):
 * - `generation` is a **positive** integer here even though
 *   `SandboxInfo.workspaceGeneration` is non-negative: §10.1 builds
 *   `/ws/gen-<n+1>` and commits it, so any revision a caller receives has
 *   been activated at least once. Generation 0 is the never-imported state,
 *   which is observable through `SandboxInfo` but never returned as a
 *   revision.
 * - `sizeBytes` is optional: §10.1 requires the tree to be quiescent for
 *   export, but a plain import commit need not have measured it.
 * - `activatedAt` is the journal-clock instant of the §10.1 symlink
 *   replacement commit — the moment the generation became authoritative.
 */
export const WorkspaceRevisionSchema = z.strictObject({
  generation: PositiveIntSchema,
  sizeBytes: ByteSizeSchema.optional(),
  activatedAt: EpochMillisSchema,
});

export type WorkspaceRevision = z.infer<typeof WorkspaceRevisionSchema>;

// --------------------------------------------------------------------------
// WorkspaceCheckpoint (SPEC.md §10.3, §8.1, §13)
// --------------------------------------------------------------------------

/** SPEC.md §13: per-sandbox explicit-checkpoint byte budget. */
export const CHECKPOINT_BUDGET_BYTES_PER_SANDBOX = 512 * MIB;

/**
 * SPEC.md §10.3: "A `WorkspaceCheckpoint` contains only a recoverable
 * representation of `/workspace`. It does not preserve guest memory, running
 * processes, open file descriptors, network connections, or operating-system
 * state."
 *
 * Fields mirror the §8.1 `checkpoints` row minus `operation_id` (internal
 * idempotency bookkeeping, §8.2). `retainedUntil` is `created_at +
 * retentionDays` per §13.
 */
export const WorkspaceCheckpointSchema = z.strictObject({
  checkpointId: CheckpointIdSchema,
  sessionId: SandboxIdSchema,
  /** §10.3: SHA-256 of the committed archive; §8.4 pass 1 re-verifies it. */
  contentDigest: Sha256HexSchema,
  sizeBytes: NonNegativeIntSchema,
  state: CheckpointStateSchema,
  createdAt: EpochMillisSchema,
  retainedUntil: EpochMillisSchema,
});

export type WorkspaceCheckpoint = z.infer<typeof WorkspaceCheckpointSchema>;

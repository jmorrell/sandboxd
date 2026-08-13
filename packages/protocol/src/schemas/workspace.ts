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
// Transfer bounds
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

export const PutWorkspaceRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  archiveSha256: Sha256HexSchema,
  compressedSizeBytes: PositiveIntSchema.max(MAX_COMPRESSED_TRANSFER_BYTES),
  expandedSizeBytes: PositiveIntSchema.max(MAX_EXPANDED_TRANSFER_BYTES),
  gzip: z.boolean(),
});

export type PutWorkspaceRequest = z.infer<typeof PutWorkspaceRequestSchema>;

// --------------------------------------------------------------------------
// WorkspaceRevision
// --------------------------------------------------------------------------

export const WorkspaceRevisionSchema = z.strictObject({
  generation: PositiveIntSchema,
  sizeBytes: ByteSizeSchema.optional(),
  activatedAt: EpochMillisSchema,
});

export type WorkspaceRevision = z.infer<typeof WorkspaceRevisionSchema>;

// --------------------------------------------------------------------------
// WorkspaceCheckpoint
// --------------------------------------------------------------------------

export const CHECKPOINT_BUDGET_BYTES_PER_SANDBOX = 512 * MIB;

export const WorkspaceCheckpointSchema = z.strictObject({
  checkpointId: CheckpointIdSchema,
  sessionId: SandboxIdSchema,
  /** SHA-256 of the committed archive, reverified during recovery. */
  contentDigest: Sha256HexSchema,
  sizeBytes: NonNegativeIntSchema,
  state: CheckpointStateSchema,
  createdAt: EpochMillisSchema,
  retainedUntil: EpochMillisSchema,
});

export type WorkspaceCheckpoint = z.infer<typeof WorkspaceCheckpointSchema>;

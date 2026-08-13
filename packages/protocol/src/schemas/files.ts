import { z } from "zod";

import {
  containsControlCharacter,
  containsNul,
  isWithinWorkspace,
  utf8ByteLength,
} from "../primitives.js";
import { OperationIdSchema } from "../identifiers.js";

/** The maximum payload of one guest-file RPC, in either direction. */
export const MAX_FILE_BYTES = 512 * 1024;
/** Paths are bounded independently of file contents. */
export const FILE_PATH_MAX_BYTES = 1 * 1024;

/**
 * A lexical guest path. The daemon-owned `.sandboxd` tree is deliberately not
 * part of this API: command supervision and workspace generations own it.
 */
export const WorkspaceFilePathSchema = z
  .string()
  .min(1)
  .refine((value) => utf8ByteLength(value) <= FILE_PATH_MAX_BYTES, {
    error: `path must be at most ${FILE_PATH_MAX_BYTES} bytes`,
  })
  .refine((value) => !containsNul(value) && !containsControlCharacter(value), {
    error: "path must not contain control characters",
  })
  .refine((value) => isWithinWorkspace(value), {
    error: "path must be absolute and at or below /workspace",
  })
  .refine((value) => !value.split("/").includes(".sandboxd"), {
    error: ".sandboxd is reserved",
  });

export const FileReadRequestSchema = z.strictObject({
  path: WorkspaceFilePathSchema,
  /** Optional tighter bound; the daemon always applies the 512 KiB cap. */
  maxBytes: z.int().min(1).max(MAX_FILE_BYTES).optional(),
});

export type FileReadRequest = z.infer<typeof FileReadRequestSchema>;

export const FileWriteRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  path: WorkspaceFilePathSchema,
  // Cap'n Web may materialize bytes as Node's Buffer subclass or in another
  // JavaScript realm, where a local `instanceof Uint8Array` is insufficient.
  data: z.custom<Uint8Array>((value) =>
    value instanceof Uint8Array || Object.prototype.toString.call(value) === "[object Uint8Array]",
  ).refine((value) => value.byteLength <= MAX_FILE_BYTES, {
    error: `file data must be at most ${MAX_FILE_BYTES} bytes`,
  }),
});

export type FileWriteRequest = z.infer<typeof FileWriteRequestSchema>;

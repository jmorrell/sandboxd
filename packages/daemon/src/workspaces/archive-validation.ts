/**
 * Bounded validation for workspace tar archives.
 *
 * This is deliberately a parser, rather than a wrapper around `tar(1)`: an
 * uploaded archive is untrusted and must be checked before any extractor is
 * allowed to see it.  The parser only admits regular files and directories.
 * In particular, links and special files are never converted into host or
 * guest filesystem operations.
 */

import { gunzipSync } from "node:zlib";

import {
  MAX_COMPRESSED_TRANSFER_BYTES,
  MAX_EXPANDED_TRANSFER_BYTES,
  MAX_TRANSFER_ENTRIES,
  MAX_TRANSFER_FILE_BYTES,
  MAX_TRANSFER_PATH_BYTES,
  MAX_TRANSFER_PATH_DEPTH,
} from "@sandboxd/protocol";

const BLOCK_BYTES = 512;
const END_BLOCKS = 2;
/** Keep synchronous validation comfortably below Node's practical heap limit. */
export const MAX_IN_MEMORY_TAR_BYTES = 128 * 1024 * 1024;

export const DEFAULT_ARCHIVE_VALIDATION_LIMITS = Object.freeze({
  maxCompressedBytes: MAX_COMPRESSED_TRANSFER_BYTES,
  maxExpandedBytes: MAX_EXPANDED_TRANSFER_BYTES,
  maxEntries: MAX_TRANSFER_ENTRIES,
  maxFileBytes: MAX_TRANSFER_FILE_BYTES,
  maxPathBytes: MAX_TRANSFER_PATH_BYTES,
  maxPathDepth: MAX_TRANSFER_PATH_DEPTH,
  maxDecodedArchiveBytes: MAX_IN_MEMORY_TAR_BYTES,
});

export interface ArchiveValidationLimits {
  readonly maxCompressedBytes?: number;
  readonly maxExpandedBytes?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
  readonly maxPathBytes?: number;
  readonly maxPathDepth?: number;
  /** Independent cap on the complete decoded tar representation. */
  readonly maxDecodedArchiveBytes?: number;
}

export interface ValidateArchiveOptions {
  readonly limits?: ArchiveValidationLimits;
  /** If set, require the archive's detected format to match this value. */
  readonly gzip?: boolean;
}

export type WorkspaceArchiveEntryKind = "file" | "directory";

export interface WorkspaceArchiveEntry {
  readonly path: string;
  readonly kind: WorkspaceArchiveEntryKind;
  readonly sizeBytes: number;
}

export interface WorkspaceArchiveSummary {
  readonly gzip: boolean;
  readonly compressedBytes: number;
  /** Sum of regular-file payloads, excluding tar headers and padding. */
  readonly expandedBytes: number;
  readonly entries: readonly WorkspaceArchiveEntry[];
}

export type ArchiveValidationReason =
  | "invalid-input"
  | "compressed-size"
  | "expanded-size"
  | "entry-count"
  | "file-size"
  | "path-length"
  | "path-depth"
  | "absolute-path"
  | "parent-traversal"
  | "reserved-path"
  | "duplicate-path"
  | "path-conflict"
  | "nul-byte"
  | "unsafe-entry-type"
  | "malformed-archive"
  | "unsupported-format";

/** A stable, member-name-free error suitable for mapping at the RPC edge. */
export class ArchiveValidationError extends Error {
  readonly reason: ArchiveValidationReason;

  constructor(reason: ArchiveValidationReason) {
    super(`workspace archive validation failed: ${reason}`);
    this.name = "ArchiveValidationError";
    this.reason = reason;
  }
}

interface ResolvedLimits {
  readonly maxCompressedBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxPathBytes: number;
  readonly maxPathDepth: number;
  readonly maxDecodedArchiveBytes: number;
}

function fail(reason: ArchiveValidationReason): never {
  throw new ArchiveValidationError(reason);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) fail("invalid-input");
  return resolved;
}

function resolveLimits(input: ArchiveValidationLimits | undefined): ResolvedLimits {
  return {
    maxCompressedBytes: positiveLimit(input?.maxCompressedBytes, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxCompressedBytes),
    maxExpandedBytes: positiveLimit(input?.maxExpandedBytes, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxExpandedBytes),
    maxEntries: positiveLimit(input?.maxEntries, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxEntries),
    maxFileBytes: positiveLimit(input?.maxFileBytes, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxFileBytes),
    maxPathBytes: positiveLimit(input?.maxPathBytes, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxPathBytes),
    maxPathDepth: positiveLimit(input?.maxPathDepth, DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxPathDepth),
    maxDecodedArchiveBytes: positiveLimit(
      input?.maxDecodedArchiveBytes,
      DEFAULT_ARCHIVE_VALIDATION_LIMITS.maxDecodedArchiveBytes,
    ),
  };
}

function isGzip(data: Uint8Array): boolean {
  return data.byteLength >= 2 && data[0] === 0x1f && data[1] === 0x8b;
}

/** Decode a tar string field, rejecting non-zero bytes after its terminator. */
function field(data: Uint8Array, offset: number, length: number): Uint8Array {
  const value = data.subarray(offset, offset + length);
  const nul = value.indexOf(0);
  if (nul < 0) return value;
  for (let i = nul + 1; i < value.length; i += 1) {
    if (value[i] !== 0) fail("nul-byte");
  }
  return value.subarray(0, nul);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function text(value: Uint8Array): string {
  try {
    return UTF8.decode(value);
  } catch {
    fail("malformed-archive");
  }
}

function octal(data: Uint8Array, offset: number, length: number): number {
  const value = data.subarray(offset, offset + length);
  let start = 0;
  while (start < value.length && (value[start] === 0 || value[start] === 0x20)) start += 1;
  let end = value.length;
  while (end > start && (value[end - 1] === 0 || value[end - 1] === 0x20)) end -= 1;
  if (start === end) return 0;
  let result = 0;
  for (let i = start; i < end; i += 1) {
    const digit = value[i]! - 0x30;
    if (digit < 0 || digit > 7) fail("malformed-archive");
    result = result * 8 + digit;
    if (!Number.isSafeInteger(result)) fail("malformed-archive");
  }
  return result;
}

function checksum(header: Uint8Array): void {
  const declared = octal(header, 148, 8);
  let actual = 0;
  for (let i = 0; i < header.length; i += 1) {
    actual += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (declared !== actual) fail("malformed-archive");
}

function validatePath(path: string, limits: ResolvedLimits): readonly string[] {
  if (path.length === 0 || path.includes("\0")) fail(path.includes("\0") ? "nul-byte" : "malformed-archive");
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/u.test(path)) fail("absolute-path");
  // Tar paths are POSIX paths. Rejecting backslashes avoids a validator and
  // extractor disagreeing if this archive is ever handled off Linux.
  if (path.includes("\\")) fail("unsupported-format");
  const raw = path.endsWith("/") ? path.slice(0, -1) : path;
  const parts = raw.split("/");
  while (parts[0] === ".") parts.shift();
  let depth = 0;
  for (const part of parts) {
    if (part === "..") fail("parent-traversal");
    if (part === "" || part === ".") fail("malformed-archive");
    depth += 1;
  }
  if (parts.length > 0 && parts[0] === ".sandboxd") fail("reserved-path");
  if (Buffer.byteLength(path, "utf8") > limits.maxPathBytes) fail("path-length");
  if (depth > limits.maxPathDepth) fail("path-depth");
  return parts;
}

function padded(size: number): number {
  const result = Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;
  if (!Number.isSafeInteger(result)) fail("malformed-archive");
  return result;
}

/** Validate an in-memory tar or tar.gz workspace archive. */
export function validateWorkspaceArchive(
  archive: Uint8Array,
  options: ValidateArchiveOptions = {},
): WorkspaceArchiveSummary {
  if (!(archive instanceof Uint8Array)) fail("invalid-input");
  const limits = resolveLimits(options.limits);
  const compressedBytes = archive.byteLength;
  if (compressedBytes > limits.maxCompressedBytes) fail("compressed-size");
  const gzip = isGzip(archive);
  if (options.gzip !== undefined && options.gzip !== gzip) fail("unsupported-format");

  let tar: Uint8Array;
  if (gzip) {
    try {
      tar = gunzipSync(archive, { maxOutputLength: limits.maxDecodedArchiveBytes });
    } catch (error) {
      fail(
        error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE"
          ? "expanded-size"
          : "malformed-archive",
      );
    }
  } else {
    tar = archive;
  }
  if (tar.byteLength > limits.maxDecodedArchiveBytes) fail("expanded-size");

  let offset = 0;
  let endBlocks = 0;
  let headerCount = 0;
  let expandedBytes = 0;
  const entries: WorkspaceArchiveEntry[] = [];
  const entryKinds = new Map<string, WorkspaceArchiveEntryKind>();
  const entryParents = new Set<string>();

  while (offset + BLOCK_BYTES <= tar.byteLength) {
    const header = tar.subarray(offset, offset + BLOCK_BYTES);
    let allZero = true;
    for (const byte of header) {
      if (byte !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      endBlocks += 1;
      offset += BLOCK_BYTES;
      continue;
    }
    if (endBlocks > 0) fail("malformed-archive");

    headerCount += 1;
    if (headerCount > limits.maxEntries) fail("entry-count");
    checksum(header);

    const name = text(field(header, 0, 100));
    const prefix = text(field(header, 345, 155));
    const magic = text(field(header, 257, 6));
    const version = text(field(header, 263, 2));
    if (magic !== "ustar" || version !== "00") fail("unsupported-format");
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);
    const size = octal(header, 124, 12);
    const dataStart = offset + BLOCK_BYTES;
    const dataEnd = dataStart + padded(size);
    if (dataEnd < dataStart || dataEnd > tar.byteLength) fail("malformed-archive");

    // Extended metadata can override paths, types, and sizes. The first PoC
    // accepts the portable ustar subset instead of trying to duplicate every
    // extractor's PAX/GNU interpretation.
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      fail("unsupported-format");
    }
    if (["1", "2", "3", "4", "6"].includes(type)) fail("unsafe-entry-type");
    if (type !== "0" && type !== "5") fail("unsafe-entry-type");

    const plainPath = prefix.length === 0 ? name : name.length === 0 ? prefix : `${prefix}/${name}`;
    const parts = validatePath(plainPath, limits);
    const canonicalPath = parts.join("/");
    // `tar -C tree .` emits a harmless root directory header. It does not
    // name a workspace member and is ignored after its type/size are checked.
    if (canonicalPath.length === 0) {
      if (type !== "5" || size !== 0) fail("malformed-archive");
      offset = dataEnd;
      continue;
    }
    if (entryKinds.has(canonicalPath)) fail("duplicate-path");
    let parent = parts[0]!;
    for (let i = 1; i < parts.length; i += 1) {
      if (entryKinds.get(parent) === "file") fail("path-conflict");
      entryParents.add(parent);
      parent += `/${parts[i]!}`;
    }
    if (type === "0" && entryParents.has(canonicalPath)) fail("path-conflict");

    if (type === "5") {
      if (size !== 0) fail("malformed-archive");
      entries.push({ path: plainPath, kind: "directory", sizeBytes: 0 });
    } else {
      if (size > limits.maxFileBytes) fail("file-size");
      expandedBytes += size;
      if (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maxExpandedBytes) fail("expanded-size");
      entries.push({ path: plainPath, kind: "file", sizeBytes: size });
    }
    entryKinds.set(canonicalPath, type === "5" ? "directory" : "file");
    offset = dataEnd;
  }

  if (offset !== tar.byteLength || endBlocks < END_BLOCKS) fail("malformed-archive");
  return Object.freeze({
    gzip,
    compressedBytes,
    expandedBytes,
    entries: Object.freeze(entries),
  });
}

export function validateTarArchive(
  archive: Uint8Array,
  options: Omit<ValidateArchiveOptions, "gzip"> = {},
): WorkspaceArchiveSummary {
  return validateWorkspaceArchive(archive, { ...options, gzip: false });
}

export function validateTarGzipArchive(
  archive: Uint8Array,
  options: Omit<ValidateArchiveOptions, "gzip"> = {},
): WorkspaceArchiveSummary {
  return validateWorkspaceArchive(archive, { ...options, gzip: true });
}

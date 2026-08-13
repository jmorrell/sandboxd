import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  MAX_COMPRESSED_TRANSFER_BYTES,
  MAX_EXPANDED_TRANSFER_BYTES,
  MAX_TRANSFER_ENTRIES,
  MAX_TRANSFER_FILE_BYTES,
  MAX_TRANSFER_PATH_BYTES,
  MAX_TRANSFER_PATH_DEPTH,
} from "@sandboxd/protocol";

const BLOCK = 512;
const EXCLUDED = new Set([".sandboxd", "node_modules"]);
const SANDBOXD_GIT_EXCLUDE = ".sandboxd/";

export interface WorkspaceArchive {
  readonly archive: Uint8Array;
  readonly archiveSha256: string;
  readonly compressedSizeBytes: number;
  readonly expandedSizeBytes: number;
}

/** Build the portable ustar subset accepted by sandboxd's archive validator. */
export function buildWorkspaceArchive(root: string): WorkspaceArchive {
  const gitMetadata = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (gitMetadata?.isFile()) {
    throw new Error(
      "linked Git worktrees are not yet supported; run OpenCode from the repository's primary checkout",
    );
  }
  const blocks: Uint8Array[] = [];
  let expandedSizeBytes = 0;
  let entries = 0;

  const add = (relativePath: string, absolutePath: string): void => {
    const stat = lstatSync(absolutePath);
    const parts = relativePath.split("/");
    if (parts.some((part) => EXCLUDED.has(part))) return;
    if (new TextEncoder().encode(relativePath).byteLength > MAX_TRANSFER_PATH_BYTES || parts.length > MAX_TRANSFER_PATH_DEPTH) {
      throw new Error("workspace archive path exceeds portable limits");
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) return;
    entries += 1;
    if (entries > MAX_TRANSFER_ENTRIES) throw new Error("workspace archive has too many entries");
    if (stat.isDirectory()) {
      blocks.push(header(`${relativePath}/`, 0, stat.mode & 0o777, "5"));
      for (const name of readdirSync(absolutePath).sort()) add(`${relativePath}/${name}`, join(absolutePath, name));
      return;
    }
    let data: Uint8Array = new Uint8Array(readFileSync(absolutePath));
    if (relativePath === ".git/info/exclude") data = withSandboxdGitExclude(data);
    if (data.byteLength > MAX_TRANSFER_FILE_BYTES) throw new Error("workspace file exceeds portable limits");
    expandedSizeBytes += data.byteLength;
    if (expandedSizeBytes > MAX_EXPANDED_TRANSFER_BYTES) throw new Error("workspace archive exceeds expanded limit");
    blocks.push(header(relativePath, data.byteLength, stat.mode & 0o777, "0"));
    blocks.push(data);
    const padding = (BLOCK - (data.byteLength % BLOCK)) % BLOCK;
    if (padding > 0) blocks.push(new Uint8Array(padding));
  };

  for (const name of readdirSync(root).sort()) add(name, join(root, name));
  if (gitMetadata?.isDirectory() && !existsSync(join(root, ".git", "info", "exclude"))) {
    const infoPath = join(root, ".git", "info");
    if (!existsSync(infoPath)) {
      entries += 1;
      if (entries > MAX_TRANSFER_ENTRIES) throw new Error("workspace archive has too many entries");
      blocks.push(header(".git/info/", 0, 0o755, "5"));
    }
    const data = new TextEncoder().encode(`${SANDBOXD_GIT_EXCLUDE}\n`);
    entries += 1;
    expandedSizeBytes += data.byteLength;
    if (entries > MAX_TRANSFER_ENTRIES) throw new Error("workspace archive has too many entries");
    blocks.push(header(".git/info/exclude", data.byteLength, 0o644, "0"), data);
    const padding = (BLOCK - (data.byteLength % BLOCK)) % BLOCK;
    if (padding > 0) blocks.push(new Uint8Array(padding));
  }
  blocks.push(new Uint8Array(BLOCK * 2));
  const tar = concat(blocks);
  const archive = new Uint8Array(gzipSync(tar));
  if (archive.byteLength > MAX_COMPRESSED_TRANSFER_BYTES) throw new Error("workspace archive exceeds compressed limit");
  return {
    archive,
    archiveSha256: createHash("sha256").update(archive).digest("hex"),
    compressedSizeBytes: archive.byteLength,
    expandedSizeBytes,
  };
}

function withSandboxdGitExclude(data: Uint8Array): Uint8Array {
  const current = new TextDecoder().decode(data);
  if (current.split(/\r?\n/u).includes(SANDBOXD_GIT_EXCLUDE)) return data;
  const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  return new TextEncoder().encode(`${current}${separator}${SANDBOXD_GIT_EXCLUDE}\n`);
}

function header(path: string, size: number, mode: number, type: "0" | "5"): Uint8Array {
  const bytes = new Uint8Array(BLOCK);
  const encodedPath = new TextEncoder().encode(path);
  let name = path;
  let prefix = "";
  if (encodedPath.byteLength > 100) {
    const split = ustarSplit(path);
    if (split === undefined) throw new Error("workspace path is too long for portable ustar");
    ({ name, prefix } = split);
  }
  put(bytes, 0, 100, name);
  putOctal(bytes, 100, 8, mode || (type === "5" ? 0o755 : 0o644));
  putOctal(bytes, 108, 8, 0);
  putOctal(bytes, 116, 8, 0);
  putOctal(bytes, 124, 12, size);
  putOctal(bytes, 136, 12, 0);
  bytes.fill(0x20, 148, 156);
  bytes[156] = type.charCodeAt(0);
  put(bytes, 257, 6, "ustar\0");
  put(bytes, 263, 2, "00");
  put(bytes, 345, 155, prefix);
  let checksum = 0;
  for (const byte of bytes) checksum += byte;
  putOctal(bytes, 148, 8, checksum);
  bytes[155] = 0x20;
  return bytes;
}

function ustarSplit(value: string): { readonly name: string; readonly prefix: string } | undefined {
  let slash = value.indexOf("/");
  while (slash >= 0) {
    const prefix = value.slice(0, slash);
    const name = value.slice(slash + 1);
    if (byteLength(prefix) <= 155 && byteLength(name) <= 100) return { name, prefix };
    slash = value.indexOf("/", slash + 1);
  }
  return undefined;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function put(bytes: Uint8Array, offset: number, width: number, value: string): void {
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength > width) throw new Error("workspace path is too long for portable ustar");
  bytes.set(encoded, offset);
}

function putOctal(bytes: Uint8Array, offset: number, width: number, value: number): void {
  const text = value.toString(8).padStart(width - 1, "0");
  if (text.length >= width) throw new Error("workspace archive numeric field overflow");
  bytes.set(new TextEncoder().encode(`${text}\0`), offset);
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

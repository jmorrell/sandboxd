import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  ArchiveValidationError,
  validateWorkspaceArchive,
  type ArchiveValidationReason,
} from "../src/workspaces/archive-validation.js";

interface TarEntry {
  readonly path: string;
  readonly type?: string;
  readonly data?: string;
}

function writeText(target: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = new TextEncoder().encode(value);
  target.set(bytes.subarray(0, length), offset);
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  writeText(target, offset, length, value.toString(8).padStart(length - 1, "0") + "\0");
}

function tar(entries: readonly TarEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const data = new TextEncoder().encode(entry.data ?? "");
    const header = new Uint8Array(512);
    writeText(header, 0, 100, entry.path);
    writeOctal(header, 100, 8, 0o600);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.byteLength);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    writeText(header, 257, 6, "ustar\0");
    writeText(header, 263, 2, "00");
    const sum = header.reduce((total, byte) => total + byte, 0);
    writeText(header, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
    const padded = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
    padded.set(data);
    chunks.push(header, padded);
  }
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((size, chunk) => size + chunk.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function expectReason(run: () => unknown, reason: ArchiveValidationReason): void {
  try {
    run();
    throw new Error("expected validation to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveValidationError);
    expect((error as ArchiveValidationError).reason).toBe(reason);
    expect((error as Error).message).not.toContain("secret-name");
  }
}

describe("workspace archive validation", () => {
  it("accepts the narrow ustar file/directory subset", () => {
    const archive = tar([
      { path: "src/", type: "5" },
      { path: "src/index.ts", data: "hello" },
    ]);
    expect(validateWorkspaceArchive(archive)).toMatchObject({
      gzip: false,
      compressedBytes: archive.byteLength,
      expandedBytes: 5,
      entries: [
        { path: "src/", kind: "directory", sizeBytes: 0 },
        { path: "src/index.ts", kind: "file", sizeBytes: 5 },
      ],
    });
  });

  it("accepts gzip and enforces the declared format", () => {
    const archive = gzipSync(tar([{ path: "file", data: "value" }]));
    expect(validateWorkspaceArchive(archive, { gzip: true }).gzip).toBe(true);
    expectReason(() => validateWorkspaceArchive(archive, { gzip: false }), "unsupported-format");
  });

  it("rejects malformed gzip separately from a decoded-size overflow", () => {
    expectReason(
      () => validateWorkspaceArchive(Uint8Array.of(0x1f, 0x8b, 0, 0), { gzip: true }),
      "malformed-archive",
    );
    const archive = gzipSync(tar([{ path: "file", data: "value" }]));
    expectReason(
      () => validateWorkspaceArchive(archive, { limits: { maxDecodedArchiveBytes: 1024 } }),
      "expanded-size",
    );
  });

  it("rejects bad checksums, truncation, and non-zero trailing records", () => {
    const badChecksum = tar([{ path: "file" }]);
    badChecksum[0] = badChecksum[0]! ^ 1;
    expectReason(() => validateWorkspaceArchive(badChecksum), "malformed-archive");

    const truncated = tar([{ path: "file" }]).subarray(0, 512);
    expectReason(() => validateWorkspaceArchive(truncated), "malformed-archive");

    const trailing = tar([{ path: "file" }]);
    trailing[trailing.length - 1] = 1;
    expectReason(() => validateWorkspaceArchive(trailing), "malformed-archive");
  });

  it.each(["1", "2", "3", "4", "6"])("rejects unsafe tar entry type %s", (type) => {
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "secret-name", type }])),
      "unsafe-entry-type",
    );
  });

  it.each(["x", "g", "L", "K"])("rejects extended tar entry type %s", (type) => {
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "secret-name", type }])),
      "unsupported-format",
    );
  });

  it("rejects non-ustar headers", () => {
    const archive = tar([{ path: "secret-name" }]);
    archive.fill(0, 257, 265);
    archive.fill(0x20, 148, 156);
    const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    writeText(archive, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
    expectReason(() => validateWorkspaceArchive(archive), "unsupported-format");
  });

  it.each([
    ["/secret-name", "absolute-path"],
    ["C:/secret-name", "absolute-path"],
    ["../secret-name", "parent-traversal"],
    ["safe/../../secret-name", "parent-traversal"],
    ["safe\\secret-name", "unsupported-format"],
  ] as const)("rejects unsafe path %s", (path, reason) => {
    expectReason(() => validateWorkspaceArchive(tar([{ path }])), reason);
  });

  it.each([".sandboxd", ".sandboxd/", ".sandboxd/jobs/state.json"])(
    "rejects the daemon-owned top-level path %s",
    (path) => {
      expectReason(() => validateWorkspaceArchive(tar([{ path }])), "reserved-path");
    },
  );

  it("rejects ambiguous and conflicting archive trees", () => {
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "same" }, { path: "same" }])),
      "duplicate-path",
    );
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "parent" }, { path: "parent/child" }])),
      "path-conflict",
    );
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "parent/child" }, { path: "parent" }])),
      "path-conflict",
    );
  });

  it("normalizes the conventional leading ./ without bypassing reservation", () => {
    expect(validateWorkspaceArchive(tar([{ path: "./", type: "5" }, { path: "./safe" }])).entries)
      .toEqual([{ path: "./safe", kind: "file", sizeBytes: 0 }]);
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "./.sandboxd/jobs/state.json" }])),
      "reserved-path",
    );
  });

  it.each(["safe/./file"])("rejects non-canonical path %s", (path) => {
    expectReason(() => validateWorkspaceArchive(tar([{ path }])), "malformed-archive");
  });

  it("rejects NUL-smuggled names", () => {
    const archive = tar([{ path: "safe" }]);
    archive.set(new TextEncoder().encode("secret-name"), 5);
    // Repair the checksum so validation reaches the name field.
    archive.fill(0x20, 148, 156);
    const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    writeText(archive, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
    expectReason(() => validateWorkspaceArchive(archive), "nul-byte");
  });

  it("enforces byte, entry, file, path, and depth limits", () => {
    const one = tar([{ path: "a/b", data: "12345" }]);
    expectReason(
      () => validateWorkspaceArchive(one, { limits: { maxCompressedBytes: one.byteLength - 1 } }),
      "compressed-size",
    );
    expectReason(
      () => validateWorkspaceArchive(one, { limits: { maxEntries: 1, maxFileBytes: 4 } }),
      "file-size",
    );
    expectReason(
      () => validateWorkspaceArchive(one, { limits: { maxExpandedBytes: 4 } }),
      "expanded-size",
    );
    expectReason(
      () => validateWorkspaceArchive(one, { limits: { maxPathBytes: 2 } }),
      "path-length",
    );
    expectReason(
      () => validateWorkspaceArchive(one, { limits: { maxPathDepth: 1 } }),
      "path-depth",
    );
    expectReason(
      () => validateWorkspaceArchive(tar([{ path: "a" }, { path: "b" }]), { limits: { maxEntries: 1 } }),
      "entry-count",
    );
  });
});

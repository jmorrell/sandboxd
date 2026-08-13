import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { validateTarGzipArchive } from "@sandboxd/daemon";
import { buildWorkspaceArchive } from "../src/workspace-archive.js";

describe("OpenCode workspace archive", () => {
  it("produces validator-compatible metadata and excludes unsafe project trees", () => {
    const root = mkdtempSync(join(tmpdir(), "sandboxd-opencode-archive-"));
    try {
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".git", "info"));
      mkdirSync(join(root, "node_modules"));
      mkdirSync(join(root, ".sandboxd"));
      writeFileSync(join(root, "src", "main.ts"), "export {}\n");
      writeFileSync(join(root, ".git", "config"), "secret");
      writeFileSync(join(root, ".git", "info", "exclude"), "*.local\n");
      writeFileSync(join(root, "node_modules", "ignored"), "ignored");
      symlinkSync("src/main.ts", join(root, "linked.ts"));

      const result = buildWorkspaceArchive(root);
      const summary = validateTarGzipArchive(result.archive);
      expect(result.compressedSizeBytes).toBe(result.archive.byteLength);
      expect(result.expandedSizeBytes).toBe(Buffer.byteLength("secret*.local\n.sandboxd/\nexport {}\n"));
      expect(summary.entries.map((entry) => entry.path)).toEqual([
        ".git/",
        ".git/config",
        ".git/info/",
        ".git/info/exclude",
        "src/",
        "src/main.ts",
      ]);
      expect(summary.expandedBytes).toBe(result.expandedSizeBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects linked Git worktrees whose metadata points outside the checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "sandboxd-opencode-linked-worktree-"));
    try {
      writeFileSync(join(root, ".git"), "gitdir: /host-only/path\n");
      expect(() => buildWorkspaceArchive(root)).toThrow("linked Git worktrees are not yet supported");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the ustar prefix field for long nested paths", () => {
    const root = mkdtempSync(join(tmpdir(), "sandboxd-opencode-long-path-"));
    try {
      const first = "a".repeat(70);
      const second = "b".repeat(50);
      mkdirSync(join(root, first, second), { recursive: true });
      writeFileSync(join(root, first, second, "file.txt"), "long path\n");

      const summary = validateTarGzipArchive(buildWorkspaceArchive(root).archive);
      expect(summary.entries.at(-1)?.path).toBe(`${first}/${second}/file.txt`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

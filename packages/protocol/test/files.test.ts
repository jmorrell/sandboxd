import { describe, expect, it } from "vitest";

import { FileReadRequestSchema, FileWriteRequestSchema, MAX_FILE_BYTES, WorkspaceFilePathSchema } from "@sandboxd/protocol";

describe("portable file schemas", () => {
  it("accepts bounded workspace files and rejects reserved/escaping paths", () => {
    expect(WorkspaceFilePathSchema.safeParse("/workspace/src/main.ts").success).toBe(true);
    for (const path of ["relative", "/workspace/../etc/passwd", "/workspace/.sandboxd/jobs/state.json", "/workspace/a\u0000b"]) {
      expect(WorkspaceFilePathSchema.safeParse(path).success).toBe(false);
    }
  });

  it("keeps payloads below the RPC message limit", () => {
    expect(MAX_FILE_BYTES).toBe(512 * 1024);
    expect(FileReadRequestSchema.safeParse({ path: "/workspace/a", maxBytes: MAX_FILE_BYTES }).success).toBe(true);
    expect(FileWriteRequestSchema.safeParse({ operationId: "write-1", path: "/workspace/a", data: new Uint8Array(MAX_FILE_BYTES + 1) }).success).toBe(false);
  });
});

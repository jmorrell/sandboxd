import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import type { PutWorkspaceRequest } from "@sandboxd/protocol";

import { WorkspaceService } from "../src/workspaces/service.js";
import { checkpointFilePath } from "../src/checkpoints/paths.js";
import { crashLabel, OPERATION_CRASH_POINTS } from "../src/operations/envelope.js";
import { createRpcHarness, type RpcHarness } from "./rpc-harness.js";
import {
  OWNER,
  createLifecycleHarness,
  createRequest,
  type LifecycleHarness,
} from "./lifecycle-harness.js";

interface TarEntry { readonly path: string; readonly data?: string; readonly type?: string }

function text(target: Uint8Array, offset: number, length: number, value: string): void {
  target.set(new TextEncoder().encode(value).subarray(0, length), offset);
}

function octal(target: Uint8Array, offset: number, length: number, value: number): void {
  text(target, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

function tar(entries: readonly TarEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const data = new TextEncoder().encode(entry.data ?? "");
    const header = new Uint8Array(512);
    text(header, 0, 100, entry.path);
    octal(header, 100, 8, entry.type === "5" ? 0o700 : 0o600);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, data.byteLength);
    octal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    text(header, 257, 6, "ustar\0");
    text(header, 263, 2, "00");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    text(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
    const payload = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
    payload.set(data);
    chunks.push(header, payload);
  }
  chunks.push(new Uint8Array(1024));
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
}

function request(operationId: string, archive: Uint8Array, expandedSizeBytes: number): PutWorkspaceRequest {
  return {
    operationId,
    archiveSha256: createHash("sha256").update(archive).digest("hex"),
    compressedSizeBytes: archive.byteLength,
    expandedSizeBytes,
    gzip: true,
  };
}

describe("workspace generations", () => {
  let harness: LifecycleHarness | undefined;
  afterEach(() => harness?.dispose());

  it("atomically activates uploads, preserves .sandboxd, exports, and replays", async () => {
    harness = createLifecycleHarness();
    const created = await harness.service.create(OWNER, createRequest("op-create"));
    const service = new WorkspaceService({
      journal: harness.journal,
      clock: harness.clock,
      backend: harness.backend,
      mutex: harness.mutex,
      faults: harness.faults,
    });
    const context = { ownerId: OWNER, sessionId: created.sessionId, fencingGeneration: 1 };
    const machine = harness.journal.db.prepare(
      `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
    ).get(created.sessionId) as { machine_name: string };
    const prefix = harness.backend.guestPathPrefix(machine.machine_name)!;
    writeFileSync(`${prefix}/workspace/.sandboxd/marker`, "runtime");

    const first = gzipSync(tar([{ path: "src/", type: "5" }, { path: "src/a.txt", data: "one" }]));
    const firstRequest = request("op-put-1", first, 3);
    expect(await service.putWorkspace(context, firstRequest, stream(first))).toMatchObject({ generation: 1 });
    expect(readFileSync(`${prefix}/workspace/src/a.txt`, "utf8")).toBe("one");
    expect(readFileSync(`${prefix}/workspace/.sandboxd/marker`, "utf8")).toBe("runtime");

    const replay = await service.putWorkspace(context, firstRequest, stream(first));
    expect(replay.generation).toBe(1);

    const second = gzipSync(tar([{ path: "b.txt", data: "two" }]));
    expect(await service.putWorkspace(context, request("op-put-2", second, 3), stream(second)))
      .toMatchObject({ generation: 2 });
    expect(() => readFileSync(`${prefix}/workspace/src/a.txt`)).toThrow();
    expect(readFileSync(`${prefix}/workspace/b.txt`, "utf8")).toBe("two");

    const downloaded = await service.getWorkspace(context);
    const bytes = (await downloaded.getReader().read()).value!;
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(new TextDecoder().decode(bytes)).not.toContain("runtime");

    const checkpoint = await service.checkpointWorkspace(context, "op-checkpoint");
    expect(checkpoint).toMatchObject({ sessionId: created.sessionId, state: "committed" });
    const third = gzipSync(tar([{ path: "c.txt", data: "three" }]));
    await service.putWorkspace(context, request("op-put-3", third, 5), stream(third));
    expect(readFileSync(`${prefix}/workspace/c.txt`, "utf8")).toBe("three");
    expect(await service.restoreWorkspaceCheckpoint(
      context, "op-restore", checkpoint.checkpointId,
    )).toMatchObject({ generation: 4 });
    expect(readFileSync(`${prefix}/workspace/b.txt`, "utf8")).toBe("two");
    expect(() => readFileSync(`${prefix}/workspace/c.txt`)).toThrow();
  });

  it("rejects .sandboxd before changing the active generation", async () => {
    harness = createLifecycleHarness();
    const created = await harness.service.create(OWNER, createRequest("op-create"));
    const service = new WorkspaceService({
      journal: harness.journal, clock: harness.clock, backend: harness.backend, mutex: harness.mutex,
    });
    const archive = gzipSync(tar([{ path: ".sandboxd/owned", data: "bad" }]));
    await expect(service.putWorkspace(
      { ownerId: OWNER, sessionId: created.sessionId, fencingGeneration: 1 },
      request("op-put", archive, 3),
      stream(archive),
    )).rejects.toMatchObject({ wire: { code: "invalid-argument" } });
    expect((await harness.service.inspect(created.sessionId)).workspaceGeneration).toBe(0);
  });

  it("recovery re-points an interrupted import to the journaled generation", async () => {
    harness = createLifecycleHarness();
    const created = await harness.service.create(OWNER, createRequest("op-create"));
    const service = new WorkspaceService({
      journal: harness.journal, clock: harness.clock, backend: harness.backend,
      mutex: harness.mutex, faults: harness.faults,
    });
    const context = { ownerId: OWNER, sessionId: created.sessionId, fencingGeneration: 1 };
    const first = gzipSync(tar([{ path: "version.txt", data: "one" }]));
    await service.putWorkspace(context, request("op-put-1", first, 3), stream(first));

    harness.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterEffect, "put-workspace"));
    const second = gzipSync(tar([{ path: "version.txt", data: "two" }]));
    await expect(service.putWorkspace(
      context, request("op-put-2", second, 3), stream(second),
    )).rejects.toBeDefined();

    harness = harness.restart();
    await harness.reconcile();
    const machine = harness.journal.db.prepare(
      `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
    ).get(created.sessionId) as { machine_name: string };
    const prefix = harness.backend.guestPathPrefix(machine.machine_name)!;
    expect(readFileSync(`${prefix}/workspace/version.txt`, "utf8")).toBe("one");
    expect((await harness.service.inspect(created.sessionId)).workspaceGeneration).toBe(1);
  });
});

describe("safe destruction checkpoint", () => {
  let rpc: RpcHarness | undefined;
  afterEach(async () => rpc?.dispose());

  it("checkpoints by default before deleting the machine", async () => {
    rpc = await createRpcHarness();
    const created = await rpc.daemon.service.create(OWNER, createRequest("op-create"));
    const row = rpc.daemon.journal.db.prepare(
      `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
    ).get(created.sessionId) as { machine_name: string };
    const prefix = rpc.daemon.backend.guestPathPrefix(row.machine_name)!;
    writeFileSync(`${prefix}/workspace/uncommitted.txt`, "keep me");

    const result = await rpc.daemon.service.destroy({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
    });
    expect(result.finalCheckpoint).toEqual(expect.any(String));
    expect(existsSync(checkpointFilePath(
      rpc.stateRoot, created.sessionId, result.finalCheckpoint as string,
    ))).toBe(true);
    expect(await rpc.daemon.backend.probeMachine(row.machine_name)).toBe("missing");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { asSandboxdError } from "@sandboxd/client";
import type { SandboxRow } from "../src/sandboxes/rows.js";
import type { RpcHarness } from "./rpc-harness.js";
import { createRpcHarness, createRequest } from "./rpc-harness.js";

let h: RpcHarness;
afterEach(async () => { await h?.dispose(); });

async function expectCode(work: Promise<unknown>, code: string): Promise<void> {
  try {
    await work;
  } catch (error) {
    expect(asSandboxdError(error)?.code).toBe(code);
    return;
  }
  throw new Error(`expected sandboxd error ${code}`);
}

describe("portable session file operations", () => {
  it("round-trips a file and rejects reserved paths", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const control = await connection.authenticate(h.grant);
    const created = await control.create(createRequest("file-create"));
    const write = { operationId: "file-write", path: "/workspace/hello.txt", data: new TextEncoder().encode("hello") };
    await created.session.writeFile(write);
    await created.session.writeFile(write);
    expect(new TextDecoder().decode(await created.session.readFile({ path: "/workspace/hello.txt" }))).toBe("hello");
    await expectCode(
      created.session.writeFile({ ...write, data: new TextEncoder().encode("different") }),
      "operation-conflict",
    );
    await expectCode(
      created.session.readFile({ path: "/workspace/.sandboxd/jobs/state.json" }),
      "invalid-argument",
    );
  });

  it("rejects oversized reads before the bounded backend read returns bytes", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const control = await connection.authenticate(h.grant);
    const created = await control.create(createRequest("large-create"));
    const row = h.daemon.journal.queryOne<SandboxRow>(
      `SELECT * FROM sandboxes WHERE session_id = ?`,
      created.info.sessionId,
    );
    if (row === undefined) throw new Error("sandbox row missing");
    await h.daemon.backend.machineHandle(row.machine_name)
      .writeFile("/workspace/large.bin", new Uint8Array(513 * 1024));

    await expectCode(
      created.session.readFile({ path: "/workspace/large.bin" }),
      "limit-exceeded",
    );
  });

  it("rejects a symlink that escapes the fake guest filesystem", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const control = await connection.authenticate(h.grant);
    const created = await control.create(createRequest("escape-create"));
    const row = h.daemon.journal.queryOne<SandboxRow>(
      `SELECT * FROM sandboxes WHERE session_id = ?`,
      created.info.sessionId,
    );
    if (row === undefined) throw new Error("sandbox row missing");
    const prefix = h.daemon.backend.guestPathPrefix(row.machine_name);
    if (prefix === null) throw new Error("fake backend did not expose its test root");
    symlinkSync("/etc", join(prefix, "workspace", "escape"));

    await expectCode(
      created.session.readFile({ path: "/workspace/escape/passwd" }),
      "invalid-argument",
    );
  });
});

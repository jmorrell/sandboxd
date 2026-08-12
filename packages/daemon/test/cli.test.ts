/**
 * The `sbx` test CLI and the `sandboxd-admin` dev tool. SPEC.md §5, §8.7, §12.
 */

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "@sandboxd/client/cli";

import { runAdmin } from "../src/admin.js";
import type { RpcHarness } from "./rpc-harness.js";
import { createRpcHarness } from "./rpc-harness.js";

let h: RpcHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

function env(harness: RpcHarness): NodeJS.ProcessEnv {
  return { SANDBOXD_STATE_ROOT: harness.stateRoot, SANDBOXD_GRANT: harness.grant };
}

function cli(harness: RpcHarness, args: readonly string[]) {
  return runCli(["--socket", harness.socketPath, ...args], env(harness));
}

describe("sbx (§5)", () => {
  it("prints usage with no command", async () => {
    const result = await runCli([]);
    expect(result.ok).toBe(true);
    expect(String(result.output)).toContain("sbx <command>");
  });

  it("creates, inspects, stops, starts and destroys a sandbox", async () => {
    h = await createRpcHarness();

    const created = await cli(h, ["create", "--operation-id", "op-create"]);
    expect(created.ok).toBe(true);
    const { sessionRef, info } = created.output as {
      sessionRef: string;
      info: { state: string; sessionId: string };
    };
    expect(sessionRef).toMatch(/^sr_/u);
    expect(info.state).toBe("ready");

    const inspected = await cli(h, ["inspect", sessionRef]);
    expect((inspected.output as { sessionId: string }).sessionId).toBe(info.sessionId);

    expect(((await cli(h, ["stop", sessionRef])).output as { state: string }).state).toBe(
      "stopped",
    );
    expect(((await cli(h, ["start", sessionRef])).output as { state: string }).state).toBe(
      "ready",
    );

    const destroyed = await cli(h, ["destroy", sessionRef, "--discard-workspace"]);
    expect(destroyed.ok).toBe(true);
    expect(destroyed.output).toEqual({ finalCheckpoint: { skipped: "discarded" } });
  });

  it("creates with a preview port and daemon-owned resources", async () => {
    h = await createRpcHarness();
    const created = await cli(h, [
      "create",
      "--preview",
      "--ttl-seconds",
      "600",
    ]);
    const info = (created.output as {
      info: {
        exposedPorts: number[];
        resources: { configured: { cpus: number; memoryMb: number; storageGb: number } };
      };
    }).info;
    expect(info["exposedPorts"]).toEqual([8787]);
    expect(info["resources"]).toMatchObject({
      configured: { cpus: 2, memoryMb: 3072, storageGb: 10 },
    });
  });

  it("reports capabilities", async () => {
    h = await createRpcHarness();
    const result = await cli(h, ["capabilities"]);
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject({
      protocolVersion: 1,
      backend: { id: "fake" },
    });
  });

  it("restores a ref and reports its kind", async () => {
    h = await createRpcHarness();
    const created = await cli(h, ["create"]);
    const { sessionRef } = created.output as { sessionRef: string };
    const restored = await cli(h, ["restore", sessionRef]);
    expect(restored.ok).toBe(true);
    expect((restored.output as { kind: string }).kind).toBe("session");
  });

  it("prints the protocol error for a bad ref and exits non-zero", async () => {
    h = await createRpcHarness();
    const result = await cli(h, ["inspect", "not-a-ref"]);
    expect(result.ok).toBe(false);
    expect(result.output).toEqual({
      code: "invalid-reference",
      message: "The reference is not usable.",
      retryable: false,
    });
  });

  it("rejects an unknown command", async () => {
    h = await createRpcHarness();
    const result = await cli(h, ["teleport"]);
    expect(result.ok).toBe(false);
    expect(result.output).toMatchObject({ error: expect.stringContaining("unknown command") });
  });

  // §8.7: fence advance is an operator action on daemon state, not a
  // capability — exposing it over RPC would be ambient authority to revoke
  // all authority.
  it("refuses `fence` and points at the daemon-side tool", async () => {
    const result = await runCli(["fence", "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    expect(result.ok).toBe(false);
    expect(result.output).toMatchObject({
      error: expect.stringContaining("§8.7"),
      hint: expect.stringContaining("sandboxd-admin fence-advance"),
    });
  });
});

describe("sandboxd-admin (§8.7)", () => {
  it("prints usage with no command", async () => {
    const result = await runAdmin([]);
    expect(result.ok).toBe(true);
    expect(String(result.output)).toContain("fence-advance");
  });

  it("advances a session's fencing generation", async () => {
    h = await createRpcHarness();
    const created = await cli(h, ["create"]);
    const { info, sessionRef } = created.output as {
      info: { sessionId: string };
      sessionRef: string;
    };

    // The daemon holds the journal open; the admin tool opens its own handle
    // (documented single-writer caveat).
    const advanced = await runAdmin([
      "fence-advance",
      "--session",
      info.sessionId,
      "--state-root",
      h.stateRoot,
    ]);
    expect(advanced.ok).toBe(true);
    expect(advanced.output).toEqual({ sessionId: info.sessionId, fencingGeneration: 2 });

    // §8.7: the bump de-authorizes writes on the already-issued ref.
    const stopped = await cli(h, ["stop", sessionRef]);
    expect(stopped.ok).toBe(false);
    expect(stopped.output).toMatchObject({ code: "fenced" });
    // Reads still work (§8.6 attenuation, not revocation).
    expect((await cli(h, ["inspect", sessionRef])).ok).toBe(true);
  });

  it("requires --session", async () => {
    const result = await runAdmin(["fence-advance"]);
    expect(result.ok).toBe(false);
    expect(result.output).toMatchObject({ error: expect.stringContaining("--session") });
  });

  it("rejects an unknown command", async () => {
    const result = await runAdmin(["do-something"]);
    expect(result.ok).toBe(false);
    expect(result.output).toMatchObject({ error: expect.stringContaining("unknown command") });
  });

  it("reports a sanitized code for an unknown session", async () => {
    h = await createRpcHarness();
    const result = await runAdmin([
      "fence-advance",
      "--session",
      "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz",
      "--state-root",
      h.stateRoot,
    ]);
    expect(result.ok).toBe(false);
    expect(result.output).toEqual({ error: "invalid-reference" });
  });
});

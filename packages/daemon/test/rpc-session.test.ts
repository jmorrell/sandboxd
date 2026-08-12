/**
 * End-to-end RPC over a real Unix socket. SPEC.md §6 (interfaces and key
 * rules), §6.1 (sanitization), §6.4 (capabilities), §8.6/§8.7 (refs and
 * fencing across a disconnect), §12 (auth).
 */

import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";

import { BackendCapabilitiesSchema, PROTOCOL_VERSION, SandboxInfoSchema } from "@sandboxd/protocol";
import { SandboxdClientError, asSandboxdError } from "@sandboxd/client";

import { AUTH_FAILURE_LIMIT, AUTH_LOCKOUT_MS } from "../src/rpc/targets.js";
import type { RpcHarness } from "./rpc-harness.js";
import { createRequest, createRpcHarness } from "./rpc-harness.js";

let h: RpcHarness;

afterEach(async () => {
  await h.dispose();
});

async function control() {
  const connection = h.open();
  return { connection, control: await connection.authenticate(h.grant) };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    const wire = asSandboxdError(error);
    if (wire !== null) return wire.code;
    throw error;
  }
  return "ok";
}

// --------------------------------------------------------------------------
// §12 authentication
// --------------------------------------------------------------------------

describe("authenticate (§12, §6.2)", () => {
  it("accepts the dev grant and refuses everything else uniformly", async () => {
    h = await createRpcHarness();
    const connection = h.open();

    await expect(connection.authenticate(h.grant)).resolves.toBeDefined();

    const wrong = h.open();
    const codes = await Promise.all([
      codeOf(wrong.authenticate("too-short")),
      codeOf(wrong.authenticate("a".repeat(43))),
    ]);
    expect(codes).toEqual(["invalid-reference", "invalid-reference"]);
  });

  it("locks the connection out after 5 failures for 30 s (§6.2)", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const wrongGrant = "b".repeat(43);

    for (let attempt = 0; attempt < AUTH_FAILURE_LIMIT; attempt += 1) {
      expect(await codeOf(connection.authenticate(wrongGrant))).toBe("invalid-reference");
    }

    // Locked out: even the *correct* grant is refused, with the same error.
    expect(await codeOf(connection.authenticate(h.grant))).toBe("invalid-reference");

    h.clock.advance(AUTH_LOCKOUT_MS - 1);
    expect(await codeOf(connection.authenticate(h.grant))).toBe("invalid-reference");

    h.clock.advance(1);
    await expect(connection.authenticate(h.grant)).resolves.toBeDefined();
  });

  it("rate-limits per connection, not globally (§6.2)", async () => {
    h = await createRpcHarness();
    const first = h.open();
    for (let attempt = 0; attempt < AUTH_FAILURE_LIMIT; attempt += 1) {
      await codeOf(first.authenticate("c".repeat(43)));
    }
    expect(await codeOf(first.authenticate(h.grant))).toBe("invalid-reference");

    const second = h.open();
    await expect(second.authenticate(h.grant)).resolves.toBeDefined();
  });

  it("exposes no ambient method other than authenticate (§6)", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const bootstrap = connection.bootstrap as typeof connection.bootstrap & {
      create(request: { operationId?: string }): Promise<unknown>;
    };
    // `create` is not on the bootstrap: it needs a live capability.
    expect(await codeOf(bootstrap["create"]!({}))).toBe("backend-failure");
  });
});

// --------------------------------------------------------------------------
// §6.4 capabilities
// --------------------------------------------------------------------------

describe("capabilities (§6.4)", () => {
  it("returns a schema-valid object the client accepts", async () => {
    h = await createRpcHarness();
    const { connection, control: ctl } = await control();
    const capabilities = await connection.capabilities(ctl);

    expect(BackendCapabilitiesSchema.safeParse(capabilities).success).toBe(true);
    expect(capabilities.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(capabilities.backend.id).toBe("fake");
    expect(capabilities.backend.version.length).toBeGreaterThan(0);
  });

  it("states unsupported features as false, never as absences (§6.4, §3.1)", async () => {
    h = await createRpcHarness();
    const { connection, control: ctl } = await control();
    const capabilities = await connection.capabilities(ctl);

    // Truthful for the fake backend: a persistent disk that survives
    // stop/start, and nothing else this build implements.
    expect(capabilities.lifecycle).toEqual({
      persistentDisk: true,
      stopStart: true,
      memorySuspend: false,
      vmSnapshot: false,
      fork: false,
    });
    expect(capabilities.process.exec).toBe(true);
    expect(capabilities.process.streamingOutput).toBe(true);
    expect(capabilities.process.outputReplay).toBe(true);
    expect(capabilities.process.signals).toBe(true);
    expect(capabilities.process.stdin).toBe(false);
    expect(capabilities.process.pty).toBe(false);
    expect(capabilities.process.survivesDaemonRestart).toBe(false);
    expect(capabilities.workspace.archiveTransfer).toBe(true);
    expect(capabilities.workspace.checkpoint).toBe(true);
    expect(capabilities.network.guestEgress).toBe("disabled");
    expect(capabilities.secrets.injection).toBe(false);
    expect(capabilities.limits.maxSandboxes).toBe(h.config.maxSandboxes);
    // Every claim is present, not merely falsy.
    for (const key of ["exec", "streamingOutput", "outputReplay", "stdin", "signals", "pty", "survivesDaemonRestart"]) {
      expect(capabilities.process).toHaveProperty(key);
    }
  });
});

// --------------------------------------------------------------------------
// §6 lifecycle over the wire
// --------------------------------------------------------------------------

describe("session lifecycle over the wire (§6)", () => {
  it("creates, inspects, stops, starts and destroys", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();

    const created = await ctl.create(createRequest("op-create", true));
    expect(SandboxInfoSchema.safeParse(created.info).success).toBe(true);
    expect(created.sessionRef).toMatch(/^sr_[A-Za-z0-9_-]{43}$/u);
    expect(created.info.state).toBe("ready");
    expect(created.info.exposedPorts).toEqual([8787]);

    expect((await created.session.inspect()).sessionId).toBe(created.info.sessionId);
    expect((await created.session.stop("op-stop")).state).toBe("stopped");
    expect((await created.session.start("op-start")).state).toBe("ready");

    const result = await created.session.destroy({
      operationId: "op-destroy",
      discardWorkspace: true,
    });
    expect(result.finalCheckpoint).toEqual({ skipped: "discarded" });
    expect(await h.daemon.backend.listMachines()).toEqual([]);
  });

  it("replays an operation idempotently across the wire (§8.2)", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();

    const first = await ctl.create(createRequest("op-same"));
    const second = await ctl.create(createRequest("op-same"));

    expect(second.info.sessionId).toBe(first.info.sessionId);
    // §8.2 [R2-12]: a fresh equivalent ref, not the same string.
    expect(second.sessionRef).not.toBe(first.sessionRef);
    expect(await h.daemon.backend.listMachines()).toHaveLength(1);
  });

  it("surfaces §12 admission failures as typed protocol errors", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    await ctl.create(createRequest("op-1"));
    await ctl.create(createRequest("op-2"));

    let thrown: unknown;
    try {
      await ctl.create(createRequest("op-3"));
    } catch (error) {
      thrown = error;
    }
    const wire = asSandboxdError(thrown);
    expect(wire?.code).toBe("limit-exceeded");
    expect(wire?.details).toMatchObject({ limit: 2 });
  });

  it("rejects a malformed request with invalid-argument (§6)", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    expect(
      await codeOf(
        ctl.create({ operationId: "op-bad", resources: { cpus: 99, memoryMb: 1, storageGb: 0 } } as never),
      ),
    ).toBe("invalid-argument");
  });

  it("does not serve preview methods yet (§3.1, §6.4)", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));
    const session = created.session as typeof created.session & {
      preview(): Promise<unknown>;
    };

    // §6.4 reports preview as unsupported; calling it is an opaque backend
    // failure, never a silently weaker approximation (§3.1 [TL-1]).
    for (const method of ["preview"]) {
      expect(await codeOf(session.preview()), method).toBe("backend-failure");
    }
    // `startCommand` is served now (step 5a), so it validates its argument instead.
    expect(await codeOf(session.startCommand({ operationId: "op-bad", argv: ["\0"] }))).toBe(
      "invalid-argument",
    );
    // And the sandbox is untouched by the attempts.
    expect((await created.session.inspect()).state).toBe("ready");
  });

  it("serves workspace download, checkpoint, and restore over RPC", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));
    const write = await created.session.startCommand({
      operationId: "op-write",
      argv: ["/bin/sh", "-c", "printf x > rpc.txt"],
    });
    expect((await write.command.wait()).state).toBe("succeeded");
    const archive = await created.session.getWorkspace();
    const first = await archive.getReader().read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBeGreaterThan(0);
    const bytes = first.value!;
    expect(await created.session.putWorkspace({
      operationId: "op-put",
      archiveSha256: createHash("sha256").update(bytes).digest("hex"),
      compressedSizeBytes: bytes.byteLength,
      expandedSizeBytes: 1,
      gzip: true,
    }, new ReadableStream({
      start(controller) { controller.enqueue(bytes); controller.close(); },
    }))).toMatchObject({ generation: 1 });

    const checkpoint = await created.session.checkpointWorkspace("op-checkpoint");
    expect(checkpoint.state).toBe("committed");
    expect(await created.session.restoreWorkspaceCheckpoint(
      "op-restore", checkpoint.checkpointId,
    )).toMatchObject({ generation: 2 });
  });
});

// --------------------------------------------------------------------------
// §16 step 8 shape: restore after disconnect
// --------------------------------------------------------------------------

describe("restore after disconnect (§8.6, §16 step 8)", () => {
  it("restores a session on a brand-new connection with state intact", async () => {
    h = await createRpcHarness();

    const first = h.open();
    const firstControl = await first.authenticate(h.grant);
    const created = await firstControl.create(createRequest("op-create"));
    await created.session.stop("op-stop");
    const { sessionRef } = created;

    // Drop the whole connection: every live capability on it dies with it.
    first.close();

    const second = h.open();
    const secondControl = await second.authenticate(h.grant);
    const restored = await secondControl.restore(sessionRef);

    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");
    expect(restored.info.sessionId).toBe(created.info.sessionId);
    expect(restored.info.state).toBe("stopped");
    expect((await restored.session.start("op-start")).state).toBe("ready");
  });

  it("survives a daemon restart: reconnect, restore, state intact (§8.4)", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));
    const { sessionRef, info } = created;

    h = await h.restart();

    // §8.4 ran before the listener accepted anything.
    expect(h.daemon.recovery).not.toBeNull();
    const connection = h.open();
    const restoredControl = await connection.authenticate(h.grant);
    const restored = await restoredControl.restore(sessionRef);

    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");
    expect(restored.info.sessionId).toBe(info.sessionId);
    expect(restored.info.state).toBe("ready");
  });

  it("returns the uniform invalid-reference for every bad ref (§6 [R1-1])", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));

    const wires: string[] = [];
    const invalidRefs: Array<string | number> = ["", "not-a-ref", `sr_${"A".repeat(43)}`, 42];
    for (const ref of invalidRefs) {
      try {
        await ctl.restore(ref as string);
      } catch (error) {
        wires.push(JSON.stringify(asSandboxdError(error)));
      }
    }
    expect(new Set(wires).size).toBe(1);
    expect(wires[0]).toContain("invalid-reference");

    // Destroying revokes the ref; the same uniform answer follows.
    await created.session.destroy({ operationId: "op-destroy", discardWorkspace: true });
    expect(JSON.stringify(asSandboxdError(await ctl.restore(created.sessionRef).catch((e) => e)))).toBe(
      wires[0],
    );
  });
});

// --------------------------------------------------------------------------
// §8.7 fencing over the wire
// --------------------------------------------------------------------------

describe("fencing over the wire (§8.7)", () => {
  it("a restored stale ref reads but cannot write", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));

    // The operator advances the fence out of band (§8.7: a dev CLI action).
    const { advanceFence } = await import("../src/refs/permissions.js");
    const { SessionMutex } = await import("../src/sessions/mutex.js");
    await advanceFence(
      { journal: h.daemon.journal, clock: h.clock, mutex: new SessionMutex() },
      created.info.sessionId,
    );

    const connection = h.open();
    const freshControl = await connection.authenticate(h.grant);
    const restored = await freshControl.restore(created.sessionRef);
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");

    // §8.6: the ref restores; §8.7: writes are fenced at admit.
    expect((await restored.session.inspect()).state).toBe("ready");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");
    expect(await codeOf(restored.session.destroy({ operationId: "op-destroy" }))).toBe("fenced");

    // A capability held from before the bump is equally de-authorized.
    expect(await codeOf(created.session.stop("op-stop-2"))).toBe("fenced");
    expect((await created.session.inspect()).state).toBe("ready");
  });
});

// --------------------------------------------------------------------------
// §6.1 sanitization
// --------------------------------------------------------------------------

describe("error sanitization (§6.1)", () => {
  it("carries exactly the protocol error and nothing else", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();

    let thrown: unknown;
    try {
      await ctl.restore("not-a-ref");
    } catch (error) {
      thrown = error;
    }

    const error = thrown as Error;
    expect(error).toBeInstanceOf(Error);
    // The full wire payload, asserted exactly.
    expect(JSON.parse(error.message)).toEqual({
      code: "invalid-reference",
      message: "The reference is not usable.",
      retryable: false,
    });
    // No daemon internals reach the caller: Cap'n Web propagates an error's
    // own enumerable properties, so the gate must emit a bare Error.
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack"]);
    expect(error.message).not.toContain("/Users");
    expect(error.message).not.toContain("sandboxd/packages");
    expect(error.name).toBe("Error");
  });

  it("maps an unknown internal throw to an opaque backend-failure", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const created = await ctl.create(createRequest("op-create"));

    // Force a genuinely unexpected failure deep in the domain layer: the
    // journal is closed underneath a live capability.
    h.daemon.journal.close();

    let thrown: unknown;
    try {
      await created.session.inspect();
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error;
    const payload = JSON.parse(error.message) as {
      code: string;
      message: string;
      retryable: boolean;
    };
    expect(payload).toEqual({
      code: "backend-failure",
      message: "The backend failed to complete the request.",
      retryable: true,
    });
    // Nothing from the original throw survives.
    expect(error.message).not.toMatch(/sqlite|database|closed|Users/iu);
  });

  it("turns an unknown method into an opaque backend-failure, not a crash", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();
    const anything = ctl as typeof ctl & {
      definitelyNotAMethod(): Promise<unknown>;
    };

    let thrown: unknown;
    try {
      await anything["definitelyNotAMethod"]!();
    } catch (error) {
      thrown = error;
    }
    expect(JSON.parse((thrown as Error).message)).toEqual({
      code: "backend-failure",
      message: "The backend failed to complete the request.",
      retryable: true,
    });
    // The connection is still usable afterwards.
    expect(await ctl.capabilities()).toBeDefined();
  });

  it("decodes into a typed client error", async () => {
    h = await createRpcHarness();
    const { control: ctl } = await control();

    let thrown: unknown;
    try {
      await ctl.create({ operationId: "x", resources: { cpus: -1, memoryMb: 0, storageGb: 0 } } as never);
    } catch (error) {
      thrown = error;
    }
    const wire = asSandboxdError(thrown);
    expect(wire?.code).toBe("invalid-argument");
    const typed = new SandboxdClientError(wire!);
    expect(typed.code).toBe("invalid-argument");
    expect(typed.message).toBe("The request failed validation.");
  });
});

/**
 * The three-phase operation envelope. SPEC.md §8.2 (idempotency, replayed
 * capabilities), §8.3 (mutex, admit/effect/resolve), §8.7 (fencing at admit).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SandboxdException } from "../src/errors.js";
import type { JsonValue } from "../src/json.js";
import { InjectedCrashError, operationKey } from "../src/faults.js";
import { hashParams } from "../src/journal/params-hash.js";
import {
  DroppedResponseError,
  OPERATION_CRASH_POINTS,
  UnknownOutcomeError,
  crashLabel,
} from "../src/operations/envelope.js";
import type { Harness } from "./helpers.js";
import {
  OWNER,
  createHarness,
  deferred,
  insertSandbox,
  readOperation,
  readOperationFrom,
  tick,
} from "./helpers.js";

const SESSION = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const SESSION_B = "sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb";

let h: Harness;

beforeEach(() => {
  h = createHarness();
  insertSandbox(h.journal, { sessionId: SESSION, fencingGeneration: 1 });
});

afterEach(() => {
  h.dispose();
});

// --------------------------------------------------------------------------
// Happy path and phase ordering (§8.3)
// --------------------------------------------------------------------------

describe("three-phase ordering (§8.3)", () => {
  it("commits admit before the effect runs, and resolves after", async () => {
    const phases: string[] = [];
    const reader = h.reader();
    let seenDuringEffect: string | undefined;
    let inTransactionDuringEffect: boolean | undefined;

    const outcome = await h.runner.run<{ ok: true }>({
      ownerId: OWNER,
      operationId: "op-1",
      kind: "test-effect",
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { a: 1 },
      admit: (ctx) => {
        phases.push("admit");
        ctx.db.prepare(`UPDATE sandboxes SET state = 'starting' WHERE session_id = ?`).run(SESSION);
      },
      effect: () => {
        phases.push("effect");
        // A *separate* connection can only see the row if admit committed.
        seenDuringEffect = readOperationFrom(reader, OWNER, "op-1")?.state;
        inTransactionDuringEffect = h.journal.inTransaction;
        return { ok: true } as const;
      },
      resolve: (ctx) => {
        phases.push("resolve");
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(SESSION);
        return { value: ctx.record };
      },
    });

    expect(phases).toEqual(["admit", "effect", "resolve"]);
    expect(seenDuringEffect).toBe("running");
    expect(inTransactionDuringEffect).toBe(false);
    expect(outcome.value).toEqual({ ok: true });
    expect(outcome.replayed).toBe(false);
    expect(outcome.state).toBe("succeeded");

    const row = readOperation(h.journal, OWNER, "op-1");
    expect(row?.state).toBe("succeeded");
    expect(row?.kind).toBe("test-effect");
    expect(row?.session_id).toBe(SESSION);
    expect(row?.fencing_generation).toBe(1);
    expect(row?.params_hash).toBe(hashParams({ a: 1 }));
    expect(JSON.parse(row?.result_json ?? "null")).toEqual({ ok: true });

    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        SESSION,
      )?.state,
    ).toBe("ready");
  });

  it("rolls the whole admit transaction back when the admit callback throws", async () => {
    const effect = vi.fn(() => ({ ok: true }) as const);
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-refused",
        kind: "stop",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        admit: (ctx) => {
          ctx.db.prepare(`UPDATE sandboxes SET state = 'stopping' WHERE session_id = ?`).run(SESSION);
          throw new SandboxdException(
            { code: "invalid-state", message: "The operation is not allowed in the resource's current state.", retryable: false },
          );
        },
        effect,
      }),
    ).rejects.toMatchObject({ wire: { code: "invalid-state" } });

    expect(effect).not.toHaveBeenCalled();
    expect(readOperation(h.journal, OWNER, "op-refused")).toBeUndefined();
    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        SESSION,
      )?.state,
    ).toBe("ready");
  });

  it("admits an operation with no session (create) and no fencing check", async () => {
    const outcome = await h.runner.run<{ created: string }>({
      ownerId: OWNER,
      operationId: "op-create",
      kind: "create",
      sessionId: null,
      fencingGeneration: null,
      params: { cpus: 2 },
      effect: () => ({ created: "sbx_new" }),
    });
    expect(outcome.value).toEqual({ created: "sbx_new" });
    const row = readOperation(h.journal, OWNER, "op-create");
    expect(row?.session_id).toBeNull();
    expect(row?.fencing_generation).toBeNull();
  });
});

// --------------------------------------------------------------------------
// Idempotency and replay (§8.2)
// --------------------------------------------------------------------------

describe("idempotent replay (§8.2)", () => {
  const record = { n: 7, s: "x", nested: { b: [1, 2, 3] } };

  it("returns the recorded result byte-identically and never re-runs the effect", async () => {
    const effect = vi.fn(() => record);
    const spec = {
      ownerId: OWNER,
      operationId: "op-replay",
      kind: "put-workspace" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { archiveSha256: "a".repeat(64) },
      effect,
    };

    const first = await h.runner.run(spec);
    const second = await h.runner.run(spec);

    expect(effect).toHaveBeenCalledTimes(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.value).toEqual(first.value);
    expect(JSON.stringify(second.value)).toBe(JSON.stringify(first.value));
    expect(JSON.stringify(second.value)).toBe(readOperation(h.journal, OWNER, "op-replay")?.result_json);
  });

  it("is insensitive to params key order", async () => {
    const effect = vi.fn(() => ({ ok: true }) as const);
    const base = {
      ownerId: OWNER,
      operationId: "op-order",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      effect,
    };
    await h.runner.run({ ...base, params: { a: 1, b: 2 } });
    const replay = await h.runner.run({ ...base, params: { b: 2, a: 1 } });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(replay.replayed).toBe(true);
  });

  type MismatchPatch = Partial<{
    params: JsonValue;
    kind: "stop";
    sessionId: string;
    fencingGeneration: number;
  }>;
  const mismatches: ReadonlyArray<[label: string, patch: MismatchPatch]> = [
    ["different params", { params: { a: 2 } }],
    ["different kind", { kind: "stop" }],
    ["different session", { sessionId: SESSION_B }],
    ["different fencing generation", { fencingGeneration: 2 }],
  ];

  it.each(mismatches)("rejects a replay with %s as operation-conflict", async (_label, patch) => {
    insertSandbox(h.journal, { sessionId: SESSION_B, fencingGeneration: 1 });
    const effect = vi.fn(() => ({ ok: true }) as const);
    const base = {
      ownerId: OWNER,
      operationId: "op-conflict",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { a: 1 },
      effect,
    };
    await h.runner.run(base);

    let thrown: unknown;
    try {
      await h.runner.run({ ...base, ...patch } as typeof base);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SandboxdException);
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("operation-conflict");
    expect(exception.wire.details).toMatchObject({ operationId: "op-conflict" });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("scopes idempotency per owner", async () => {
    const effect = vi.fn(() => ({ ok: true }) as const);
    const base = {
      operationId: "op-shared",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { a: 1 },
      effect,
    };
    await h.runner.run({ ...base, ownerId: "owner-a" });
    await h.runner.run({ ...base, ownerId: "owner-b" });
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it("re-materializes a capability descriptor in a new transaction on replay", async () => {
    // §8.2 [R2-12]: capability-producing replay mints a *fresh equivalent*
    // ref, so the descriptor must not carry the ref itself.
    let minted = 0;
    const mintRef = (): string => {
      minted += 1;
      return `sr_${String(minted).padStart(43, "0")}`;
    };

    const spec = {
      ownerId: OWNER,
      operationId: "op-cap",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { argv: ["true"] },
      effect: () => ({ commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa" }),
      resolve: (ctx: { record: { commandId: string } }) => ({
        record: ctx.record,
        value: { commandId: ctx.record.commandId, ref: mintRef() },
      }),
      materialize: (
        rec: { commandId: string },
        ctx: { journal: typeof h.journal; replayed: true },
      ) =>
        ctx.journal.withTx(() => ({ commandId: rec.commandId, ref: mintRef() })),
    };

    const first = await h.runner.run(spec);
    const replay = await h.runner.run(spec);

    expect(first.value.commandId).toBe(replay.value.commandId);
    expect(replay.value.ref).not.toBe(first.value.ref);
    expect(minted).toBe(2);
    // The recorded descriptor carries no ref.
    expect(JSON.parse(readOperation(h.journal, OWNER, "op-cap")?.result_json ?? "{}")).toEqual({
      commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  });

  it("surfaces outcome-unknown for an operation row left in flight by a dead daemon", async () => {
    h.journal.run(
      `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                               fencing_generation, state, result_json, created_at, updated_at)
            VALUES (?, 'op-inflight', 'exec', ?, ?, 1, 'running', NULL, 0, 0)`,
      OWNER,
      SESSION,
      hashParams({ a: 1 }),
    );
    const effect = vi.fn(() => ({ ok: true }) as const);
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-inflight",
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: { a: 1 },
        effect,
      }),
    ).rejects.toMatchObject({ wire: { code: "outcome-unknown" } });
    expect(effect).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// Fencing (§8.7)
// --------------------------------------------------------------------------

describe("fencing at admit (§8.3, §8.7)", () => {
  it("fails a stale generation before any effect runs", async () => {
    h.journal.run(`UPDATE sandboxes SET fencing_generation = 2 WHERE session_id = ?`, SESSION);
    const effect = vi.fn(() => ({ ok: true }) as const);
    const admit = vi.fn();

    let thrown: unknown;
    try {
      await h.runner.run({
        ownerId: OWNER,
        operationId: "op-stale",
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        admit,
        effect,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SandboxdException);
    expect((thrown as SandboxdException).wire.code).toBe("fenced");
    expect(effect).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(readOperation(h.journal, OWNER, "op-stale")).toBeUndefined();
  });

  it("admits the current generation", async () => {
    h.journal.run(`UPDATE sandboxes SET fencing_generation = 3 WHERE session_id = ?`, SESSION);
    const outcome = await h.runner.run({
      ownerId: OWNER,
      operationId: "op-current",
      kind: "exec",
      sessionId: SESSION,
      fencingGeneration: 3,
      params: {},
      effect: () => ({ ok: true }) as const,
    });
    expect(outcome.value).toEqual({ ok: true });
    expect(
      h.journal.queryOne<{ fencing_generation: number }>(
        `SELECT fencing_generation FROM sandboxes WHERE session_id = ?`,
        SESSION,
      )?.fencing_generation,
    ).toBe(3);
  });

  it("replays a recorded operation even after the generation advanced", async () => {
    const effect = vi.fn(() => ({ ok: true }) as const);
    const spec = {
      ownerId: OWNER,
      operationId: "op-then-fence",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect,
    };
    await h.runner.run(spec);
    h.journal.run(`UPDATE sandboxes SET fencing_generation = 2 WHERE session_id = ?`, SESSION);

    const replay = await h.runner.run(spec);
    expect(replay.replayed).toBe(true);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("reports invalid-reference when the session row is absent", async () => {
    let thrown: unknown;
    try {
      await h.runner.run({
        ownerId: OWNER,
        operationId: "op-ghost",
        kind: "exec",
        sessionId: "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz",
        fencingGeneration: 1,
        params: {},
        effect: () => ({ ok: true }) as const,
      });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SandboxdException).wire.code).toBe("invalid-reference");
  });
});

// --------------------------------------------------------------------------
// Serialization (§8.3)
// --------------------------------------------------------------------------

describe("session serialization (§8.3)", () => {
  it("serializes concurrent operations on one session in FIFO order", async () => {
    const interleaving: string[] = [];
    const gates = [deferred(), deferred(), deferred()];

    const runs = gates.map((gate, index) =>
      h.runner.run({
        ownerId: OWNER,
        operationId: `op-serial-${index}`,
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: { index },
        admit: () => interleaving.push(`admit-${index}`),
        effect: async () => {
          interleaving.push(`effect-${index}`);
          await gate.promise;
          return { index };
        },
        resolve: () => {
          interleaving.push(`resolve-${index}`);
        },
      }),
    );

    await tick();
    expect(interleaving).toEqual(["admit-0", "effect-0"]);

    gates[0]!.resolve();
    await tick();
    expect(interleaving).toEqual(["admit-0", "effect-0", "resolve-0", "admit-1", "effect-1"]);

    gates[1]!.resolve();
    gates[2]!.resolve();
    await Promise.all(runs);

    expect(interleaving).toEqual([
      "admit-0",
      "effect-0",
      "resolve-0",
      "admit-1",
      "effect-1",
      "resolve-1",
      "admit-2",
      "effect-2",
      "resolve-2",
    ]);
  });

  it("runs operations on different sessions concurrently", async () => {
    insertSandbox(h.journal, { sessionId: SESSION_B, fencingGeneration: 1 });
    const started: string[] = [];
    const gateA = deferred();
    const gateB = deferred();

    const a = h.runner.run({
      ownerId: OWNER,
      operationId: "op-a",
      kind: "exec",
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect: async () => {
        started.push("a");
        await gateA.promise;
        return { who: "a" };
      },
    });
    const b = h.runner.run({
      ownerId: OWNER,
      operationId: "op-b",
      kind: "exec",
      sessionId: SESSION_B,
      fencingGeneration: 1,
      params: {},
      effect: async () => {
        started.push("b");
        await gateB.promise;
        return { who: "b" };
      },
    });

    await tick();
    expect(started).toEqual(["a", "b"]);

    // Resolve out of order to prove they are genuinely independent.
    gateB.resolve();
    gateA.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.value).toEqual({ who: "a" });
    expect(rb.value).toEqual({ who: "b" });
  });

  it("serializes session-less operations per owner", async () => {
    const order: string[] = [];
    const gate = deferred();
    const first = h.runner.run({
      ownerId: OWNER,
      operationId: "op-c1",
      kind: "create",
      sessionId: null,
      fencingGeneration: null,
      params: { n: 1 },
      effect: async () => {
        order.push("first");
        await gate.promise;
        return { n: 1 };
      },
    });
    const second = h.runner.run({
      ownerId: OWNER,
      operationId: "op-c2",
      kind: "create",
      sessionId: null,
      fencingGeneration: null,
      params: { n: 2 },
      effect: () => {
        order.push("second");
        return { n: 2 };
      },
    });

    await tick();
    expect(order).toEqual(["first"]);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });
});

// --------------------------------------------------------------------------
// Failure, sanitization, outcome-unknown
// --------------------------------------------------------------------------

describe("effect failure (§6.1, §8.2)", () => {
  it("records `failed` with a sanitized code and never the raw message", async () => {
    const secret = "/Users/someone/private/path-and-token-hunter2";
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-fail",
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect: () => {
          throw new Error(secret);
        },
      }),
    ).rejects.toMatchObject({ wire: { code: "backend-failure" } });

    const row = readOperation(h.journal, OWNER, "op-fail");
    expect(row?.state).toBe("failed");
    expect(row?.result_json).toBe(
      JSON.stringify({ code: "backend-failure", internalReason: "effect-threw" }),
    );
    expect(row?.result_json).not.toContain(secret);
  });

  it("preserves a SandboxdException's code and internal reason", async () => {
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-limit",
        kind: "put-workspace",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect: () => {
          throw new SandboxdException(
            {
              code: "limit-exceeded",
              message: "A protocol limit was exceeded.",
              retryable: false,
              details: { limit: 512 },
            },
            { internalReason: "archive-too-large" },
          );
        },
      }),
    ).rejects.toMatchObject({ wire: { code: "limit-exceeded" } });

    const parsed = JSON.parse(readOperation(h.journal, OWNER, "op-limit")?.result_json ?? "{}");
    expect(parsed).toEqual({
      code: "limit-exceeded",
      internalReason: "archive-too-large",
      details: { limit: 512 },
    });
  });

  it("replays a recorded failure without re-running the effect", async () => {
    const effect = vi.fn(() => {
      throw new SandboxdException(
        { code: "invalid-state", message: "The operation is not allowed in the resource's current state.", retryable: false },
        { internalReason: "sandbox-destroying" },
      );
    });
    const spec = {
      ownerId: OWNER,
      operationId: "op-fail-replay",
      kind: "stop" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect,
    };

    await expect(h.runner.run(spec)).rejects.toBeInstanceOf(SandboxdException);
    let thrown: unknown;
    try {
      await h.runner.run(spec);
    } catch (error) {
      thrown = error;
    }
    expect(effect).toHaveBeenCalledTimes(1);
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("invalid-state");
    expect(exception.internalReason).toBe("sandbox-destroying");
    expect(exception.terminalOutcome).toBe("failed");
  });

  it("runs the compensating transition inside the failure resolve transaction", async () => {
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-compensate",
        kind: "destroy",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        admit: (ctx) => {
          ctx.db.prepare(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`).run(SESSION);
        },
        effect: () => {
          throw new Error("final checkpoint would not fit");
        },
        compensate: (ctx) => {
          expect(ctx.state).toBe("failed");
          ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(SESSION);
        },
      }),
    ).rejects.toBeInstanceOf(SandboxdException);

    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        SESSION,
      )?.state,
    ).toBe("ready");
    expect(readOperation(h.journal, OWNER, "op-compensate")?.state).toBe("failed");
  });

  it("records outcome-unknown when the effect cannot determine its result", async () => {
    let thrown: unknown;
    try {
      await h.runner.run({
        ownerId: OWNER,
        operationId: "op-unknown",
        kind: "destroy",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect: () => {
          throw new UnknownOutcomeError("delete-timeout");
        },
      });
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("outcome-unknown");
    expect(exception.wire.retryable).toBe(false);
    expect(exception.terminalOutcome).toBe("outcome-unknown");

    const row = readOperation(h.journal, OWNER, "op-unknown");
    expect(row?.state).toBe("outcome-unknown");
    expect(JSON.parse(row?.result_json ?? "{}")).toEqual({
      code: "outcome-unknown",
      internalReason: "delete-timeout",
    });
  });

  it("replays a recorded outcome-unknown without re-executing", async () => {
    const effect = vi.fn(() => {
      throw new UnknownOutcomeError("stream-survived-sigkill");
    });
    const spec = {
      ownerId: OWNER,
      operationId: "op-unknown-replay",
      kind: "destroy" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect,
    };
    await expect(h.runner.run(spec)).rejects.toBeInstanceOf(SandboxdException);
    await expect(h.runner.run(spec)).rejects.toMatchObject({
      wire: { code: "outcome-unknown" },
      terminalOutcome: "outcome-unknown",
    });
    expect(effect).toHaveBeenCalledTimes(1);
  });
});

// --------------------------------------------------------------------------
// Fault injection (§5, acceptance steps 9 and 16)
// --------------------------------------------------------------------------

describe("fault injection (§5)", () => {
  it("crashing between admit and resolve leaves the operation `running`", async () => {
    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "checkpoint-workspace"));
    const effect = vi.fn(() => ({ ok: true }) as const);

    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-crash",
        kind: "checkpoint-workspace",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        admit: (ctx) => {
          ctx.db
            .prepare(`UPDATE sandboxes SET state = 'checkpointing' WHERE session_id = ?`)
            .run(SESSION);
        },
        effect,
      }),
    ).rejects.toBeInstanceOf(InjectedCrashError);

    expect(effect).not.toHaveBeenCalled();
    // Recovery's input state: transitional resource state + `running` operation.
    const row = readOperation(h.journal, OWNER, "op-crash");
    expect(row?.state).toBe("running");
    expect(row?.result_json).toBeNull();
    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM sandboxes WHERE session_id = ?`,
        SESSION,
      )?.state,
    ).toBe("checkpointing");
  });

  it("crashing after the effect also leaves the operation `running`", async () => {
    h.faults.armCrash(OPERATION_CRASH_POINTS.afterEffect);
    const effect = vi.fn(() => ({ ok: true }) as const);
    const resolve = vi.fn();

    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-crash-2",
        kind: "put-workspace",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect,
        resolve,
      }),
    ).rejects.toBeInstanceOf(InjectedCrashError);

    expect(effect).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(readOperation(h.journal, OWNER, "op-crash-2")?.state).toBe("running");
  });

  it("a crash thrown from inside the effect is not recorded as a failure", async () => {
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-crash-3",
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect: (ctx) => {
          h.faults.armCrash("guest-write-half-done");
          ctx.crashPoint("guest-write-half-done");
          return { ok: true } as const;
        },
      }),
    ).rejects.toBeInstanceOf(InjectedCrashError);
    expect(readOperation(h.journal, OWNER, "op-crash-3")?.state).toBe("running");
  });

  it("armed crashes fire once and count their firings", async () => {
    h.faults.armCrash(OPERATION_CRASH_POINTS.beforeAdmit, 1);
    const spec = {
      ownerId: OWNER,
      operationId: "op-once",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect: () => ({ ok: true }) as const,
    };
    await expect(h.runner.run(spec)).rejects.toBeInstanceOf(InjectedCrashError);
    await expect(h.runner.run(spec)).resolves.toMatchObject({ replayed: false });
    expect(h.faults.hits(OPERATION_CRASH_POINTS.beforeAdmit)).toBe(1);
    expect(h.faults.visits(OPERATION_CRASH_POINTS.beforeAdmit)).toBe(2);
  });

  it("drops the response after commit; the replay returns the recorded result", async () => {
    // Acceptance step 9 (§16): "lost response ... replay returns a *fresh
    // equivalent* sturdy ref/handle".
    h.faults.armDropResponse(operationKey(OWNER, "op-dropped"));
    const effect = vi.fn(() => ({ commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa" }));
    const spec = {
      ownerId: OWNER,
      operationId: "op-dropped",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      params: { argv: ["true"] },
      effect,
    };

    await expect(h.runner.run(spec)).rejects.toBeInstanceOf(DroppedResponseError);

    // The journal is already durably terminal even though the caller saw nothing.
    const row = readOperation(h.journal, OWNER, "op-dropped");
    expect(row?.state).toBe("succeeded");
    expect(JSON.parse(row?.result_json ?? "{}")).toEqual({
      commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    const replay = await h.runner.run(spec);
    expect(replay.replayed).toBe(true);
    expect(replay.value).toEqual({ commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("drops the response of a failed operation too", async () => {
    h.faults.armDropResponse(operationKey(OWNER, "op-dropped-fail"));
    await expect(
      h.runner.run({
        ownerId: OWNER,
        operationId: "op-dropped-fail",
        kind: "exec",
        sessionId: SESSION,
        fencingGeneration: 1,
        params: {},
        effect: () => {
          throw new Error("nope");
        },
      }),
    ).rejects.toBeInstanceOf(DroppedResponseError);
    expect(readOperation(h.journal, OWNER, "op-dropped-fail")?.state).toBe("failed");
  });
});

// --------------------------------------------------------------------------
// The env-value invariant (§8.1 [rev-8])
// --------------------------------------------------------------------------

describe("env values never reach the journal (§8.1 [rev-8])", () => {
  it("hashes env values but stores none of them anywhere in the database", async () => {
    const secret = "hunter2-super-secret-env-value";
    await h.runner.run({
      ownerId: OWNER,
      operationId: "op-env",
      kind: "exec",
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {
        argv: ["printenv", "TOKEN"],
        cwd: "/workspace",
        env: { TOKEN: secret, OTHER: "plain" },
        timeoutSeconds: 30,
      },
      effect: () => ({ commandId: "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    });

    const row = readOperation(h.journal, OWNER, "op-env");
    expect(row?.params_hash).toBe(
      hashParams({
        argv: ["printenv", "TOKEN"],
        cwd: "/workspace",
        env: { TOKEN: secret, OTHER: "plain" },
        timeoutSeconds: 30,
      }),
    );

    // Every row of every table.
    const tables = h.journal
      .queryAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .map((entry) => entry.name);
    for (const table of tables) {
      const rows = h.journal.queryAll(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows)).not.toContain(secret);
    }

    // And the bytes on disk, WAL sidecar included.
    h.journal.checkpointTruncate();
    const { readFileSync, existsSync } = await import("node:fs");
    for (const file of [h.journal.path, `${h.journal.path}-wal`]) {
      if (!existsSync(file)) continue;
      expect(readFileSync(file).includes(Buffer.from(secret, "utf8"))).toBe(false);
    }
  });

  it("treats a changed env value as a params mismatch", async () => {
    const base = {
      ownerId: OWNER,
      operationId: "op-env-conflict",
      kind: "exec" as const,
      sessionId: SESSION,
      fencingGeneration: 1,
      effect: () => ({ ok: true }) as const,
    };
    await h.runner.run({ ...base, params: { env: { TOKEN: "one" } } });
    await expect(h.runner.run({ ...base, params: { env: { TOKEN: "two" } } })).rejects.toMatchObject(
      { wire: { code: "operation-conflict" } },
    );
  });
});

// --------------------------------------------------------------------------
// Clock integration
// --------------------------------------------------------------------------

describe("clock integration (§5)", () => {
  it("timestamps admit and resolve from the injected clock", async () => {
    const startedAt = h.clock.now();
    await h.runner.run({
      ownerId: OWNER,
      operationId: "op-clock",
      kind: "exec",
      sessionId: SESSION,
      fencingGeneration: 1,
      params: {},
      effect: () => {
        h.clock.advance(5_000);
        return { ok: true } as const;
      },
    });
    const row = readOperation(h.journal, OWNER, "op-clock");
    expect(row?.created_at).toBe(startedAt);
    expect(row?.updated_at).toBe(startedAt + 5_000);
  });
});

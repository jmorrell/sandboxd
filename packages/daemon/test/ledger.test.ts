/**
 * SPEC.md §8.2 [rev-6] / §13: idempotency outlives artifact retention, and
 * only after ledger expiry may an operation id be reused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SandboxdException } from "../src/errors.js";
import type { JsonValue } from "../src/json.js";
import { hashParams } from "../src/journal/params-hash.js";
import {
  DAY_MS,
  DEFAULT_LEDGER_RETENTION_DAYS,
  DEFAULT_RETENTION_DAYS,
  pruneOperations,
} from "../src/operations/ledger.js";
import type { Harness } from "./helpers.js";
import { OWNER, createHarness, insertSandbox, readOperation } from "./helpers.js";

const SESSION = "sbx_cccccccccccccccccccccccccc";

let h: Harness;
let epoch: number;

beforeEach(() => {
  h = createHarness();
  epoch = h.clock.now();
  insertSandbox(h.journal, { sessionId: SESSION, fencingGeneration: 1 });
});

afterEach(() => {
  h.dispose();
});

interface LedgerRow {
  owner_id: string;
  operation_id: string;
  kind: string;
  session_id: string | null;
  params_hash: string;
  terminal_outcome: string;
  created_at: number;
}

function ledgerRow(operationId: string): LedgerRow | undefined {
  return h.journal.queryOne<LedgerRow>(
    `SELECT * FROM operation_ledger WHERE owner_id = ? AND operation_id = ?`,
    OWNER,
    operationId,
  );
}

function specFor(operationId: string, params: JsonValue = { a: 1 }) {
  return {
    ownerId: OWNER,
    operationId,
    kind: "exec" as const,
    sessionId: SESSION,
    fencingGeneration: 1,
    params,
    effect: () => ({ ok: true }) as const,
  };
}

describe("pruneOperations", () => {
  it("archives terminal operations into compact ledger rows and deletes them", async () => {
    await h.runner.run(specFor("op-old"));
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);

    const result = pruneOperations(h.journal, h.clock);
    expect(result.archived).toBe(1);
    expect(result.ledgerPruned).toBe(0);
    expect(readOperation(h.journal, OWNER, "op-old")).toBeUndefined();

    const row = ledgerRow("op-old");
    expect(row).toMatchObject({
      owner_id: OWNER,
      operation_id: "op-old",
      kind: "exec",
      session_id: SESSION,
      terminal_outcome: "succeeded",
      created_at: epoch,
    });
    // Compact: no result, no fencing generation (§8.1's ledger columns).
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "created_at",
      "kind",
      "operation_id",
      "owner_id",
      "params_hash",
      "session_id",
      "terminal_outcome",
    ]);
  });

  it("leaves operations inside the retention window alone", async () => {
    await h.runner.run(specFor("op-fresh"));
    h.clock.advance((DEFAULT_RETENTION_DAYS - 1) * DAY_MS);
    expect(pruneOperations(h.journal, h.clock).archived).toBe(0);
    expect(readOperation(h.journal, OWNER, "op-fresh")?.state).toBe("succeeded");
  });

  it("never archives a non-terminal operation (recovery's input)", async () => {
    h.journal.run(
      `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                               fencing_generation, state, result_json, created_at, updated_at)
            VALUES (?, 'op-running', 'exec', ?, ?, 1, 'running', NULL, 0, 0)`,
      OWNER,
      SESSION,
      "a".repeat(64),
    );
    h.clock.advance(365 * DAY_MS);
    expect(pruneOperations(h.journal, h.clock).archived).toBe(0);
    expect(readOperation(h.journal, OWNER, "op-running")?.state).toBe("running");
  });

  const outcomes: ReadonlyArray<[label: string, run: (h: Harness, id: string) => Promise<void>]> = [
    [
      "succeeded",
      async (harness, id) => {
        await harness.runner.run(specFor(id));
      },
    ],
    [
      "failed",
      async (harness, id) => {
        await harness.runner
          .run({
            ...specFor(id),
            effect: () => {
              throw new Error("boom");
            },
          })
          .catch(() => undefined);
      },
    ],
  ];

  it.each(outcomes)("preserves the recorded %s outcome", async (label, run) => {
    await run(h, `op-${label}`);
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);
    pruneOperations(h.journal, h.clock);
    expect(ledgerRow(`op-${label}`)?.terminal_outcome).toBe(label);
  });

  it("expires ledger rows past ledgerRetentionDays", async () => {
    await h.runner.run(specFor("op-ancient"));
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);
    pruneOperations(h.journal, h.clock);
    expect(ledgerRow("op-ancient")).toBeDefined();

    h.clock.advance(DEFAULT_LEDGER_RETENTION_DAYS * DAY_MS);
    const result = pruneOperations(h.journal, h.clock);
    expect(result.ledgerPruned).toBe(1);
    expect(ledgerRow("op-ancient")).toBeUndefined();
  });

  it("reports freed bytes into the journal's prune accounting", async () => {
    await h.runner.run(specFor("op-bytes"));
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);
    const result = pruneOperations(h.journal, h.clock);
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(result.compacted).toBe(false);
  });

  it("compacts once the §8.1 64 MiB prune budget is exceeded", async () => {
    await h.runner.run(specFor("op-compact"));
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);
    // Simulate a large concurrent prune (spools, checkpoints) reporting in.
    h.journal.prune.notePrunedBytes(65 * 1024 * 1024);
    const result = pruneOperations(h.journal, h.clock);
    expect(result.compacted).toBe(true);
    expect(h.journal.prune.pendingBytes()).toBe(0);
  });
});

describe("replay after artifact expiry (§8.2 [rev-6])", () => {
  async function pruneAfterSuccess(operationId: string): Promise<void> {
    await h.runner.run(specFor(operationId));
    h.clock.advance((DEFAULT_RETENTION_DAYS + 1) * DAY_MS);
    pruneOperations(h.journal, h.clock);
  }

  it("returns the recorded terminal outcome with artifactsExpired and never re-executes", async () => {
    await pruneAfterSuccess("op-expired");
    const effect = vi.fn(() => ({ ok: true }) as const);

    let thrown: unknown;
    try {
      await h.runner.run({ ...specFor("op-expired"), effect });
    } catch (error) {
      thrown = error;
    }

    expect(effect).not.toHaveBeenCalled();
    const exception = thrown as SandboxdException;
    expect(exception).toBeInstanceOf(SandboxdException);
    expect(exception.wire.details).toMatchObject({ artifactsExpired: true });
    expect(exception.terminalOutcome).toBe("succeeded");
    expect(exception.wire.code).toBe("not-found");
    // Nothing was re-admitted.
    expect(readOperation(h.journal, OWNER, "op-expired")).toBeUndefined();
  });

  const outcomeMappings: ReadonlyArray<[outcome: string, code: string]> = [
    ["succeeded", "not-found"],
    ["failed", "backend-failure"],
    ["outcome-unknown", "outcome-unknown"],
  ];

  it.each(outcomeMappings)("maps a ledger %s outcome onto %s", async (outcome, code) => {
    h.journal.run(
      `INSERT INTO operation_ledger (owner_id, operation_id, kind, session_id, params_hash,
                                     terminal_outcome, created_at)
            VALUES (?, ?, 'exec', ?, ?, ?, ?)`,
      OWNER,
      `op-${outcome}`,
      SESSION,
      // Must match the spec's params hash for the replay to be accepted.
      hashParams({ a: 1 }),
      outcome,
      h.clock.now(),
    );

    let thrown: unknown;
    try {
      await h.runner.run(specFor(`op-${outcome}`));
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe(code);
    expect(exception.terminalOutcome).toBe(outcome);
    expect(exception.wire.details).toMatchObject({ artifactsExpired: true });
  });

  it("still reports operation-conflict for a params mismatch", async () => {
    await pruneAfterSuccess("op-expired-conflict");
    const effect = vi.fn(() => ({ ok: true }) as const);

    let thrown: unknown;
    try {
      await h.runner.run({ ...specFor("op-expired-conflict", { a: 999 }), effect });
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("operation-conflict");
    expect(exception.wire.details).toMatchObject({ operationId: "op-expired-conflict" });
    expect(effect).not.toHaveBeenCalled();
  });

  it("reports operation-conflict for a kind mismatch against the ledger", async () => {
    await pruneAfterSuccess("op-expired-kind");
    await expect(
      h.runner.run({ ...specFor("op-expired-kind"), kind: "stop" }),
    ).rejects.toMatchObject({ wire: { code: "operation-conflict" } });
  });

  it("makes the operation id reusable once the ledger row expires", async () => {
    await pruneAfterSuccess("op-reusable");
    h.clock.advance(DEFAULT_LEDGER_RETENTION_DAYS * DAY_MS);
    pruneOperations(h.journal, h.clock);
    expect(ledgerRow("op-reusable")).toBeUndefined();

    const effect = vi.fn(() => ({ fresh: true }) as const);
    const outcome = await h.runner.run({ ...specFor("op-reusable"), effect });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(outcome.replayed).toBe(false);
    expect(outcome.value).toEqual({ fresh: true });
    expect(readOperation(h.journal, OWNER, "op-reusable")?.state).toBe("succeeded");
  });
});

/**
 * Permission enforcement, §8.7 attenuation, and fence advancement.
 * SPEC.md §6 key rules, §8.7 [R1-3].
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Permission } from "@sandboxd/protocol";
import { PERMISSIONS, READ_ONLY_PERMISSIONS, WRITE_PERMISSIONS } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import {
  advanceFence,
  assertWithinParent,
  attenuate,
  currentGeneration,
  derivePolicy,
  hasPermission,
  intersectPolicy,
  isStaleGeneration,
  isWithinParent,
  isWritePermission,
  requirePermission,
} from "../src/refs/permissions.js";
import { OWNER, createHarness, deferred, insertSandbox, tick } from "./helpers.js";
import type { Harness } from "./helpers.js";

const SESSION = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ALL: Permission[] = [...PERMISSIONS];

let h: Harness;

beforeEach(() => {
  h = createHarness();
  insertSandbox(h.journal, { sessionId: SESSION, fencingGeneration: 1 });
});

afterEach(() => {
  h.dispose();
});

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire.code;
    throw error;
  }
  return "ok";
}

// --------------------------------------------------------------------------

describe("policy helpers (§6 closed permission set)", () => {
  it("splits the closed set into read and write halves", () => {
    expect([...READ_ONLY_PERMISSIONS, ...WRITE_PERMISSIONS].sort()).toEqual([...ALL].sort());
    // §8.7: "`cancel` is a write."
    expect(isWritePermission("command.cancel")).toBe(true);
    expect(isWritePermission("command.read")).toBe(false);
  });

  it("tests membership and intersects", () => {
    expect(hasPermission(["inspect", "exec"], "exec")).toBe(true);
    expect(hasPermission(["inspect"], "exec")).toBe(false);
    expect(intersectPolicy(["inspect", "exec"], ["exec", "lifecycle"])).toEqual(["exec"]);
    expect(intersectPolicy([], ALL)).toEqual([]);
  });

  it("never lets a derived target exceed its parent (§6 [R1-2])", () => {
    expect(derivePolicy(["command.read"], ["command.read", "command.cancel"])).toEqual([
      "command.read",
    ]);
    expect(isWithinParent(ALL, ["exec"])).toBe(true);
    expect(isWithinParent(["inspect"], ["exec"])).toBe(false);
    expect(() => assertWithinParent(ALL, ["exec"])).not.toThrow();
    expect(codeOf(() => assertWithinParent(["inspect"], ["exec"]))).toBe("invalid-reference");
  });
});

describe("attenuation (§8.7)", () => {
  it("recognizes a stale generation", () => {
    expect(isStaleGeneration(1, 2)).toBe(true);
    expect(isStaleGeneration(2, 2)).toBe(false);
    expect(isStaleGeneration(3, 2)).toBe(false);
  });

  it("leaves a current ref untouched", () => {
    expect(attenuate(ALL, 2, 2)).toEqual(ALL);
  });

  it("intersects a stale ref with the read subset", () => {
    // §8.7: "attenuated to its read subset (`inspect`, `command.read`,
    // `events`, `workspace.read`)".
    expect(attenuate(ALL, 1, 2).sort()).toEqual([...READ_ONLY_PERMISSIONS].sort());
    expect(attenuate(["exec", "lifecycle"], 1, 2)).toEqual([]);
    expect(attenuate(["inspect", "exec"], 1, 2)).toEqual(["inspect"]);
  });
});

describe("requirePermission", () => {
  interface Row {
    readonly label: string;
    readonly policy: Permission[];
    readonly refGeneration: number;
    readonly currentGeneration: number;
    readonly permission: Permission;
    readonly expected: "ok" | "fenced" | "invalid-reference";
  }

  const rows: readonly Row[] = [
    {
      label: "current ref, granted write",
      policy: ALL,
      refGeneration: 1,
      currentGeneration: 1,
      permission: "lifecycle",
      expected: "ok",
    },
    {
      label: "current ref, granted read",
      policy: ["inspect"],
      refGeneration: 1,
      currentGeneration: 1,
      permission: "inspect",
      expected: "ok",
    },
    {
      label: "current ref, permission never granted",
      policy: ["inspect"],
      refGeneration: 1,
      currentGeneration: 1,
      permission: "exec",
      expected: "invalid-reference",
    },
    {
      label: "stale ref, read still allowed",
      policy: ALL,
      refGeneration: 1,
      currentGeneration: 2,
      permission: "inspect",
      expected: "ok",
    },
    {
      label: "stale ref, write lost to attenuation",
      policy: ALL,
      refGeneration: 1,
      currentGeneration: 2,
      permission: "lifecycle",
      expected: "fenced",
    },
    {
      label: "stale ref, cancel is a write",
      policy: ALL,
      refGeneration: 1,
      currentGeneration: 2,
      permission: "command.cancel",
      expected: "fenced",
    },
    {
      label: "stale ref, write that was never granted is still fenced",
      policy: ["inspect"],
      refGeneration: 1,
      currentGeneration: 2,
      permission: "exec",
      expected: "fenced",
    },
    {
      label: "stale ref, read that was never granted",
      policy: ["inspect"],
      refGeneration: 1,
      currentGeneration: 2,
      permission: "workspace.read",
      expected: "invalid-reference",
    },
    {
      label: "ref from a future generation is not stale",
      policy: ALL,
      refGeneration: 5,
      currentGeneration: 2,
      permission: "lifecycle",
      expected: "ok",
    },
  ];

  it.each(rows.map((row) => [row.label, row] as const))("%s", (_label, row: Row) => {
    expect(
      codeOf(() =>
        requirePermission({
          policy: row.policy,
          refGeneration: row.refGeneration,
          currentGeneration: row.currentGeneration,
          permission: row.permission,
        }),
      ),
    ).toBe(row.expected);
  });

  it("names the internal reason without leaking it to the wire", () => {
    try {
      requirePermission({
        policy: ["inspect"],
        refGeneration: 1,
        currentGeneration: 1,
        permission: "exec",
      });
    } catch (error) {
      const exception = error as SandboxdException;
      expect(exception.internalReason).toBe("permission-not-granted");
      expect(JSON.stringify(exception.wire)).not.toContain("permission");
    }
  });
});

// --------------------------------------------------------------------------

describe("advanceFence (§8.7 [R1-3])", () => {
  it("increments the generation and journals it", async () => {
    expect(await advanceFence(h, SESSION)).toBe(2);
    expect(currentGeneration(h.journal, SESSION)).toBe(2);
    expect(await advanceFence(h, SESSION)).toBe(3);

    const events = h.journal.queryAll<{ kind: string; detail_json: string }>(
      `SELECT kind, detail_json FROM events WHERE session_id = ? ORDER BY seq`,
      SESSION,
    );
    expect(events.map((event) => event.kind)).toEqual(["fence-advanced", "fence-advanced"]);
    expect(JSON.parse(events[0]!.detail_json)).toEqual({ from: 1, to: 2 });
  });

  it("writes no revoked_at [rev-1]", async () => {
    h.journal.run(
      `INSERT INTO sturdy_refs (ref_hash, kind, session_id, command_id, owner_id, policy_json,
                                fencing_generation, created_at, expires_at, revoked_at)
            VALUES ('h1', 'session', ?, NULL, ?, '["inspect"]', 1, 0, NULL, NULL)`,
      SESSION,
      OWNER,
    );
    await advanceFence(h, SESSION);
    expect(
      h.journal.queryOne<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM sturdy_refs WHERE ref_hash = 'h1'`,
      )?.revoked_at,
    ).toBeNull();
  });

  it("takes the session mutex, so it queues behind in-flight work (§8.3)", async () => {
    const gate = deferred();
    const order: string[] = [];
    const holder = h.mutex.withSessionLock(SESSION, async () => {
      order.push("operation-start");
      await gate.promise;
      order.push("operation-end");
    });

    const fence = advanceFence(h, SESSION).then((generation) => {
      order.push("fence");
      return generation;
    });

    await tick();
    expect(order).toEqual(["operation-start"]);
    expect(currentGeneration(h.journal, SESSION)).toBe(1);

    gate.resolve();
    await holder;
    expect(await fence).toBe(2);
    expect(order).toEqual(["operation-start", "operation-end", "fence"]);
  });

  it("reports invalid-reference for an unknown session", async () => {
    await expect(advanceFence(h, "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz")).rejects.toMatchObject({
      wire: { code: "invalid-reference" },
    });
  });

  it("refuses a destroyed sandbox with invalid-state", async () => {
    h.journal.run(`UPDATE sandboxes SET state = 'destroyed' WHERE session_id = ?`, SESSION);
    await expect(advanceFence(h, SESSION)).rejects.toMatchObject({
      wire: { code: "invalid-state" },
    });
  });

  it("is allowed while a sandbox is transitional (authority management, not a mutation)", async () => {
    h.journal.run(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`, SESSION);
    await expect(advanceFence(h, SESSION)).resolves.toBe(2);
  });

  it("reports the live generation, or undefined once the row is pruned", () => {
    expect(currentGeneration(h.journal, SESSION)).toBe(1);
    h.journal.run(`DELETE FROM sandboxes WHERE session_id = ?`, SESSION);
    expect(currentGeneration(h.journal, SESSION)).toBeUndefined();
  });
});

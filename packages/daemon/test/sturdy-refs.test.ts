/**
 * Sturdy references. SPEC.md §8.6, §6 key rules, §6.1 [R1-1, R1-12], §13.
 */

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PERMISSIONS, SturdyRefSchema } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import {
  generateRefSecret,
  mintRef,
  refHash,
  refLogPrefix,
  resolveRef,
  revokeExpiredRefs,
  revokeRef,
  revokeSessionRefs,
} from "../src/refs/sturdy-refs.js";
import { OWNER, createHarness, insertSandbox } from "./helpers.js";
import type { Harness } from "./helpers.js";

const SESSION = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMAND = "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW = 1_000_000;

let h: Harness;

beforeEach(() => {
  h = createHarness();
  insertSandbox(h.journal, { sessionId: SESSION, fencingGeneration: 1 });
});

afterEach(() => {
  h.dispose();
});

function mintSession(overrides: Partial<Parameters<typeof mintRef>[1]> = {}) {
  return h.journal.withTx((db) =>
    mintRef(db, {
      kind: "session",
      sessionId: SESSION,
      ownerId: OWNER,
      policy: [...PERMISSIONS],
      fencingGeneration: 1,
      now: NOW,
      ...overrides,
    }),
  );
}

function resolve(ref: string | number, ownerId = OWNER, now = NOW) {
  return resolveRef(h.journal.db, String(ref), ownerId, now);
}

function wireOf(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire;
    throw error;
  }
  throw new Error("expected a SandboxdException");
}

// --------------------------------------------------------------------------

describe("mint (§8.6)", () => {
  it("returns an `sr_` secret the protocol accepts and stores only its hash", () => {
    const minted = mintSession();

    expect(SturdyRefSchema.safeParse(minted.ref).success).toBe(true);
    expect(minted.ref.startsWith("sr_")).toBe(true);
    expect(minted.refHash).toBe(refHash(minted.ref));

    const row = h.journal.queryOne<{ readonly [key: string]: string | number | null }>(
      `SELECT * FROM sturdy_refs WHERE ref_hash = ?`,
      minted.refHash,
    );
    expect(row).toBeDefined();
    // The secret itself appears nowhere.
    expect(JSON.stringify(row)).not.toContain(minted.ref.slice(3));
    for (const table of ["sturdy_refs", "operations", "events", "sandboxes"]) {
      expect(JSON.stringify(h.journal.queryAll(`SELECT * FROM ${table}`))).not.toContain(
        minted.ref.slice(3),
      );
    }
  });

  it("keeps the secret out of the database file on disk", () => {
    const minted = mintSession();
    h.journal.checkpointTruncate();
    const bytes = readFileSync(h.journal.path);
    expect(bytes.includes(Buffer.from(minted.ref.slice(3), "utf8"))).toBe(false);
  });

  it("produces distinct secrets", () => {
    const secrets = new Set<string>();
    for (let i = 0; i < 200; i += 1) secrets.add(generateRefSecret());
    expect(secrets.size).toBe(200);
  });

  it("stores the policy sorted and round-trips it", () => {
    const minted = mintSession({ policy: ["lifecycle", "inspect"] });
    expect(resolve(minted.ref).policy).toEqual(["inspect", "lifecycle"]);
  });

  it("rejects an empty or duplicated policy (protocol schema)", () => {
    expect(() => mintSession({ policy: [] as never })).toThrow();
    expect(() => mintSession({ policy: ["inspect", "inspect"] as never })).toThrow();
  });

  it("requires a commandId for a command ref and ignores one for a session ref", () => {
    expect(() => mintSession({ kind: "command", commandId: null })).toThrow(TypeError);

    const sessionRef = mintSession({ commandId: COMMAND });
    expect(resolve(sessionRef.ref).commandId).toBeNull();

    const commandRef = mintSession({
      kind: "command",
      commandId: COMMAND,
      policy: ["command.read", "command.cancel"],
    });
    const resolved = resolve(commandRef.ref);
    expect(resolved.kind).toBe("command");
    expect(resolved.commandId).toBe(COMMAND);
  });

  it("defaults to no time-based expiry", () => {
    expect(resolve(mintSession().ref).expiresAt).toBeNull();
  });
});

// --------------------------------------------------------------------------

describe("resolve (§8.6 hash → owner → revocation → expiry)", () => {
  it("round-trips every stored field", () => {
    const minted = mintSession({ fencingGeneration: 3, expiresAt: NOW + 5_000 });
    const resolved = resolve(minted.ref);
    expect(resolved).toEqual({
      refHash: minted.refHash,
      kind: "session",
      sessionId: SESSION,
      commandId: null,
      ownerId: OWNER,
      policy: [...PERMISSIONS].sort(),
      fencingGeneration: 3,
      createdAt: NOW,
      expiresAt: NOW + 5_000,
      revokedAt: null,
    });
  });

  it("is NOT a failure for a stale fencing generation (§8.6, §8.7)", () => {
    const minted = mintSession({ fencingGeneration: 1 });
    h.journal.run(`UPDATE sandboxes SET fencing_generation = 9 WHERE session_id = ?`, SESSION);

    // "A ref from an older fencing generation restores *successfully*".
    const resolved = resolve(minted.ref);
    expect(resolved.fencingGeneration).toBe(1);
    expect(resolved.policy).toEqual([...PERMISSIONS].sort());
  });

  // §6 key rules: "Every restore failure — unknown, malformed, wrong owner,
  // expired, revoked — returns the single error `invalid-reference`."
  it("returns a byte-identical invalid-reference for every failure mode", () => {
    const live = mintSession();

    const revoked = mintSession();
    h.journal.withTx((db) => revokeRef(db, revoked.refHash, NOW));

    const expired = mintSession({ expiresAt: NOW - 1 });

    const failures: ReadonlyArray<[label: string, run: () => unknown]> = [
      ["not a string", () => resolve(42)],
      ["empty string", () => resolve("")],
      ["missing prefix", () => resolve("A".repeat(43))],
      ["wrong prefix", () => resolve(`xr_${"A".repeat(43)}`)],
      ["too short", () => resolve(`sr_${"A".repeat(42)}`)],
      ["too long", () => resolve(`sr_${"A".repeat(44)}`)],
      ["non-base64url charset", () => resolve(`sr_${"!".repeat(43)}`)],
      ["unknown ref", () => resolve(generateRefSecret())],
      ["wrong owner", () => resolve(live.ref, "someone-else")],
      ["revoked", () => resolve(revoked.ref)],
      ["expired", () => resolve(expired.ref)],
    ];

    const wires = failures.map(([, run]) => wireOf(run));
    const expected = JSON.stringify({
      code: "invalid-reference",
      message: "The reference is not usable.",
      retryable: false,
    });
    for (const [index, wire] of wires.entries()) {
      expect(JSON.stringify(wire), failures[index]![0]).toBe(expected);
    }
    // And the sanity check that the live ref does resolve.
    expect(resolve(live.ref).sessionId).toBe(SESSION);
  });

  it("expires exactly at the boundary instant", () => {
    const minted = mintSession({ expiresAt: NOW });
    expect(() => resolve(minted.ref, OWNER, NOW - 1)).not.toThrow();
    expect(() => resolve(minted.ref, OWNER, NOW)).toThrow(SandboxdException);
  });

  it("distinguishes failures only internally", () => {
    const live = mintSession();
    const reasons = new Set<string | undefined>();
    for (const run of [
      () => resolve("nope"),
      () => resolve(generateRefSecret()),
      () => resolve(live.ref, "other"),
    ]) {
      try {
        run();
      } catch (error) {
        reasons.add((error as SandboxdException).internalReason);
      }
    }
    expect(reasons).toEqual(new Set(["ref-malformed", "ref-unknown", "ref-wrong-owner"]));
  });
});

// --------------------------------------------------------------------------

describe("revocation (§8.5, §8.6 [rev-1], §13)", () => {
  it("revokes every ref of a session and is idempotent", () => {
    const a = mintSession();
    const b = mintSession({ kind: "command", commandId: COMMAND, policy: ["command.read"] });
    insertSandbox(h.journal, { sessionId: "sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb" });
    const other = mintSession({ sessionId: "sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb" });

    const revoked = h.journal.withTx((db) => revokeSessionRefs(db, SESSION, NOW + 1));
    expect(revoked).toBe(2);
    expect(() => resolve(a.ref)).toThrow(SandboxdException);
    expect(() => resolve(b.ref)).toThrow(SandboxdException);
    expect(resolve(other.ref).sessionId).toBe("sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb");

    expect(h.journal.withTx((db) => revokeSessionRefs(db, SESSION, NOW + 2))).toBe(0);
  });

  it("revokes a single ref explicitly", () => {
    const a = mintSession();
    const b = mintSession();
    expect(h.journal.withTx((db) => revokeRef(db, a.refHash, NOW))).toBe(true);
    expect(h.journal.withTx((db) => revokeRef(db, a.refHash, NOW))).toBe(false);
    expect(() => resolve(a.ref)).toThrow(SandboxdException);
    expect(resolve(b.ref).revokedAt).toBeNull();
  });

  it("revokes only refs whose own expiry has passed", () => {
    const past = mintSession({ expiresAt: NOW - 1 });
    const future = mintSession({ expiresAt: NOW + 10_000 });
    const never = mintSession();

    expect(h.journal.withTx((db) => revokeExpiredRefs(db, NOW))).toBe(1);
    expect(
      h.journal.queryOne<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM sturdy_refs WHERE ref_hash = ?`,
        past.refHash,
      )?.revoked_at,
    ).toBe(NOW);
    for (const ref of [future, never]) {
      expect(
        h.journal.queryOne<{ revoked_at: number | null }>(
          `SELECT revoked_at FROM sturdy_refs WHERE ref_hash = ?`,
          ref.refHash,
        )?.revoked_at,
      ).toBeNull();
    }
  });
});

// --------------------------------------------------------------------------

describe("logging (§6.1, §8.6)", () => {
  it("exposes only a 6-char hash prefix", () => {
    const minted = mintSession();
    const prefix = refLogPrefix(minted.ref);
    expect(prefix).toHaveLength(6);
    expect(prefix).toMatch(/^[0-9a-f]{6}$/u);
    // Derived from the hash, never from the secret body.
    expect(prefix).toBe(minted.refHash.slice(0, 6));
    expect(prefix).not.toBe(minted.ref.slice(3, 9));
  });

  it("is stable for one ref and different across refs", () => {
    const a = mintSession();
    const b = mintSession();
    expect(refLogPrefix(a.ref)).toBe(refLogPrefix(a.ref));
    expect(refLogPrefix(a.ref)).not.toBe(refLogPrefix(b.ref));
  });
});

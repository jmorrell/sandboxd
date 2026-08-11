/** The dev grant. SPEC.md §12 [R1-8], §6.1. */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SandboxdException } from "../src/errors.js";
import {
  DEV_PRINCIPAL,
  GRANT_LENGTH,
  authenticateGrant,
  ensureDevGrant,
  generateGrant,
  grantLogPrefix,
  grantModeIsTight,
  grantPath,
  isWellFormedGrant,
  readDevGrant,
} from "../src/auth/grant.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sandboxd-grant-"));
  roots.push(root);
  return root;
}

function wireOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof SandboxdException) return JSON.stringify(error.wire);
    throw error;
  }
  throw new Error("expected a SandboxdException");
}

describe("grant format (§12)", () => {
  it("generates exactly 43 base64url characters (32 bytes)", () => {
    for (let i = 0; i < 100; i += 1) {
      const grant = generateGrant();
      expect(grant).toHaveLength(GRANT_LENGTH);
      expect(grant).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(isWellFormedGrant(grant)).toBe(true);
    }
  });

  it("is crypto-random", () => {
    const grants = new Set<string>();
    for (let i = 0; i < 200; i += 1) grants.add(generateGrant());
    expect(grants.size).toBe(200);
  });

  const malformed: ReadonlyArray<[label: string, value: unknown]> = [
    ["empty", ""],
    ["42 chars", "a".repeat(42)],
    ["44 chars", "a".repeat(44)],
    ["base64 padding", `${"a".repeat(42)}=`],
    ["standard base64 '+'", `${"a".repeat(42)}+`],
    ["standard base64 '/'", `${"a".repeat(42)}/`],
    ["not a string", 12345],
    ["null", null],
  ];

  it.each(malformed)("rejects %s", (_label, value) => {
    expect(isWellFormedGrant(value)).toBe(false);
  });
});

describe("grant file lifecycle (§12, §8.1 [R1-11])", () => {
  it("creates the file 0600 on first start and reuses it afterwards", () => {
    const root = tempRoot();
    const first = ensureDevGrant(root);

    expect(isWellFormedGrant(first)).toBe(true);
    expect(existsSync(grantPath(root))).toBe(true);
    expect(readFileSync(grantPath(root), "utf8")).toBe(first);
    if (process.platform !== "win32") {
      expect(statSync(grantPath(root)).mode & 0o777).toBe(0o600);
      expect(grantModeIsTight(root)).toBe(true);
    }

    // Second start must not rotate the secret — that would lock out clients.
    expect(ensureDevGrant(root)).toBe(first);
    expect(readDevGrant(root)).toBe(first);
  });

  it("reports a loose mode", () => {
    if (process.platform === "win32") return;
    const root = tempRoot();
    ensureDevGrant(root);
    chmodSync(grantPath(root), 0o644);
    expect(grantModeIsTight(root)).toBe(false);
  });

  it("refuses a symlinked grant path", () => {
    const root = tempRoot();
    const decoy = join(root, "decoy");
    writeFileSync(decoy, generateGrant());
    symlinkSync(decoy, grantPath(root));
    expect(() => ensureDevGrant(root)).toThrow(SandboxdException);
  });

  it("refuses a malformed grant file rather than silently regenerating", () => {
    const root = tempRoot();
    writeFileSync(grantPath(root), "not-a-grant", { mode: 0o600 });
    let thrown: unknown;
    try {
      ensureDevGrant(root);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SandboxdException);
    expect((thrown as SandboxdException).wire.code).toBe("backend-failure");
    expect((thrown as SandboxdException).internalReason).toBe("dev-grant-malformed");
  });

  it("tolerates a trailing newline in the file", () => {
    const root = tempRoot();
    const grant = generateGrant();
    writeFileSync(grantPath(root), `${grant}\n`, { mode: 0o600 });
    expect(readDevGrant(root)).toBe(grant);
  });
});

describe("authenticate (§12 [R1-8])", () => {
  it("returns the dev principal for the right grant", () => {
    const grant = generateGrant();
    expect(authenticateGrant(grant, grant)).toBe(DEV_PRINCIPAL);
  });

  it("rejects the wrong grant of the right length", () => {
    const expected = generateGrant();
    let other = generateGrant();
    while (other === expected) other = generateGrant();
    expect(() => authenticateGrant(expected, other)).toThrow(SandboxdException);
  });

  it("rejects a near-miss differing in one character", () => {
    const expected = generateGrant();
    const flipped = `${expected.slice(0, 42)}${expected.at(42) === "A" ? "B" : "A"}`;
    expect(flipped).toHaveLength(GRANT_LENGTH);
    expect(() => authenticateGrant(expected, flipped)).toThrow(SandboxdException);
  });

  it("returns a byte-identical invalid-reference for every failure", () => {
    const expected = generateGrant();
    const wires = [
      wireOf(() => authenticateGrant(expected, "")),
      wireOf(() => authenticateGrant(expected, "a".repeat(42))),
      wireOf(() => authenticateGrant(expected, "a".repeat(44))),
      wireOf(() => authenticateGrant(expected, `${"a".repeat(42)}=`)),
      wireOf(() => authenticateGrant(expected, 12345)),
      wireOf(() => authenticateGrant(expected, generateGrant())),
    ];
    const canonical = JSON.stringify({
      code: "invalid-reference",
      message: "The reference is not usable.",
      retryable: false,
    });
    for (const wire of wires) expect(wire).toBe(canonical);
  });

  it("distinguishes malformed from mismatched only internally", () => {
    const expected = generateGrant();
    const reasons = new Set<string | undefined>();
    for (const presented of ["short", generateGrant()]) {
      try {
        authenticateGrant(expected, presented);
      } catch (error) {
        reasons.add((error as SandboxdException).internalReason);
      }
    }
    expect(reasons).toEqual(new Set(["grant-malformed", "grant-mismatch"]));
  });
});

describe("logging (§6.1)", () => {
  it("exposes only a 6-char hash prefix, never the secret", () => {
    const grant = generateGrant();
    const prefix = grantLogPrefix(grant);
    expect(prefix).toHaveLength(6);
    expect(prefix).toMatch(/^[0-9a-f]{6}$/u);
    expect(prefix).not.toBe(grant.slice(0, 6));
    expect(grantLogPrefix(grant)).toBe(prefix);
    expect(grantLogPrefix(generateGrant())).not.toBe(prefix);
  });
});

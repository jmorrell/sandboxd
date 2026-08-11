/** Display-name generation. SPEC.md §7. */

import { describe, expect, it, vi } from "vitest";

import { DisplayNameSchema } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import { ADJECTIVES } from "../src/naming/adjectives.js";
import {
  DEFAULT_NAME_ATTEMPTS,
  RandomNameSource,
  pickUniqueDisplayName,
} from "../src/naming/display-names.js";
import { NOUNS } from "../src/naming/nouns.js";
import { machineNameFor } from "../src/sandboxes/naming.js";

describe("word lists (§7 curated, in-repo)", () => {
  const lists: ReadonlyArray<[label: string, words: readonly string[]]> = [
    ["adjectives", ADJECTIVES],
    ["nouns", NOUNS],
  ];

  it.each(lists)("%s are lowercase, unique and sorted", (_label, words) => {
    expect(words.length).toBeGreaterThan(100);
    expect(new Set(words).size).toBe(words.length);
    for (const word of words) {
      expect(word).toMatch(/^[a-z]{2,24}$/u);
    }
    expect([...words].sort()).toEqual([...words]);
  });
});

describe("RandomNameSource", () => {
  const source = new RandomNameSource();

  it("produces names the protocol accepts", () => {
    for (let i = 0; i < 500; i += 1) {
      const name = source.displayName();
      expect(DisplayNameSchema.safeParse(name).success).toBe(true);
    }
  });

  it("draws both words from the curated lists and a 4-char base32 suffix", () => {
    for (let i = 0; i < 200; i += 1) {
      const parts = source.displayName().split("-");
      expect(parts).toHaveLength(3);
      expect(ADJECTIVES).toContain(parts[0]);
      expect(NOUNS).toContain(parts[1]);
      expect(parts[2]).toMatch(/^[a-z2-7]{4}$/u);
    }
  });

  it("derives a valid machine name (§7 `sbx-<displayName>`)", () => {
    const name = source.displayName();
    expect(machineNameFor(name)).toBe(`sbx-${name}`);
  });

  it("is crypto-random: 500 draws collide rarely", () => {
    const names = new Set<string>();
    for (let i = 0; i < 500; i += 1) names.add(source.displayName());
    // Space is ~5e10; 500 draws colliding at all would be extraordinary.
    expect(names.size).toBe(500);
  });

  it("reports its name space", () => {
    expect(source.space).toBe(ADJECTIVES.length * NOUNS.length * 32 ** 4);
  });

  it("accepts custom word lists and rejects empty ones", () => {
    const custom = new RandomNameSource({ adjectives: ["tiny"], nouns: ["moth"] });
    expect(custom.displayName()).toMatch(/^tiny-moth-[a-z2-7]{4}$/u);
    expect(() => new RandomNameSource({ adjectives: [] })).toThrow(RangeError);
    expect(() => new RandomNameSource({ nouns: [] })).toThrow(RangeError);
  });
});

describe("pickUniqueDisplayName (§7 unique in the journal)", () => {
  it("returns the first free name", () => {
    const source = new RandomNameSource();
    const isTaken = vi.fn(() => false);
    const name = pickUniqueDisplayName(source, isTaken);
    expect(DisplayNameSchema.safeParse(name).success).toBe(true);
    expect(isTaken).toHaveBeenCalledTimes(1);
  });

  it("retries past taken names", () => {
    const source = new RandomNameSource();
    let calls = 0;
    const name = pickUniqueDisplayName(source, () => {
      calls += 1;
      return calls < 4;
    });
    expect(calls).toBe(4);
    expect(DisplayNameSchema.safeParse(name).success).toBe(true);
  });

  it("gives up after the bounded attempts with backend-failure", () => {
    const source = new RandomNameSource();
    const isTaken = vi.fn(() => true);
    let thrown: unknown;
    try {
      pickUniqueDisplayName(source, isTaken, 5);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SandboxdException);
    expect((thrown as SandboxdException).wire.code).toBe("backend-failure");
    expect((thrown as SandboxdException).internalReason).toBe("display-name-exhausted");
    expect(isTaken).toHaveBeenCalledTimes(5);
  });

  it("defaults to a bounded attempt count", () => {
    expect(DEFAULT_NAME_ATTEMPTS).toBeGreaterThan(0);
    const isTaken = vi.fn(() => true);
    expect(() => pickUniqueDisplayName(new RandomNameSource(), isTaken)).toThrow(SandboxdException);
    expect(isTaken).toHaveBeenCalledTimes(DEFAULT_NAME_ATTEMPTS);
  });
});

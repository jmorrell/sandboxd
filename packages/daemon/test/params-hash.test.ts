/**
 * SPEC.md §8.2 canonical `params_hash`, and the §8.1 [rev-8] invariant that
 * environment *values* are covered by the hash but never persisted.
 */

import { describe, expect, it } from "vitest";

import { SandboxdException } from "../src/errors.js";
import { BYTES_TAG, canonicalJson, envNames, hashParams } from "../src/journal/params-hash.js";

type CanonicalTestValue =
  | null
  | boolean
  | number
  | string
  | undefined
  | bigint
  | symbol
  | Uint8Array
  | ArrayBuffer
  | Date
  | Map<string, string>
  | Set<string>
  | (() => number)
  | object;

interface CyclicFixture {
  a: number;
  self?: CyclicFixture;
}

describe("canonicalJson", () => {
  const equivalentPairs: ReadonlyArray<
    [label: string, a: CanonicalTestValue, b: CanonicalTestValue]
  > = [
    ["key order is irrelevant", { a: 1, b: 2 }, { b: 2, a: 1 }],
    [
      "nested key order is irrelevant",
      { outer: { z: 1, a: { m: 1, b: 2 } } },
      { outer: { a: { b: 2, m: 1 }, z: 1 } },
    ],
    ["undefined-valued properties are absent", { a: 1 }, { a: 1, b: undefined }],
    ["negative zero canonicalizes to zero", { a: -0 }, { a: 0 }],
    ["empty containers", { a: [], b: {} }, { b: {}, a: [] }],
  ];

  it.each(equivalentPairs)("%s", (_label, a, b) => {
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(hashParams(a)).toBe(hashParams(b));
  });

  const distinctPairs: ReadonlyArray<
    [label: string, a: CanonicalTestValue, b: CanonicalTestValue]
  > = [
    ["array order matters", [1, 2], [2, 1]],
    ["numbers are not strings", { a: 1 }, { a: "1" }],
    ["null is not absent", { a: null }, {}],
    ["nesting matters", { a: { b: 1 } }, { "a.b": 1 }],
    ["bytes differ from their base64", new Uint8Array([1, 2, 3]), "AQID"],
  ];

  it.each(distinctPairs)("%s", (_label, a, b) => {
    expect(canonicalJson(a)).not.toBe(canonicalJson(b));
    expect(hashParams(a)).not.toBe(hashParams(b));
  });

  const rejected: ReadonlyArray<[label: string, value: CanonicalTestValue]> = [
    ["undefined", undefined],
    ["NaN", { a: Number.NaN }],
    ["Infinity", { a: Number.POSITIVE_INFINITY }],
    ["bigint", { a: 1n }],
    ["symbol", { a: Symbol("s") }],
    ["function", { a: () => 1 }],
    ["Date", { a: new Date(0) }],
    ["Map", { a: new Map() }],
    ["Set", { a: new Set() }],
    ["class instance", { a: new (class Thing {})() }],
    ["undefined array element", [1, undefined, 2]],
    ["sparse array hole", [1, undefined, 2]],
    ["Int32Array", { a: new Int32Array(2) }],
    ["ArrayBuffer", { a: new ArrayBuffer(2) }],
    ["reserved bytes tag", { [BYTES_TAG]: "AQID" }],
  ];

  it.each(rejected)("rejects %s with invalid-argument", (_label, value) => {
    let thrown: unknown;
    try {
      canonicalJson(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SandboxdException);
    if (!(thrown instanceof SandboxdException)) throw new Error("expected SandboxdException");
    expect(thrown.wire.code).toBe("invalid-argument");
  });

  it("rejects a cycle", () => {
    const cyclic: CyclicFixture = { a: 1 };
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(SandboxdException);
  });

  it("encodes Uint8Array as a tagged base64 object", () => {
    expect(canonicalJson(new Uint8Array([0, 255]))).toBe(`{"${BYTES_TAG}":"AP8="}`);
  });

  it("emits sorted keys with no whitespace", () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 4, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":4}],"b":1}');
  });
});

describe("hashParams", () => {
  it("produces a 64-character lowercase hex digest", () => {
    expect(hashParams({ a: 1 })).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("is stable across calls", () => {
    expect(hashParams({ argv: ["node", "-e", "1"] })).toBe(hashParams({ argv: ["node", "-e", "1"] }));
  });

  // SPEC.md §8.1 [rev-8]: "the journal stores env names and the canonical
  // params hash (which covers the values)".
  it("covers env values", () => {
    const base = { argv: ["printenv"], env: { TOKEN: "secret-one" } };
    const changed = { argv: ["printenv"], env: { TOKEN: "secret-two" } };
    expect(hashParams(base)).not.toBe(hashParams(changed));
  });

  it("distinguishes an env name change from an env value change", () => {
    const a = { env: { A: "x" } };
    const b = { env: { B: "x" } };
    const c = { env: { A: "y" } };
    expect(new Set([hashParams(a), hashParams(b), hashParams(c)]).size).toBe(3);
  });
});

describe("envNames", () => {
  it("returns sorted names and no values", () => {
    expect(envNames({ ZED: "v1", ALPHA: "v2" })).toEqual(["ALPHA", "ZED"]);
  });

  it("treats an absent env as empty", () => {
    expect(envNames(undefined)).toEqual([]);
  });
});

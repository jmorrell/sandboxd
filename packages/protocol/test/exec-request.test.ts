import { describe, expect, it } from "vitest";

import {
  ARG_MAX_BYTES,
  ARGV_MAX_ENTRIES,
  ARGV_MAX_TOTAL_BYTES,
  CWD_MAX_BYTES,
  ENV_MAX_ENTRIES,
  ENV_NAME_DENIED_PREFIXES,
  ENV_NAME_DENYLIST,
  ENV_VALUE_MAX_BYTES,
  ExecRequestSchema,
  isDeniedEnvName,
  isWithinWorkspace,
  normalizeAbsolutePath,
  TIMEOUT_SECONDS_MAX,
  utf8ByteLength,
} from "../src/index.js";
import {
  ascii,
  expectAccepts,
  expectRejects,
  NUL,
  twoByte,
  VALID_OPERATION_ID,
  withField,
  without,
} from "./helpers.js";

const BASE = {
  operationId: VALID_OPERATION_ID,
  argv: ["/bin/echo", "hello"],
} as const;

describe("utf8ByteLength (byte bounds are bytes, not characters)", () => {
  it.each([
    ["empty", "", 0],
    ["ascii", "abc", 3],
    ["two-byte", "é", 2],
    ["three-byte", "€", 3],
    ["four-byte (astral)", "😀", 4],
    ["lone high surrogate", "\ud800", 3],
  ])("%s", (_label, value, expected) => {
    expect(utf8ByteLength(value)).toBe(expected);
  });
});

describe("ExecRequest: argv (§9.1)", () => {
  it.each([
    ["a single argument", ["ls"]],
    ["an empty-string argument", ["ls", ""]],
    ["an argument at exactly 8 KiB", [ascii(ARG_MAX_BYTES)]],
    ["a multibyte argument within the byte bound", [twoByte(ARG_MAX_BYTES / 2)]],
    ["argv totalling exactly 128 KiB", Array.from({ length: 16 }, () => ascii(ARG_MAX_BYTES))],
    ["the maximum entry count", Array.from({ length: ARGV_MAX_ENTRIES }, () => "x")],
  ])("accepts %s", (_label, argv) => {
    expectAccepts(ExecRequestSchema, withField(BASE, { argv }));
  });

  it.each([
    ["an empty argv", []],
    ["a NUL in an argument", ["ls", `a${NUL}b`]],
    ["a NUL as the whole argument", [NUL]],
    ["an argument one byte over 8 KiB", [ascii(ARG_MAX_BYTES + 1)]],
    [
      "a multibyte argument whose CHARACTER length is 8192 but byte length is 16384",
      [twoByte(ARG_MAX_BYTES)],
    ],
    [
      "argv one byte over the 128 KiB total",
      [...Array.from({ length: 16 }, () => ascii(ARG_MAX_BYTES)), "x"],
    ],
    ["one entry over the entry cap", Array.from({ length: ARGV_MAX_ENTRIES + 1 }, () => "x")],
    ["a non-string entry", ["ls", 1]],
    ["a non-array argv", "ls"],
  ])("rejects %s", (_label, argv) => {
    expectRejects(ExecRequestSchema, withField(BASE, { argv }));
  });

  it("the multibyte rejection is specifically about bytes", () => {
    const arg = twoByte(ARG_MAX_BYTES);
    expect(arg.length).toBe(ARG_MAX_BYTES);
    expect(utf8ByteLength(arg)).toBe(ARG_MAX_BYTES * 2);
    expectRejects(ExecRequestSchema, withField(BASE, { argv: [arg] }));
  });

  it("16 x 8 KiB is exactly the 128 KiB total", () => {
    expect(16 * ARG_MAX_BYTES).toBe(ARGV_MAX_TOTAL_BYTES);
  });
});

describe("ExecRequest: env (§9.1 [R1-10])", () => {
  const env = (value: Record<string, unknown>) => withField(BASE, { env: value });

  it.each([
    ["a conventional name", { FOO: "bar" }],
    ["an underscore-leading name", { _PRIVATE: "1" }],
    ["digits after the first character", { A1_B2: "x" }],
    ["an empty value", { FOO: "" }],
    ["a name at exactly 128 bytes", { [`A${ascii(127, "B")}`]: "x" }],
    ["a value at exactly 8 KiB", { FOO: ascii(ENV_VALUE_MAX_BYTES) }],
    ["exactly 64 entries", Object.fromEntries(Array.from({ length: ENV_MAX_ENTRIES }, (_v, i) => [`VAR_${i}`, "x"]))],
    ["an empty env", {}],
  ])("accepts %s", (_label, value) => {
    expectAccepts(ExecRequestSchema, env(value as Record<string, unknown>));
  });

  it.each([
    ["a lowercase name", { foo: "bar" }],
    ["a digit-leading name", { "1FOO": "bar" }],
    ["a hyphenated name", { "FOO-BAR": "x" }],
    ["a name with a dot", { "FOO.BAR": "x" }],
    ["an empty name", { "": "x" }],
    ["a name over 128 bytes", { [`A${ascii(128, "B")}`]: "x" }],
    ["a NUL in a value", { FOO: `a${NUL}b` }],
    ["a value one byte over 8 KiB", { FOO: ascii(ENV_VALUE_MAX_BYTES + 1) }],
    [
      "a multibyte value whose character length fits but byte length does not",
      { FOO: twoByte(ENV_VALUE_MAX_BYTES) },
    ],
    ["65 entries", Object.fromEntries(Array.from({ length: ENV_MAX_ENTRIES + 1 }, (_v, i) => [`VAR_${i}`, "x"]))],
    ["a non-string value", { FOO: 1 }],
  ])("rejects %s", (_label, value) => {
    expectRejects(ExecRequestSchema, env(value as Record<string, unknown>));
  });

  it.each([...ENV_NAME_DENYLIST])("rejects the denylisted name %s", (name) => {
    expect(isDeniedEnvName(name)).toBe(true);
    expectRejects(ExecRequestSchema, env({ [name]: "x" }));
  });

  it.each([...ENV_NAME_DENIED_PREFIXES])("rejects names with the %s prefix", (prefix) => {
    for (const suffix of ["PRELOAD", "LIBRARY_PATH", "AUDIT", ""]) {
      const name = `${prefix}${suffix}`;
      expect(isDeniedEnvName(name)).toBe(true);
      expectRejects(ExecRequestSchema, env({ [name]: "x" }));
    }
  });

  it.each([
    "LD",
    "LDFLAGS",
    "MY_LD_PRELOAD",
    "PATHS",
    "MYPATH",
    "ENVIRONMENT",
    "IFSX",
    "PS40",
  ])("does not over-block the near-miss name %s", (name) => {
    expect(isDeniedEnvName(name)).toBe(false);
    expectAccepts(ExecRequestSchema, env({ [name]: "x" }));
  });
});

describe("ExecRequest: cwd (§9.1)", () => {
  const cwd = (value: unknown) => withField(BASE, { cwd: value });

  it.each([
    ["the workspace root", "/workspace"],
    ["a trailing slash", "/workspace/"],
    ["a nested path", "/workspace/project/src"],
    ["redundant slashes", "/workspace//project"],
    ["a '.' segment", "/workspace/./project"],
    ["a path at exactly 1 KiB", `/workspace/${ascii(CWD_MAX_BYTES - "/workspace/".length)}`],
    ["a directory literally named 'workspacex' below the root", "/workspace/workspacex"],
  ])("accepts %s", (_label, value) => {
    expectAccepts(ExecRequestSchema, cwd(value));
  });

  it.each([
    ["a parent escape", "/workspace/../etc"],
    ["a parent escape that returns", "/workspace/../workspace"],
    ["a bare '..'", "/.."],
    ["a trailing '..'", "/workspace/.."],
    ["a sibling prefix (/workspacex)", "/workspacex"],
    ["a sibling prefix with a child", "/workspacex/foo"],
    ["a workspace-prefixed sibling", "/workspace-old"],
    ["another absolute root", "/etc/passwd"],
    ["a relative path", "workspace/foo"],
    ["a bare relative dot", "."],
    ["the filesystem root", "/"],
    ["an empty string", ""],
    ["a NUL", `/workspace/a${NUL}b`],
    ["a newline", "/workspace/a\nb"],
    ["a path one byte over 1 KiB", `/workspace/${ascii(CWD_MAX_BYTES)}`],
    ["a non-string", 1],
  ])("rejects %s", (_label, value) => {
    expectRejects(ExecRequestSchema, cwd(value));
  });

  it.each([
    ["/workspace", "/workspace"],
    ["/workspace/", "/workspace"],
    ["/workspace//a///b", "/workspace/a/b"],
    ["/workspace/./a", "/workspace/a"],
    ["/", ""],
  ])("normalizeAbsolutePath(%s)", (input, expected) => {
    expect(normalizeAbsolutePath(input)).toBe(expected === "" ? "/" : expected);
  });

  it("normalizeAbsolutePath returns null for '..' and relative paths", () => {
    expect(normalizeAbsolutePath("/a/../b")).toBeNull();
    expect(normalizeAbsolutePath("a/b")).toBeNull();
  });

  it("isWithinWorkspace does not treat /workspacex as inside", () => {
    expect(isWithinWorkspace("/workspace")).toBe(true);
    expect(isWithinWorkspace("/workspace/a")).toBe(true);
    expect(isWithinWorkspace("/workspacex")).toBe(false);
  });
});

describe("ExecRequest: timeoutSeconds (§9.1) and shape", () => {
  it.each([
    ["1 second", 1],
    ["the 1800 s maximum", TIMEOUT_SECONDS_MAX],
    ["omitted (daemon default)", undefined],
  ])("accepts %s", (_label, timeoutSeconds) => {
    const request =
      timeoutSeconds === undefined ? { ...BASE } : withField(BASE, { timeoutSeconds });
    expectAccepts(ExecRequestSchema, request);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["one over the maximum", TIMEOUT_SECONDS_MAX + 1],
    ["fractional", 1.5],
    ["a numeric string", "60"],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["NaN", Number.NaN],
  ])("rejects %s", (_label, timeoutSeconds) => {
    expectRejects(ExecRequestSchema, withField(BASE, { timeoutSeconds }));
  });

  it("requires operationId (§8.2: every mutation carries one)", () => {
    expectRejects(ExecRequestSchema, without(BASE, "operationId"));
  });

  it("requires argv", () => {
    expectRejects(ExecRequestSchema, without(BASE, "argv"));
  });

  it("rejects unknown keys", () => {
    expectRejects(ExecRequestSchema, withField(BASE, { shell: true }));
    expectRejects(ExecRequestSchema, withField(BASE, { stdin: "data" }));
    expectRejects(ExecRequestSchema, withField(BASE, { pty: true }));
  });

  it("accepts a fully specified request", () => {
    expectAccepts(ExecRequestSchema, {
      operationId: VALID_OPERATION_ID,
      argv: ["node", "--version"],
      env: { NODE_ENV: "test" },
      cwd: "/workspace/project",
      timeoutSeconds: 60,
    });
  });
});

import { describe, expect, it } from "vitest";

import {
  CheckpointIdSchema,
  CommandIdSchema,
  DisplayNameSchema,
  OperationIdSchema,
  SandboxIdSchema,
  STURDY_REF_BODY_LENGTH,
  SturdyRefSchema,
} from "../src/index.js";
import {
  ascii,
  expectAccepts,
  expectRejects,
  NUL,
  VALID_CHECKPOINT_ID,
  VALID_COMMAND_ID,
  VALID_DISPLAY_NAME,
  VALID_SANDBOX_ID,
  VALID_STURDY_REF,
} from "./helpers.js";

const ID_SCHEMAS = [
  { name: "SandboxId (sbx_)", prefix: "sbx", schema: SandboxIdSchema, valid: VALID_SANDBOX_ID },
  { name: "CommandId (cmd_)", prefix: "cmd", schema: CommandIdSchema, valid: VALID_COMMAND_ID },
  {
    name: "CheckpointId (chk_)",
    prefix: "chk",
    schema: CheckpointIdSchema,
    valid: VALID_CHECKPOINT_ID,
  },
] as const;

describe.each(ID_SCHEMAS)("$name", ({ prefix, schema, valid }) => {
  it("accepts a well-formed id", () => {
    expectAccepts(schema, valid);
  });

  it("accepts the full base32 alphabet", () => {
    expectAccepts(schema, `${prefix}_${"abcdefghijklmnopqrst"}${"uvwxyz"}`);
    expectAccepts(schema, `${prefix}_${"234567".repeat(4)}${"22"}`);
  });

  it.each([
    ["missing prefix", "abcdefghijklmnopqrstuvwxyz"],
    ["wrong prefix", `xyz_${ascii(26)}`],
    ["prefix without underscore", `${prefix}${ascii(26)}`],
    ["too short by one", `${prefix}_${ascii(25)}`],
    ["too long by one", `${prefix}_${ascii(27)}`],
    ["uppercase suffix", `${prefix}_${"A".repeat(26)}`],
    ["base32-excluded digit 0", `${prefix}_0${ascii(25)}`],
    ["base32-excluded digit 1", `${prefix}_1${ascii(25)}`],
    ["base32-excluded digit 8", `${prefix}_8${ascii(25)}`],
    ["hyphen in suffix", `${prefix}_-${ascii(25)}`],
    ["trailing newline", `${prefix}_${ascii(26)}\n`],
    ["leading whitespace", ` ${prefix}_${ascii(26)}`],
    ["empty string", ""],
    ["non-string", 12345],
  ])("rejects %s", (_label, value) => {
    expectRejects(schema, value);
  });

  it("rejects the other prefixes", () => {
    for (const other of ID_SCHEMAS) {
      if (other.prefix === prefix) continue;
      expectRejects(schema, other.valid);
    }
  });
});

describe("OperationId (§7: caller-supplied, <= 128 chars)", () => {
  it.each([
    ["single character", "a"],
    ["typical uuid-ish", "01H8ZY2S-7QK4-create"],
    ["printable ASCII punctuation", "op:{}[]/+=~!@#$%^&*()"],
    ["exactly 128 chars", ascii(128)],
  ])("accepts %s", (_label, value) => {
    expectAccepts(OperationIdSchema, value);
  });

  it.each([
    ["empty string", ""],
    ["129 chars", ascii(129)],
    ["embedded NUL", `op${NUL}1`],
    ["newline", "op\n1"],
    ["tab", "op\t1"],
    ["DEL", "op\u007f1"],
    ["non-ASCII", "opé"],
    ["non-string", 7],
  ])("rejects %s", (_label, value) => {
    expectRejects(OperationIdSchema, value);
  });
});

describe("DisplayName (§7: adjective-noun-suffix4)", () => {
  it.each([
    ["canonical", VALID_DISPLAY_NAME],
    ["all-letter suffix", "quiet-badger-abcd"],
    ["all-digit suffix within base32", "quiet-badger-2345"],
    ["single-letter words", "a-b-2345"],
  ])("accepts %s", (_label, value) => {
    expectAccepts(DisplayNameSchema, value);
  });

  it.each([
    ["missing suffix", "brave-otter"],
    ["three-char suffix", "brave-otter-a2b"],
    ["five-char suffix", "brave-otter-a2b3c"],
    ["uppercase word", "Brave-otter-a2b3"],
    ["uppercase suffix", "brave-otter-A2B3"],
    ["digit outside base32 alphabet", "brave-otter-a0b1"],
    ["four segments", "brave-old-otter-a2b3"],
    ["digits in a word", "brave2-otter-a2b3"],
    ["word too long", `${ascii(25)}-otter-a2b3`],
    ["leading hyphen", "-otter-a2b3"],
    ["empty string", ""],
  ])("rejects %s", (_label, value) => {
    expectRejects(DisplayNameSchema, value);
  });
});

describe("SturdyRef (§8.6: sr_<base64url(32 bytes)>)", () => {
  it("body length constant is 43", () => {
    expect(STURDY_REF_BODY_LENGTH).toBe(43);
  });

  it.each([
    ["uppercase body", VALID_STURDY_REF],
    ["mixed base64url alphabet", `sr_${"aA0-_".repeat(8)}${"aaa"}`],
  ])("accepts %s", (_label, value) => {
    expectAccepts(SturdyRefSchema, value);
  });

  it.each([
    ["42 chars", `sr_${"a".repeat(42)}`],
    ["44 chars", `sr_${"a".repeat(44)}`],
    ["padded base64", `sr_${"a".repeat(42)}=`],
    ["standard base64 '+'", `sr_+${"a".repeat(42)}`],
    ["standard base64 '/'", `sr_/${"a".repeat(42)}`],
    ["missing prefix", "a".repeat(43)],
    ["wrong prefix", `rs_${"a".repeat(43)}`],
    ["empty string", ""],
    ["non-string", null],
  ])("rejects %s", (_label, value) => {
    expectRejects(SturdyRefSchema, value);
  });

  it("the accepted body is exactly 43 characters", () => {
    const parsed = SturdyRefSchema.parse(VALID_STURDY_REF);
    expect(parsed.slice("sr_".length)).toHaveLength(STURDY_REF_BODY_LENGTH);
  });
});

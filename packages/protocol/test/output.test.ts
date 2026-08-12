import { describe, expect, it } from "vitest";

import {
  CommandOutputEventSchema,
  CommandOutputSchema,
  ReadOutputRequestSchema,
} from "../src/index.js";

describe("portable command output", () => {
  it("accepts a retained output snapshot", () => {
    expect(
      CommandOutputSchema.parse({ stdout: "out", stderr: "err", retention: "complete" }),
    ).toEqual({ stdout: "out", stderr: "err", retention: "complete" });
  });

  it.each(["complete", "truncated", "unknown"] as const)(
    "accepts retention %s",
    (retention) => {
      expect(CommandOutputSchema.safeParse({ stdout: "", stderr: "", retention }).success).toBe(true);
    },
  );

  it("accepts best-effort stream events without cursors", () => {
    expect(CommandOutputEventSchema.safeParse({ kind: "stdout", text: "hello" }).success).toBe(true);
    expect(CommandOutputEventSchema.safeParse({ kind: "stderr", text: "oops" }).success).toBe(true);
    expect(CommandOutputEventSchema.safeParse({ kind: "stdout", text: "x", sequence: 1 }).success).toBe(false);
  });

  it("bounds a read request", () => {
    expect(ReadOutputRequestSchema.safeParse({}).success).toBe(true);
    expect(ReadOutputRequestSchema.safeParse({ maxBytes: 1024 }).success).toBe(true);
    expect(ReadOutputRequestSchema.safeParse({ maxBytes: 0 }).success).toBe(false);
    expect(ReadOutputRequestSchema.safeParse({ maxBytes: 8 * 1024 * 1024 + 1 }).success).toBe(false);
  });
});

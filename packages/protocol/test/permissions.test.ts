import { describe, expect, it } from "vitest";

import {
  PERMISSIONS,
  PermissionPolicySchema,
  READ_ONLY_PERMISSIONS,
  WRITE_PERMISSIONS,
} from "../src/index.js";
import { expectAccepts, expectRejects } from "./helpers.js";

describe("PermissionPolicy", () => {
  it.each([
    ["the full session-ref permission set", [...PERMISSIONS]],
    ["a command ref's subset", ["command.read", "command.cancel"]],
    ["the read-only attenuation", [...READ_ONLY_PERMISSIONS]],
    ["a single permission", ["inspect"]],
  ])("accepts %s", (_label, value) => {
    expectAccepts(PermissionPolicySchema, value);
  });

  it.each([
    ["an empty policy", []],
    ["a duplicate", ["inspect", "inspect"]],
    ["an unknown permission", ["inspect", "workspace.delete"]],
    ["a wildcard", ["*"]],
    ["a permission with wrong casing", ["Inspect"]],
    ["a dotted near-miss", ["command.list"]],
    ["a string instead of an array", "inspect"],
    ["a set-like object", { inspect: true }],
    ["a nested array", [["inspect"]]],
  ])("rejects %s", (_label, value) => {
    expectRejects(PermissionPolicySchema, value);
  });
});

describe("permission subsets", () => {
  it("read-only and write permissions are disjoint", () => {
    const writes = new Set<string>(WRITE_PERMISSIONS);
    for (const permission of READ_ONLY_PERMISSIONS) {
      expect(writes.has(permission)).toBe(false);
    }
  });

  it("read-only plus write covers the whole closed set", () => {
    expect([...READ_ONLY_PERMISSIONS, ...WRITE_PERMISSIONS].sort()).toEqual(
      [...PERMISSIONS].sort(),
    );
  });

  it("classifies cancel as a write outside the read-only subset", () => {
    expect(READ_ONLY_PERMISSIONS).not.toContain("command.cancel");
    expect(WRITE_PERMISSIONS).toContain("command.cancel");
  });

  it("does not let an attenuated ref regain write permissions", () => {
    for (const permission of ["exec", "workspace.write", "lifecycle"]) {
      expect(READ_ONLY_PERMISSIONS).not.toContain(permission);
    }
  });
});

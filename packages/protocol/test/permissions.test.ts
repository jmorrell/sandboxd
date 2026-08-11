import { describe, expect, it } from "vitest";

import {
  PERMISSIONS,
  PermissionPolicySchema,
  READ_ONLY_PERMISSIONS,
  WRITE_PERMISSIONS,
} from "../src/index.js";
import { expectAccepts, expectRejects } from "./helpers.js";

describe("PermissionPolicy (§6 key rules, §8.6 policy_json)", () => {
  it.each([
    ["the full set (milestone-one session refs)", [...PERMISSIONS]],
    ["a command ref's subset (§6 key rules)", ["command.read", "command.cancel"]],
    ["the §8.7 read-only attenuation", [...READ_ONLY_PERMISSIONS]],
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

  it("§8.7: cancel is a write, so it is never in the read-only subset", () => {
    expect(READ_ONLY_PERMISSIONS).not.toContain("command.cancel");
    expect(WRITE_PERMISSIONS).toContain("command.cancel");
  });

  it("§8.7: an attenuated ref can never regain exec, workspace-write or lifecycle", () => {
    for (const permission of ["exec", "workspace.write", "lifecycle"]) {
      expect(READ_ONLY_PERMISSIONS).not.toContain(permission);
    }
  });
});

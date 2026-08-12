import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { Permission } from "@sandboxd/protocol";
import { PERMISSIONS, READ_ONLY_PERMISSIONS } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import {
  attenuate,
  derivePolicy,
  isWithinParent,
  isWritePermission,
  requirePermission,
} from "../src/refs/permissions.js";

const permissionArbitrary = fc.constantFrom<Permission>(...PERMISSIONS);
const policyArbitrary = fc.subarray([...PERMISSIONS]);

function errorCode(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire.code;
    throw error;
  }
}

describe("permission attenuation properties", () => {
  it("never widens a derived policy", () => {
    fc.assert(
      fc.property(policyArbitrary, policyArbitrary, (parent, requested) => {
        const child = derivePolicy(parent, requested);
        expect(isWithinParent(parent, child)).toBe(true);
        expect(child).toEqual(requested.filter((permission) => parent.includes(permission)));
      }),
      { numRuns: 100 },
    );
  });

  it("stale generations retain only the read subset", () => {
    fc.assert(
      fc.property(policyArbitrary, (policy) => {
        const attenuated = attenuate(policy, 1, 2);
        expect(attenuated.every((permission) => policy.includes(permission))).toBe(true);
        expect(
          attenuated.every((permission) =>
            READ_ONLY_PERMISSIONS.some((readPermission) => readPermission === permission),
          ),
        ).toBe(true);
        expect(attenuate(policy, 2, 2)).toEqual(policy);
        expect(attenuate(policy, 3, 2)).toEqual(policy);
      }),
      { numRuns: 100 },
    );
  });

  it("checks every permission consistently across current and stale refs", () => {
    fc.assert(
      fc.property(policyArbitrary, permissionArbitrary, (policy, permission) => {
        const current = errorCode(() =>
          requirePermission({
            policy,
            refGeneration: 2,
            currentGeneration: 2,
            permission,
          }),
        );
        expect(current).toBe(policy.includes(permission) ? undefined : "invalid-reference");

        const stale = errorCode(() =>
          requirePermission({
            policy,
            refGeneration: 1,
            currentGeneration: 2,
            permission,
          }),
        );
        if (
          READ_ONLY_PERMISSIONS.some((readPermission) => readPermission === permission) &&
          policy.includes(permission)
        ) {
          expect(stale).toBeUndefined();
        } else {
          expect(stale).toBe(isWritePermission(permission) ? "fenced" : "invalid-reference");
        }
      }),
      { numRuns: 100 },
    );
  });
});

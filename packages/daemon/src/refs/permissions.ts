/**
 * Permission enforcement and fencing attenuation.
 *
 * Policies use a closed permission set and every public operation checks its
 * required permission. Derived targets receive only the intersection of the
 * parent's policy and the requested policy.
 *
 * A fencing-generation bump removes write authority dynamically. Every admit
 * compares the reference generation with the journal's current generation;
 * stale references retain only their read permissions. A denied permission
 * on a current reference produces the same opaque `invalid-reference` error as
 * any other unusable reference, preventing permission probes from revealing
 * its policy. A stale reference instead produces `fenced` for every write,
 * whether or not its stored policy included that permission.
 */

import type { Permission, SandboxState } from "@sandboxd/protocol";
import {
  READ_ONLY_PERMISSIONS,
  WRITE_PERMISSIONS,
  createSandboxdError,
} from "@sandboxd/protocol";

import type { Clock } from "../clock.js";
import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import { appendEvent } from "../journal/events.js";
import { requireSandboxRow } from "../sandboxes/rows.js";
import { assertAdmissible } from "../sandboxes/state-machine.js";
import type { SessionMutex } from "../sessions/mutex.js";

const READ_ONLY_SET: ReadonlySet<Permission> = new Set<Permission>(READ_ONLY_PERMISSIONS);
const WRITE_SET: ReadonlySet<Permission> = new Set<Permission>(WRITE_PERMISSIONS);

export function hasPermission(
  policy: readonly Permission[],
  permission: Permission,
): boolean {
  return policy.includes(permission);
}

/** Return whether a permission can mutate state; cancellation is a write. */
export function isWritePermission(permission: Permission): boolean {
  return WRITE_SET.has(permission);
}

/** A ref is stale once the sandbox's generation has moved past the ref's. */
export function isStaleGeneration(refGeneration: number, currentGeneration: number): boolean {
  return refGeneration < currentGeneration;
}

export function intersectPolicy(
  a: readonly Permission[],
  b: readonly Permission[],
): Permission[] {
  const other = new Set(b);
  return a.filter((permission) => other.has(permission));
}

/**
 * Attenuate a stale reference to its read subset. A current reference keeps
 * its full policy.
 */
export function attenuate(
  policy: readonly Permission[],
  refGeneration: number,
  currentGeneration: number,
): Permission[] {
  if (!isStaleGeneration(refGeneration, currentGeneration)) return [...policy];
  return policy.filter((permission) => READ_ONLY_SET.has(permission));
}

export interface PermissionCheck {
  readonly policy: readonly Permission[];
  readonly refGeneration: number;
  readonly currentGeneration: number;
  readonly permission: Permission;
}

/**
 * Enforce one permission. Throws `fenced` when the authority was lost to a
 * generation bump, `invalid-reference` when the ref never carried it.
 */
export function requirePermission(check: PermissionCheck): void {
  const effective = attenuate(check.policy, check.refGeneration, check.currentGeneration);
  if (hasPermission(effective, check.permission)) return;

  if (isStaleGeneration(check.refGeneration, check.currentGeneration)) {
    // Keep stale policies opaque by returning `fenced` for every write probe.
    if (isWritePermission(check.permission) || hasPermission(check.policy, check.permission)) {
      throw failure(createSandboxdError("fenced"), { internalReason: "stale-generation" });
    }
  }
  throw failure(createSandboxdError("invalid-reference"), {
    internalReason: "permission-not-granted",
  });
}

/**
 * Derive a policy as the intersection of the parent's authority and the
 * requested authority.
 */
export function derivePolicy(
  parent: readonly Permission[],
  requested: readonly Permission[],
): Permission[] {
  return intersectPolicy(requested, parent);
}

/** True when `child` grants nothing `parent` does not. */
export function isWithinParent(
  parent: readonly Permission[],
  child: readonly Permission[],
): boolean {
  const allowed = new Set(parent);
  return child.every((permission) => allowed.has(permission));
}

/** Guard against a derivation that widens its parent's authority. */
export function assertWithinParent(
  parent: readonly Permission[],
  child: readonly Permission[],
): void {
  if (isWithinParent(parent, child)) return;
  throw failure(createSandboxdError("invalid-reference"), {
    internalReason: "derived-policy-exceeds-parent",
  });
}

// --------------------------------------------------------------------------
// Fencing
// --------------------------------------------------------------------------

export interface FenceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly mutex: SessionMutex;
}

/**
 * Advance the fencing generation under the session mutex. Operations admitted
 * before the bump finish; subsequent writes through older session or command
 * references fail before producing an effect. Revocation is not involved.
 *
 * Returns the new generation.
 */
export async function advanceFence(deps: FenceDeps, sessionId: string): Promise<number> {
  return deps.mutex.withSessionLock(sessionId, () =>
    deps.journal.withTx((db) => {
      const row = requireSandboxRow(db, sessionId);
      assertAdmissible(row.state as SandboxState, "fence-advance");
      const next = row.fencing_generation + 1;
      db.prepare(`UPDATE sandboxes SET fencing_generation = ? WHERE session_id = ?`).run(
        next,
        sessionId,
      );
      appendEvent(db, {
        sessionId,
        kind: "fence-advanced",
        detail: { from: row.fencing_generation, to: next },
        now: deps.clock.now(),
      });
      return next;
    }),
  );
}

/** The live generation for a session, or `undefined` when the row is gone. */
export function currentGeneration(journal: Journal, sessionId: string): number | undefined {
  return journal.queryOne<{ fencing_generation: number }>(
    `SELECT fencing_generation FROM sandboxes WHERE session_id = ?`,
    sessionId,
  )?.fencing_generation;
}

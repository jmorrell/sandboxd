/**
 * Permission enforcement and fencing attenuation. SPEC.md §6 key rules, §8.7.
 *
 * §6: "**Closed permission set, checked at every public method** [R1-2]:
 * `inspect`, `exec`, `command.read`, `command.cancel`, `workspace.read`,
 * `workspace.write`, `lifecycle`. A ref's `policy_json` stores its subset;
 * milestone one issues full-permission session refs and
 * `command.read|command.cancel` command refs, but enforcement code ships now.
 * Derived targets never exceed their parent."
 *
 * §8.7: "authority loss is dynamic — every target, live or later restored,
 * whose ref carries an older generation is attenuated to its read subset
 * (`inspect`, `command.read`, `events`, `workspace.read`) at each admit, so
 * write authority of **all** older session *and command* refs ends atomically
 * with the generation bump. ... `cancel` is a write. Restored targets re-read
 * the generation at every admit, so a stale in-memory target cannot mutate
 * after a transfer."
 *
 * ## The error code for a permission that was never granted (flagged)
 *
 * SPEC.md fixes `fenced` for generation attenuation (§8.7) and says nothing
 * about a permission simply absent from a ref's `policy_json`. Milestone one
 * issues full-permission session refs, so the case is latent — but the check
 * ships now, and it needs a code from §6.1's closed set.
 *
 * **Decision: `invalid-reference`.** Defended from the spec text:
 *
 * - Its fixed message — "The reference is not usable." — is *true* here: this
 *   reference cannot be used for this call. Every other candidate would emit a
 *   false statement, and §6.1 makes messages fixed per code, so a wrong code
 *   is a wrong sentence on the wire. `fenced` would claim "The reference is
 *   from a superseded fencing generation" of a perfectly current ref;
 *   `invalid-argument` would claim the *request* failed validation when the
 *   request is fine and the authority is not; `invalid-state` is defined by
 *   §6.1 [rev-1] as being about "the resource's current lifecycle state".
 * - §6.1 scopes `not-found` to "non-ref resources only", which leaves
 *   `invalid-reference` as the daemon's designated answer for anything wrong
 *   with a *reference* — and a policy subset is a property of the reference,
 *   not of the request or the resource.
 * - §6/§8.6 already give `invalid-reference` the "no distinguishing detail"
 *   role [R1-1, R1-12]. Answering an under-privileged call with the same
 *   opaque error as an unknown ref means a caller cannot use permission probes
 *   to map what a ref *would* have been allowed to do.
 *
 * The cost is that a caller cannot tell "never granted" from "unknown ref".
 * That is the intended property, not a regression.
 *
 * ## Stale generation wins over a missing permission
 *
 * When a ref is stale, **every** write permission answers `fenced`, whether or
 * not the policy ever contained it. §8.6 wants staleness and a deliberately
 * read-only grant to be indistinguishable; making the answer depend on the
 * stale ref's original policy would turn a superseded ref into an oracle for
 * the authority it used to hold.
 */

import type { Permission, PermissionPolicy, SandboxState } from "@sandboxd/protocol";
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

/** §8.7: "`cancel` is a write." */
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
 * §8.7: a stale ref is "attenuated to its read subset ... at each admit".
 * A current ref keeps its full policy.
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
    // Any write on a superseded ref is `fenced`, granted or not (see header).
    if (isWritePermission(check.permission) || hasPermission(check.policy, check.permission)) {
      throw failure(createSandboxdError("fenced"), { internalReason: "stale-generation" });
    }
  }
  throw failure(createSandboxdError("invalid-reference"), {
    internalReason: "permission-not-granted",
  });
}

/**
 * §6: "Derived targets never exceed their parent." A derived target's policy is
 * the intersection of what its parent holds and what the derivation asks for.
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

/** Guard for a derivation that must not widen authority (§6 [R1-2]). */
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
// Fencing (§8.7 [R1-3])
// --------------------------------------------------------------------------

export interface FenceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly mutex: SessionMutex;
}

/**
 * §8.7: "`fence advance` (dev CLI) runs under the session mutex and increments
 * the generation. No `revoked_at` is written [rev-1]".
 *
 * Taking the same mutex as every operation is what makes the bump atomic
 * against in-flight work (§8.3: "Fence advancement acquires the same mutex:
 * admitted operations finish; later calls from the old generation fail at
 * admit, before any effect"). Both session *and* command refs lose write
 * authority at that instant, because both record the generation they were
 * minted under and every admit re-reads the live one.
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

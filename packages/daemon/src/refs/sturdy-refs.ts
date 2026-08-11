/**
 * Sturdy references. SPEC.md §8.6, §6.1 [R1-1, R1-12], §13.
 *
 * "`sr_<base64url(32 bytes)>`; stored as SHA-256 hash with owner, kind,
 * policy, fencing generation, expiry, revocation. `revoked_at` means
 * **complete invalidation** [rev-1] — set only when the sandbox reaches
 * `destroyed` (write-capable refs), at retention expiry (read-capable refs),
 * or by explicit full revocation; it is never used to express partial loss of
 * write authority, which is always dynamic (generation comparison at admit,
 * §8.7). Restore constructs a fresh attenuated target after validating hash →
 * owner → revocation → expiry; all failures are `invalid-reference` [R1-1].
 * ... Refs never appear in logs beyond a 6-char hash prefix."
 *
 * ## The uniform failure
 *
 * Every reason a ref can be unusable — malformed, unknown, wrong owner,
 * revoked, expired — produces a byte-identical `invalid-reference` wire error.
 * That is §6.1 [R1-12] and §6's key rule verbatim ("Every restore failure —
 * unknown, malformed, wrong owner, expired, revoked — returns the single error
 * `invalid-reference`"), and it is what stops a ref from being an oracle. The
 * *internal* reason differs per branch and stays inside the daemon.
 *
 * ## What is deliberately NOT a failure
 *
 * A stale fencing generation. §8.6: "A ref from an older fencing generation
 * restores *successfully* but attenuated to read-only permissions per §8.7 —
 * staleness is indistinguishable at restore time from a deliberately read-only
 * grant". {@link resolveRef} therefore returns the row with its *stored*
 * generation and policy; attenuation happens per call in `refs/permissions.ts`.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { PermissionPolicy } from "@sandboxd/protocol";
import {
  PermissionPolicySchema,
  REF_LOG_PREFIX_LENGTH,
  STURDY_REF_BODY_LENGTH,
  SturdyRefSchema,
  createSandboxdError,
} from "@sandboxd/protocol";

import { SandboxdException, failure } from "../errors.js";

/** §8.6: `sr_<base64url(32 bytes)>`. */
export const STURDY_REF_PREFIX = "sr_";
export const STURDY_REF_SECRET_BYTES = 32;

export type RefKind = "session" | "command";

/**
 * The single error every ref failure produces.
 *
 * The internal reason is daemon-private (§6.1) and never reaches the wire, so
 * two calls that fail for different reasons are indistinguishable to a caller
 * byte for byte.
 */
function invalidReference(internalReason: string): SandboxdException {
  return failure(createSandboxdError("invalid-reference"), { internalReason });
}

/**
 * SHA-256 of the full `sr_…` string, lowercase hex.
 *
 * Hashing the whole presented string (rather than the decoded 32 bytes) means
 * the stored value is a function of exactly what a caller presents, so there
 * is no decode step that could accept two encodings of one secret.
 */
export function refHash(refString: string): string {
  return createHash("sha256").update(refString, "utf8").digest("hex");
}

/**
 * §6.1/§8.6: "grants and refs appear only as 6-char hash prefixes". Never log
 * a ref any other way.
 */
export function refLogPrefix(refString: string): string {
  return refHash(refString).slice(0, REF_LOG_PREFIX_LENGTH);
}

/** Generate a fresh secret: `sr_` + 43 unpadded base64url characters. */
export function generateRefSecret(): string {
  const body = randomBytes(STURDY_REF_SECRET_BYTES).toString("base64url");
  /* c8 ignore next 3 -- base64url of 32 bytes is always 43 chars */
  if (body.length !== STURDY_REF_BODY_LENGTH) {
    throw new Error("unexpected base64url length for a 32-byte secret");
  }
  return `${STURDY_REF_PREFIX}${body}`;
}

// --------------------------------------------------------------------------
// Minting
// --------------------------------------------------------------------------

export interface MintRefRequest {
  readonly kind: RefKind;
  readonly sessionId: string;
  /** Required for `kind: "command"`, forbidden for `kind: "session"` (§8.1). */
  readonly commandId?: string | null;
  readonly ownerId: string;
  readonly policy: PermissionPolicy;
  /** §8.7: the generation this ref carries forever. */
  readonly fencingGeneration: number;
  /** `null` = no time-based expiry; revocation governs (see below). */
  readonly expiresAt?: number | null;
  readonly now: number;
}

export interface MintedRef {
  /** The bearer secret. Return it to the caller once; never store or log it. */
  readonly ref: string;
  /** What the journal holds. Safe to log via {@link refLogPrefix} semantics. */
  readonly refHash: string;
}

const INSERT_REF = `
  INSERT INTO sturdy_refs (ref_hash, kind, session_id, command_id, owner_id, policy_json,
                           fencing_generation, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`;

/**
 * Mint a sturdy ref, storing only its hash and metadata.
 *
 * Takes a `DatabaseSync` rather than a `Journal` precisely so it composes with
 * both halves of §8.2's capability-producing contract: the resolve
 * transaction, where "capability-producing operations (`create`, `exec`) commit
 * the resource row, the sturdy-ref row, and the operation result in one
 * transaction", and `materialize`'s own new transaction, where replay "mints a
 * fresh equivalent sturdy ref ... semantically equivalent, not byte-identical"
 * [R2-12].
 *
 * **Judgment call (flagged):** §8.6 lists `expires_at` but never says what a
 * session or command ref's expiry should be. Default `null` — no time-based
 * expiry — because §13 already governs a ref's lifetime through revocation
 * (write refs at `destroyed`, read refs at retention expiry) and giving a ref
 * an independent clock would create a fourth way for authority to lapse that
 * no spec sentence describes. Callers may still pass one.
 */
export function mintRef(db: DatabaseSync, request: MintRefRequest): MintedRef {
  const policy = PermissionPolicySchema.parse(request.policy);
  const commandId = request.kind === "command" ? (request.commandId ?? null) : null;
  if (request.kind === "command" && commandId === null) {
    throw new TypeError("a command ref requires a commandId");
  }

  const ref = generateRefSecret();
  const hash = refHash(ref);
  db.prepare(INSERT_REF).run(
    hash,
    request.kind,
    request.sessionId,
    commandId,
    request.ownerId,
    JSON.stringify([...policy].sort()),
    request.fencingGeneration,
    request.now,
    request.expiresAt ?? null,
  );
  return { ref, refHash: hash };
}

// --------------------------------------------------------------------------
// Resolution
// --------------------------------------------------------------------------

export interface ResolvedRef {
  readonly refHash: string;
  readonly kind: RefKind;
  readonly sessionId: string;
  readonly commandId: string | null;
  readonly ownerId: string;
  readonly policy: PermissionPolicy;
  /** The generation stored at mint time; compared against the live one at admit. */
  readonly fencingGeneration: number;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
}

interface RefRow {
  readonly ref_hash: string;
  readonly kind: string;
  readonly session_id: string;
  readonly command_id: string | null;
  readonly owner_id: string;
  readonly policy_json: string;
  readonly fencing_generation: number;
  readonly created_at: number;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}

const SELECT_REF = `SELECT * FROM sturdy_refs WHERE ref_hash = ?`;

/** Constant-shape owner comparison; both operands are fixed-width digests. */
function ownerMatches(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

/**
 * Validate a presented ref in the §8.6 order: **hash → owner → revocation →
 * expiry**. Every failure throws the same `invalid-reference`.
 *
 * The format pre-check comes first and is a pure length/charset test on an
 * opaque caller string. It leaks only "not a well-formed ref", which is the
 * same shape §12 mandates for the dev grant ("rejects any other length before
 * a fixed-size constant-time compare"). Past that point the lookup is by
 * digest, so no comparison is made against the secret itself, and the owner
 * check compares two equal-length digests in constant time.
 */
export function resolveRef(
  db: DatabaseSync,
  refString: unknown,
  ownerId: string,
  now: number,
): ResolvedRef {
  const parsed = SturdyRefSchema.safeParse(refString);
  if (!parsed.success) throw invalidReference("ref-malformed");

  const row = db.prepare(SELECT_REF).get(refHash(parsed.data)) as RefRow | undefined;
  if (row === undefined) throw invalidReference("ref-unknown");

  if (!ownerMatches(row.owner_id, ownerId)) throw invalidReference("ref-wrong-owner");

  if (row.revoked_at !== null) throw invalidReference("ref-revoked");

  if (row.expires_at !== null && row.expires_at <= now) throw invalidReference("ref-expired");

  const policy = PermissionPolicySchema.safeParse(JSON.parse(row.policy_json));
  /* A policy the daemon itself wrote can only be malformed through corruption;
     it is still a reference that cannot be used. */
  if (!policy.success) throw invalidReference("ref-policy-corrupt");

  return {
    refHash: row.ref_hash,
    kind: row.kind as RefKind,
    sessionId: row.session_id,
    commandId: row.command_id,
    ownerId: row.owner_id,
    policy: policy.data,
    fencingGeneration: row.fencing_generation,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

// --------------------------------------------------------------------------
// Revocation (§8.5, §8.6 [rev-1], §13)
// --------------------------------------------------------------------------

/**
 * Complete invalidation of every ref naming `sessionId`.
 *
 * §8.6 [rev-1] fixes exactly when this may be called: "set only when the
 * sandbox reaches `destroyed` (write-capable refs), at retention expiry
 * (read-capable refs), or by explicit full revocation".
 *
 * **It is deliberately not called at `destroying`.** §8.5 [R1-4, rev-1]: "That
 * state — checked at every admit under the session mutex — is what blocks all
 * other mutations (`invalid-state`) from that instant, which enforces R1-4's
 * 'revoke write authority before external teardown' without touching
 * `revoked_at`". The `destroying` window is closed by `assertAdmissible`, not
 * by revocation, so a replay of the same destroy still resolves its ref.
 *
 * Returns the number of refs newly revoked.
 */
export function revokeSessionRefs(db: DatabaseSync, sessionId: string, now: number): number {
  return Number(
    db
      .prepare(
        `UPDATE sturdy_refs SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL`,
      )
      .run(now, sessionId).changes,
  );
}

/** Explicit full revocation of a single ref (§8.6). */
export function revokeRef(db: DatabaseSync, hash: string, now: number): boolean {
  return (
    Number(
      db
        .prepare(`UPDATE sturdy_refs SET revoked_at = ? WHERE ref_hash = ? AND revoked_at IS NULL`)
        .run(now, hash).changes,
    ) > 0
  );
}

/** §8.4 pass 6 / §13: revoke refs whose own `expires_at` has passed. */
export function revokeExpiredRefs(db: DatabaseSync, now: number): number {
  return Number(
    db
      .prepare(
        `UPDATE sturdy_refs SET revoked_at = ?
          WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(now, now).changes,
  );
}

/**
 * Sturdy references are bearer secrets stored only as SHA-256 hashes together
 * with their owner, target, policy, fencing generation, expiry, and revocation
 * metadata. Malformed, unknown, wrong-owner, revoked, expired, and corrupt
 * references all produce the same `invalid-reference` wire error so references
 * cannot be used as an oracle. Internal reasons remain daemon-private.
 *
 * Stale fencing generations still resolve; permission checks dynamically
 * attenuate them to their read subset. Complete revocation is reserved for
 * destroyed or expired sandboxes and explicit revocation.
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

/** Sturdy references use `sr_` followed by 32 base64url-encoded random bytes. */
export const STURDY_REF_PREFIX = "sr_";
export const STURDY_REF_SECRET_BYTES = 32;

export type RefKind = "session" | "command";

/**
 * The single error every ref failure produces.
 *
 * The internal reason is daemon-private and never reaches the wire, so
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
 * Return the only representation of a reference permitted in telemetry or
 * logs: a six-character hash prefix.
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
  /** Required for command references and forbidden for session references. */
  readonly commandId?: string | null;
  readonly ownerId: string;
  readonly policy: PermissionPolicy;
  /** The fencing generation captured when the reference is minted. */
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
 * A `DatabaseSync` lets callers mint the reference in the same transaction as
 * the target resource and operation result. Replayed capability-producing
 * operations mint a fresh, semantically equivalent bearer secret.
 *
 * References default to no independent time-based expiry. Sandbox destruction,
 * retention expiry, and explicit revocation govern their lifetime unless a
 * caller supplies `expiresAt`.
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
 * Validate a presented reference in this order: hash, owner, revocation, then
 * expiry. Every failure throws the same `invalid-reference`.
 *
 * The format pre-check comes first and is a pure length/charset test on an
 * opaque caller string. It leaks only "not a well-formed ref", which is the
 * only whether the value has the public reference shape. Past that point the
 * lookup is by digest, so no comparison is made against the secret itself, and
 * the owner check compares two equal-length digests in constant time.
 */
export function resolveRef(
  db: DatabaseSync,
  refString: string,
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
// Revocation
// --------------------------------------------------------------------------

/**
 * Complete invalidation of every ref naming `sessionId`.
 *
 * This is called when a sandbox is destroyed, at retention expiry, or during
 * explicit full revocation. It is not called while the sandbox is merely
 * `destroying`: that lifecycle state blocks other mutations while allowing an
 * idempotent destroy replay to resolve the same reference.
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

/** Explicitly revoke a single reference. */
export function revokeRef(db: DatabaseSync, hash: string, now: number): boolean {
  return (
    Number(
      db
        .prepare(`UPDATE sturdy_refs SET revoked_at = ? WHERE ref_hash = ? AND revoked_at IS NULL`)
        .run(now, hash).changes,
    ) > 0
  );
}

/** Revoke references whose own `expires_at` timestamp has passed. */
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

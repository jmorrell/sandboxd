/**
 * The dev grant. SPEC.md §12, §2.
 *
 * §12: "Dev grant: exactly 43 base64url chars (32 bytes), generated at first
 * start into `~/.local/state/sandboxd/dev-grant` (0600). `authenticate`
 * rejects any other length before a fixed-size constant-time compare [R1-8],
 * rate-limited per §6.2. Grants/refs never logged (§6.1)."
 *
 * §2 is honest about what this buys: "any process running as the same UID on
 * `debian-mbp`" is trusted and "Same-UID processes can read the dev grant".
 * The grant is a boundary against *other* users and against accidental remote
 * exposure, not against a local attacker.
 *
 * Rate limiting (5 failures, then a 30 s lockout, §6.2) is a property of a
 * *connection*, not of the secret, so it lives in the transport layer that
 * implementation-order step 4 builds — not here.
 */

import { closeSync, constants as fsConstants, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { z } from "zod";

import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import { STATE_FILE_MODE, assertNotSymlink } from "../journal/db.js";

/** §12: the grant lives beside the journal in the 0700 state root. */
export const GRANT_FILENAME = "dev-grant";

/** §12: "exactly 43 base64url chars (32 bytes)". */
export const GRANT_BYTES = 32;
export const GRANT_LENGTH = 43;

const GRANT_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const GrantSchema = z.string().length(GRANT_LENGTH).regex(GRANT_PATTERN);

/**
 * The single principal milestone one authenticates. §2 states there is no
 * multi-user model yet; §18 defers "multi-principal auth". This string is the
 * `owner_id` every journal row carries.
 */
export const DEV_PRINCIPAL = "dev";

export function generateGrant(): string {
  return randomBytes(GRANT_BYTES).toString("base64url");
}

/** Format-only check. Deliberately cheap and total — see {@link authenticateGrant}. */
export function isWellFormedGrant<T>(value: T): value is T & string {
  return GrantSchema.safeParse(value).success;
}

export function grantPath(stateRoot: string): string {
  return join(stateRoot, GRANT_FILENAME);
}

/**
 * §6.1/§8.6: "grants and refs appear only as 6-char hash prefixes". The only
 * legal way to mention a grant in a log line.
 */
export function grantLogPrefix(grant: string): string {
  return createHash("sha256").update(grant, "utf8").digest("hex").slice(0, 6);
}

/**
 * Read the dev grant, generating it on first start.
 *
 * The file is created with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` at mode
 * `0600` (§8.1 [R1-11], §12), so two daemons racing at first start cannot both
 * believe they minted it — the loser reads the winner's grant. Deliberately
 * *not* written through `writeFileAtomicSync`: a temp-file-plus-rename would
 * happily clobber an existing grant, and a grant that silently rotates would
 * lock out every client holding the old one.
 */
export function ensureDevGrant(stateRoot: string): string {
  const path = grantPath(stateRoot);
  assertNotSymlink(path);

  try {
    const fd = openSync(
      path,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      STATE_FILE_MODE,
    );
    try {
      const grant = generateGrant();
      writeFileSync(fd, grant, { encoding: "utf8" });
      fsyncSync(fd);
      return grant;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  return readDevGrant(stateRoot);
}

/** Read an existing grant file, validating its shape and mode. */
export function readDevGrant(stateRoot: string): string {
  const path = grantPath(stateRoot);
  assertNotSymlink(path);

  let contents: string;
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    contents = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  const grant = contents.trim();
  if (!isWellFormedGrant(grant)) {
    throw failure(createSandboxdError("backend-failure", { retryable: false }), {
      internalReason: "dev-grant-malformed",
    });
  }
  return grant;
}

/** True when the grant file is `0600` (§12). Meaningless on Windows. */
export function grantModeIsTight(stateRoot: string): boolean {
  if (process.platform === "win32") return true;
  return (statSync(grantPath(stateRoot)).mode & 0o777) === STATE_FILE_MODE;
}

/**
 * §12: "`authenticate` rejects any other length before a fixed-size
 * constant-time compare [R1-8]".
 *
 * The length/charset check runs first and rejects immediately — it reveals
 * only "that was not a grant-shaped string", which a caller already knows.
 * Both operands are then hashed to 32 bytes before `timingSafeEqual`: hashing
 * is what makes the compare *fixed-size*, since `timingSafeEqual` throws on
 * length mismatch and that throw would itself be an oracle. Equal-length
 * digests mean the comparison always runs to completion.
 *
 * Every failure — wrong length, wrong charset, wrong bytes — returns the same
 * `invalid-reference`.
 *
 * **Judgment call (flagged):** §12 does not name an error code for a failed
 * `authenticate`. `invalid-reference` is chosen because §6.1 already assigns
 * it the "no distinguishing detail" role for a credential that cannot be used
 * [R1-1, R1-12], and because `invalid-argument` would let a caller separate
 * "malformed" from "wrong" — precisely the distinction §12's constant-time
 * compare exists to hide.
 */
export function authenticateGrant<T>(expected: string, presented: T): string {
  if (!isWellFormedGrant(presented)) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "grant-malformed",
    });
  }
  const left = createHash("sha256").update(expected, "utf8").digest();
  const right = createHash("sha256").update(presented, "utf8").digest();
  if (!timingSafeEqual(left, right)) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "grant-mismatch",
    });
  }
  return DEV_PRINCIPAL;
}

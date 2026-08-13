import { closeSync, constants as fsConstants, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { z } from "zod";

import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import { STATE_FILE_MODE, assertNotSymlink } from "../journal/db.js";

/** The grant lives beside the journal in the private state root. */
export const GRANT_FILENAME = "dev-grant";

/** A 32-byte grant is exactly 43 base64url characters. */
export const GRANT_BYTES = 32;
export const GRANT_LENGTH = 43;

const GRANT_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const GrantSchema = z.string().length(GRANT_LENGTH).regex(GRANT_PATTERN);

/**
 * The single principal authenticated by the current single-user model. This
 * string is the `owner_id` every journal row carries.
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
 * Produce the only grant representation allowed in diagnostics: a six-character
 * prefix of its SHA-256 hash.
 */
export function grantLogPrefix(grant: string): string {
  return createHash("sha256").update(grant, "utf8").digest("hex").slice(0, 6);
}

/**
 * Read the dev grant, generating it on first start.
 *
 * The file is created with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` at mode
 * `0600`, so two daemons racing at first start cannot both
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

/** True when the grant file is `0600`. Meaningless on Windows. */
export function grantModeIsTight(stateRoot: string): boolean {
  if (process.platform === "win32") return true;
  return (statSync(grantPath(stateRoot)).mode & 0o777) === STATE_FILE_MODE;
}

/**
 * Authenticate without creating a length oracle. Shape validation rejects
 * malformed values, then both well-formed operands are hashed to the same
 * fixed length before `timingSafeEqual`. Every failure uses the same public
 * `invalid-reference` error.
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

/**
 * Display-name generation. SPEC.md §7.
 *
 * "`displayName`: `adjective-noun-suffix4` from curated in-repo word lists,
 * crypto-random, 4-char base32 suffix, unique in the journal, persisted before
 * `Machine.create`. smol machine name = `sbx-<displayName>` [A0 F9]."
 *
 * The word lists live in this directory (`adjectives.ts`, `nouns.ts`) — "in
 * repo", per §7, and deliberately *not* in `@sandboxd/protocol`: only the
 * name's shape is protocol (`DisplayNameSchema`), so adding a word must never
 * be a protocol change.
 *
 * Uniqueness is a journal property, and only the caller holds the journal
 * transaction that will persist the row. {@link pickUniqueDisplayName}
 * therefore takes an `isTaken` predicate and loops a bounded number of times:
 * the check and the insert stay inside the same admit transaction (§8.3), so
 * no concurrent operation can take the name between them.
 */

import { randomBytes } from "node:crypto";

import { DISPLAY_NAME_SUFFIX_LENGTH, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import type { NameSource } from "../sandboxes/naming.js";
import { ADJECTIVES } from "./adjectives.js";
import { NOUNS } from "./nouns.js";

/**
 * RFC 4648 lowercase base32. The protocol's `DisplayNameSchema` requires the
 * suffix to be `[a-z2-7]{4}`; using the same alphabet as the resource ids
 * (§7) keeps every daemon-minted identifier in one character class.
 */
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Attempts before giving up on finding an unused name. The name space is
 * 201 × 236 × 32^4 ≈ 5.0e10, and §12 caps live sandboxes at 2, so exhausting
 * 64 draws means the journal is in a state no retry will fix.
 */
export const DEFAULT_NAME_ATTEMPTS = 64;

/**
 * Uniform random index without modulo bias: draw 4 bytes, reject the tail of
 * the range that would skew the distribution. §7 says "crypto-random", and a
 * biased draw would make some names measurably more likely — which matters
 * because a display name appears in logs (§6.1) where refs and ids may not.
 */
function randomIndex(bound: number): number {
  if (bound <= 0) throw new RangeError("bound must be positive");
  const limit = Math.floor(0x1_0000_0000 / bound) * bound;
  for (;;) {
    const value = randomBytes(4).readUInt32BE(0);
    if (value < limit) return value % bound;
  }
}

function randomSuffix(length: number): string {
  const bytes = randomBytes(length);
  let suffix = "";
  for (let index = 0; index < length; index += 1) {
    // 32 divides 256, so masking the low 5 bits is unbiased.
    suffix += BASE32_ALPHABET[(bytes[index] ?? 0) & 31];
  }
  return suffix;
}

export interface RandomNameSourceOptions {
  readonly adjectives?: readonly string[];
  readonly nouns?: readonly string[];
}

/**
 * The production {@link NameSource}: a crypto-random adjective, noun and
 * 4-character base32 suffix drawn from the curated lists.
 */
export class RandomNameSource implements NameSource {
  readonly #adjectives: readonly string[];
  readonly #nouns: readonly string[];

  constructor(options: RandomNameSourceOptions = {}) {
    this.#adjectives = options.adjectives ?? ADJECTIVES;
    this.#nouns = options.nouns ?? NOUNS;
    if (this.#adjectives.length === 0 || this.#nouns.length === 0) {
      throw new RangeError("display-name word lists must not be empty");
    }
  }

  /** Total distinct names this source can produce. */
  get space(): number {
    return (
      this.#adjectives.length * this.#nouns.length * BASE32_ALPHABET.length ** DISPLAY_NAME_SUFFIX_LENGTH
    );
  }

  displayName(): string {
    const adjective = this.#adjectives[randomIndex(this.#adjectives.length)] ?? "brave";
    const noun = this.#nouns[randomIndex(this.#nouns.length)] ?? "otter";
    return `${adjective}-${noun}-${randomSuffix(DISPLAY_NAME_SUFFIX_LENGTH)}`;
  }
}

/**
 * Draw names from `source` until `isTaken` says one is free, or fail.
 *
 * §7 requires the name to be "unique in the journal, persisted before
 * `Machine.create`"; the caller runs both this check and the insert inside its
 * admit transaction, which is what makes the uniqueness durable rather than
 * advisory.
 */
export function pickUniqueDisplayName(
  source: NameSource,
  isTaken: (displayName: string) => boolean,
  maxAttempts: number = DEFAULT_NAME_ATTEMPTS,
): string {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const candidate = source.displayName();
    if (!isTaken(candidate)) return candidate;
  }
  throw failure(createSandboxdError("backend-failure", { retryable: true }), {
    internalReason: "display-name-exhausted",
  });
}

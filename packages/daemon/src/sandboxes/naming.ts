/**
 * Identifier and display-name sources. SPEC.md §7.
 *
 * "IDs: `sbx_…`, `cmd_…` (crypto-random, opaque, never authority) ...
 * `displayName`: `adjective-noun-suffix4` from curated in-repo word lists,
 * crypto-random, 4-char base32 suffix, unique in the journal, persisted before
 * `Machine.create`. smol machine name = `sbx-<displayName>`."
 *
 * **Both are interfaces here on purpose.** The curated word lists are
 * implementation-order step 3; this module ships the *seam* plus a
 * deterministic implementation the tests and the contract suite can rely on.
 * Step 3 replaces {@link SequentialNameSource} with the real word-list source
 * and nothing else changes.
 */

import { randomBytes } from "node:crypto";

import { ID_SUFFIX_LENGTH, MACHINE_NAME_PREFIX } from "@sandboxd/protocol";

/** RFC 4648 lowercase base32, matching the protocol's id and suffix alphabet. */
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Mints opaque resource ids (§7). */
export interface IdSource {
  /** e.g. `sandboxId()` → `sbx_<26 base32 chars>`. */
  sandboxId(): string;
  /** `cmd_<26 base32 chars>` (§7). */
  commandId(): string;
}

/** Mints display names (§7). */
export interface NameSource {
  /** `adjective-noun-suffix4`, lowercase, 4-char base32 suffix. */
  displayName(): string;
}

function randomBase32(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    // Rejection-free: 32 divides 256, so masking is unbiased.
    out += BASE32_ALPHABET[(bytes[i] ?? 0) & 31];
  }
  return out;
}

/** Production id source: crypto-random, opaque, never authority (§7). */
export class CryptoIdSource implements IdSource {
  sandboxId(): string {
    return `sbx_${randomBase32(ID_SUFFIX_LENGTH)}`;
  }

  commandId(): string {
    return `cmd_${randomBase32(ID_SUFFIX_LENGTH)}`;
  }
}

/** Deterministic id source for tests. */
export class SequentialIdSource implements IdSource {
  #next = 0;

  sandboxId(): string {
    this.#next += 1;
    let remaining = this.#next;
    let suffix = "";
    for (let index = 0; index < ID_SUFFIX_LENGTH; index += 1) {
      suffix = `${BASE32_ALPHABET[remaining & 31] ?? "a"}${suffix}`;
      remaining >>>= 5;
    }
    return `sbx_${suffix}`;
  }

  commandId(): string {
    this.#next += 1;
    let remaining = this.#next;
    let suffix = "";
    for (let index = 0; index < ID_SUFFIX_LENGTH; index += 1) {
      suffix = `${BASE32_ALPHABET[remaining & 31] ?? "a"}${suffix}`;
      remaining >>>= 5;
    }
    return `cmd_${suffix}`;
  }
}

/**
 * Deterministic display-name source: a fixed two-word stem plus a counted
 * base32 suffix. Satisfies the protocol's `DisplayNameSchema` and is unique
 * for the first 32^4 sandboxes, which is far past §12's limit of 2.
 */
export class SequentialNameSource implements NameSource {
  #next = 0;
  readonly #adjective: string;
  readonly #noun: string;

  constructor(adjective = "brave", noun = "otter") {
    this.#adjective = adjective;
    this.#noun = noun;
  }

  displayName(): string {
    const index = this.#next;
    this.#next += 1;
    let suffix = "";
    for (let shift = 15; shift >= 0; shift -= 5) {
      suffix += BASE32_ALPHABET[(index >> shift) & 31];
    }
    return `${this.#adjective}-${this.#noun}-${suffix.slice(-4)}`;
  }
}

/** §7: "smol machine name = `sbx-<displayName>`". */
export function machineNameFor(displayName: string): string {
  return `${MACHINE_NAME_PREFIX}${displayName}`;
}

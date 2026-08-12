/**
 * Canonical parameter hashing for operation idempotency.
 *
 * SPEC.md §8.2: "Acceptance inserts the operation row — `(owner_id,
 * operation_id)` key; recorded `kind`, `session_id`, `fencing_generation`,
 * canonical `params_hash` — in the same transaction as the mutation's first
 * state transition. Replay matching all recorded fields returns the recorded
 * result; any mismatch → `operation-conflict`."
 *
 * ## The env-value invariant (§8.1 [rev-8])
 *
 * "Environment *values* are never persisted: the journal stores env names and
 * the canonical params hash (which covers the values); values live only in
 * daemon memory during launch."
 *
 * This module is the *only* code that is allowed to see env values, and it
 * never returns anything but a digest. The rest of the durability core is
 * built so that the invariant holds structurally rather than by discipline:
 * the operation envelope takes the caller's full `params`, immediately reduces
 * them to {@link hashParams}'s 64-hex digest, and never stores or forwards the
 * object. Callers that need a *persistable* projection of exec parameters use
 * {@link envNames}, which discards values by construction.
 */

import { createHash } from "node:crypto";

import { createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";

/**
 * Tag used to encode binary payloads inside canonical JSON. `Uint8Array` has
 * no JSON form, and SPEC.md §6.3 makes binary payloads `Uint8Array` on the
 * wire, so a reserved single-key object carries them unambiguously: a plain
 * object is rejected if it would collide (see below).
 */
export const BYTES_TAG = "$u8";

function reject(reason: string): never {
  throw failure(createSandboxdError("invalid-argument"), {
    internalReason: "params-not-canonicalizable",
    cause: new TypeError(reason),
  });
}

function encodeString(value: string): string {
  return JSON.stringify(value);
}

function encode<T>(value: T, seen: Set<object>): string {
  if (value === null) return "null";

  const tag = Object.prototype.toString.call(value);
  switch (tag) {
    case "[object Boolean]":
      return value === true ? "true" : "false";
    case "[object Number]": {
      // NaN/±Infinity have no JSON form; -0 canonicalizes to 0 via
      // JSON.stringify, which is what we want (they compare equal).
      const number = Number(value);
      if (!Number.isFinite(number)) reject("non-finite number");
      return JSON.stringify(number);
    }
    case "[object String]":
      return encodeString(String(value));
    case "[object Undefined]":
      reject("undefined is not a canonical JSON value");
      break;
    case "[object BigInt]":
      reject("bigint is not a canonical JSON value");
      break;
    case "[object Function]":
      reject("function is not a canonical JSON value");
      break;
    case "[object Symbol]":
      reject("symbol is not a canonical JSON value");
      break;
    default:
      break;
  }

  const object = Object(value);

  if (object instanceof Uint8Array) {
    return `{${encodeString(BYTES_TAG)}:${encodeString(Buffer.from(object).toString("base64"))}}`;
  }
  if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer) {
    reject("only Uint8Array binary payloads are canonicalizable");
  }
  if (seen.has(object)) reject("cyclic params are not canonicalizable");
  seen.add(object);

  let encoded: string;
  if (Array.isArray(object)) {
    const parts: string[] = [];
    for (const element of object as never[]) {
      // A hole or an explicit `undefined` would stringify to `null` and make
      // two different inputs hash alike. Reject instead.
      if (element === undefined) reject("undefined array element");
      parts.push(encode(element, seen));
    }
    encoded = `[${parts.join(",")}]`;
  } else {
    const prototype = Object.getPrototypeOf(object) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      reject("only plain objects are canonicalizable");
    }
    const record = object as Record<string, never>;
    const keys = Object.keys(record).sort();
    if (keys.length === 1 && keys[0] === BYTES_TAG) {
      // Would be indistinguishable from an encoded Uint8Array.
      reject(`the reserved key ${BYTES_TAG} may not appear in params`);
    }
    const parts: string[] = [];
    for (const key of keys) {
      const child = record[key];
      // Matching JSON.stringify: an own property whose value is `undefined`
      // is absent, so `{a: 1}` and `{a: 1, b: undefined}` hash alike.
      if (child === undefined) continue;
      parts.push(`${encodeString(key)}:${encode(child, seen)}`);
    }
    encoded = `{${parts.join(",")}}`;
  }

  seen.delete(object);
  return encoded;
}

/**
 * Deterministic canonical JSON: object keys sorted by UTF-16 code unit,
 * `undefined`-valued own properties omitted, no insignificant whitespace,
 * `Uint8Array` encoded as `{"$u8":"<base64>"}`, and every non-JSON value
 * (bigint, symbol, function, class instance, Date, Map, Set, non-finite
 * number, cycle) rejected with `invalid-argument`.
 */
export function canonicalJson<T>(value: T): string {
  if (value === undefined) reject("undefined params");
  return encode(value, new Set<object>());
}

/**
 * The `params_hash` of §8.2: SHA-256 of {@link canonicalJson}, lowercase hex.
 *
 * The digest covers env *values* for exec operations; the journal never does
 * (§8.1). Callers therefore pass the full parameter object here and nothing
 * else — hashing is the only thing that touches values.
 */
export function hashParams<T>(params: T): string {
  return createHash("sha256").update(canonicalJson(params), "utf8").digest("hex");
}

/**
 * The persistable projection of an environment map: sorted names, no values.
 * Feeds `commands.env_names_json` (§8.1) in a later step.
 */
export function envNames(env: Readonly<Record<string, string>> | undefined): string[] {
  if (env === undefined) return [];
  return Object.keys(env).sort();
}

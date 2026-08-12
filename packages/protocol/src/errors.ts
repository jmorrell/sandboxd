/**
 * The error model. SPEC.md §6.1.
 *
 * "One module owns every externally visible string: RPC errors, command
 * `error` events, `last_error`, journal `detail_json`, and log lines all pass
 * through it. It maps internal causes to a closed set ... each
 * `{ code, message, retryable, details? }` where `details` is a small closed
 * per-code schema ...; message templates are fixed."
 *
 * Because message templates are fixed *per code*, `message` is modelled as a
 * literal on each union variant: an error whose message is anything other
 * than its code's template fails validation. That is what keeps raw SDK
 * errors, host paths, stack traces, env values and archive member names from
 * leaving the daemon (§6.1) — there is no free-text slot on the wire.
 */

import { z } from "zod";

import { OperationIdSchema } from "./identifiers.js";
import { NonNegativeIntSchema, SequenceSchema } from "./primitives.js";

// --------------------------------------------------------------------------
// Closed error-code vocabulary (SPEC.md §6.1)
// --------------------------------------------------------------------------

export const ERROR_CODES = [
  "invalid-argument",
  "invalid-reference",
  "operation-conflict",
  "fenced",
  /** Non-ref resources only (§6.1). Ref failures are `invalid-reference`. */
  "not-found",
  "host-capacity",
  "limit-exceeded",
  "cursor-pruned",
  "subscriber-lagged",
  "backend-failure",
  "outcome-unknown",
  /** §6.1 [rev-1]: operation not admissible in the resource's current state. */
  "invalid-state",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorCodeSchema = z.enum(ERROR_CODES);

// --------------------------------------------------------------------------
// Fixed message templates (SPEC.md §6.1: "message templates are fixed")
// --------------------------------------------------------------------------

/**
 * The complete set of externally visible error strings. Deliberately
 * parameter-free: any variable part travels in `details`, which is a closed
 * per-code schema, so no internal string can ever be interpolated in.
 */
export const ERROR_MESSAGE_TEMPLATES = Object.freeze({
  "invalid-argument": "The request failed validation.",
  "invalid-reference": "The reference is not usable.",
  "operation-conflict": "The operation id was reused with different parameters.",
  fenced: "The reference is from a superseded fencing generation.",
  "not-found": "The resource does not exist.",
  "host-capacity": "The host cannot admit this request right now.",
  "limit-exceeded": "A protocol limit was exceeded.",
  "cursor-pruned": "The requested cursor is older than the retained output.",
  "subscriber-lagged": "The subscriber fell too far behind and was dropped.",
  "backend-failure": "The backend failed to complete the request.",
  "outcome-unknown": "The outcome of the operation is unknown.",
  "invalid-state": "The operation is not allowed in the resource's current state.",
} as const) satisfies Readonly<Record<ErrorCode, string>>;

export type ErrorMessage<C extends ErrorCode = ErrorCode> =
  (typeof ERROR_MESSAGE_TEMPLATES)[C];

// --------------------------------------------------------------------------
// Per-code retryable defaults
// --------------------------------------------------------------------------

/**
 * `retryable` says whether an automatic retry of the *same* request can
 * succeed without operator or caller intervention. Retrying a mutation still
 * requires the caller's normal idempotency discipline (§8.2): the same
 * `operationId` replays, a new one re-executes.
 *
 * Spec-mandated:
 * - `host-capacity`  — transient host pressure (§12 admission); retry later.
 * - `subscriber-lagged` — §9.5; the subscriber resubscribes from its cursor.
 * - `backend-failure` — an opaque backend fault; the daemon state is
 *   consistent, so a retry is meaningful.
 * - `outcome-unknown` — §8.2: "surfaced, never auto-retried". Explicitly
 *   NOT retryable.
 *
 * Judgment calls (documented, reviewable):
 * - `invalid-argument`, `invalid-reference`, `not-found` — deterministic
 *   properties of the request; a byte-identical retry fails identically.
 * - `operation-conflict` — §8.2: a params mismatch on a recorded operation
 *   id. Retrying is guaranteed to conflict again; the caller must pick a new
 *   operation id.
 * - `fenced` — §8.7: authority loss is permanent for that ref; it can never
 *   regain write authority.
 * - `limit-exceeded` — a declared or configured bound (§6.2, §9.6, §10.2,
 *   §13). Retrying the identical request re-exceeds the same bound. Note the
 *   §9.4 stop-with-live-stream case is also `limit-exceeded`, and there the
 *   spec requires a *new operationId* with escalation rather than a retry,
 *   which agrees with `false`.
 * - `cursor-pruned` — §9.5: the caller must resume from
 *   `details.earliestRetainedSequence`, not retry the pruned cursor.
 * - `invalid-state` — the resource must first leave the state; a bare retry
 *   is not the remedy (and for `destroying`, never will be).
 */
export const ERROR_RETRYABLE_DEFAULTS = Object.freeze({
  "invalid-argument": false,
  "invalid-reference": false,
  "operation-conflict": false,
  fenced: false,
  "not-found": false,
  "host-capacity": true,
  "limit-exceeded": false,
  "cursor-pruned": false,
  "subscriber-lagged": true,
  "backend-failure": true,
  "outcome-unknown": false,
  "invalid-state": false,
} as const) satisfies Readonly<Record<ErrorCode, boolean>>;

// --------------------------------------------------------------------------
// Closed per-code `details` schemas (SPEC.md §6.1, §8.2)
// --------------------------------------------------------------------------

/**
 * SPEC.md §8.2 [rev-6]: "Replaying an operation whose artifacts are gone
 * returns its recorded terminal outcome with `details.artifactsExpired:
 * true`". It can therefore accompany any code that a recorded terminal
 * outcome can carry, so it is admitted on every `details` shape. It is
 * `true`-only: absence means "not an expired-artifact replay".
 */
const artifactsExpired = {
  artifactsExpired: z.literal(true).optional(),
};

/** `cursor-pruned` → `{ earliestRetainedSequence }` (§6.1, §9.5). */
export const CursorPrunedDetailsSchema = z.strictObject({
  earliestRetainedSequence: SequenceSchema,
  ...artifactsExpired,
});
export type CursorPrunedDetails = z.infer<typeof CursorPrunedDetailsSchema>;

/** `limit-exceeded` → `{ limit }` (§6.1). The bound that was exceeded. */
export const LimitExceededDetailsSchema = z.strictObject({
  limit: NonNegativeIntSchema,
  ...artifactsExpired,
});
export type LimitExceededDetails = z.infer<typeof LimitExceededDetailsSchema>;

/** `operation-conflict` → `{ operationId }` (§6.1, §8.2). */
export const OperationConflictDetailsSchema = z.strictObject({
  operationId: OperationIdSchema,
  ...artifactsExpired,
});
export type OperationConflictDetails = z.infer<
  typeof OperationConflictDetailsSchema
>;

/** Every other code: no payload beyond the §8.2 replay marker. */
export const GenericErrorDetailsSchema = z.strictObject({ ...artifactsExpired });
export type GenericErrorDetails = z.infer<typeof GenericErrorDetailsSchema>;

// --------------------------------------------------------------------------
// The wire error
// --------------------------------------------------------------------------

function genericVariant<C extends Exclude<ErrorCode, DetailedErrorCode>>(code: C) {
  return z.strictObject({
    code: z.literal(code),
    message: z.literal(ERROR_MESSAGE_TEMPLATES[code]),
    retryable: z.boolean(),
    details: GenericErrorDetailsSchema.optional(),
  });
}

/**
 * The three codes whose `details` is *required*: §6.1 defines a payload for
 * each precisely so callers can act on it (resume from
 * `earliestRetainedSequence`, report the `limit`, name the conflicting
 * `operationId`). Emitting them without their payload would strip the only
 * actionable information, so the schema requires it. Every other code has
 * optional `details`, matching §6.1's `details?`.
 */
export type DetailedErrorCode =
  | "cursor-pruned"
  | "limit-exceeded"
  | "operation-conflict";

export const SandboxdErrorSchema = z.discriminatedUnion("code", [
  genericVariant("invalid-argument"),
  genericVariant("invalid-reference"),
  genericVariant("fenced"),
  genericVariant("not-found"),
  genericVariant("host-capacity"),
  genericVariant("subscriber-lagged"),
  genericVariant("backend-failure"),
  genericVariant("outcome-unknown"),
  genericVariant("invalid-state"),
  z.strictObject({
    code: z.literal("cursor-pruned"),
    message: z.literal(ERROR_MESSAGE_TEMPLATES["cursor-pruned"]),
    retryable: z.boolean(),
    details: CursorPrunedDetailsSchema,
  }),
  z.strictObject({
    code: z.literal("limit-exceeded"),
    message: z.literal(ERROR_MESSAGE_TEMPLATES["limit-exceeded"]),
    retryable: z.boolean(),
    details: LimitExceededDetailsSchema,
  }),
  z.strictObject({
    code: z.literal("operation-conflict"),
    message: z.literal(ERROR_MESSAGE_TEMPLATES["operation-conflict"]),
    retryable: z.boolean(),
    details: OperationConflictDetailsSchema,
  }),
]);

export type SandboxdError = z.infer<typeof SandboxdErrorSchema>;

/** The wire error narrowed to one code. */
export type SandboxdErrorOf<C extends ErrorCode> = Extract<
  SandboxdError,
  { code: C }
>;

/** The `details` shape for a given code. */
export type ErrorDetailsFor<C extends ErrorCode> = C extends "cursor-pruned"
  ? CursorPrunedDetails
  : C extends "limit-exceeded"
    ? LimitExceededDetails
    : C extends "operation-conflict"
      ? OperationConflictDetails
      : GenericErrorDetails;

type CreateErrorInit<C extends ErrorCode> = C extends DetailedErrorCode
  ? { details: ErrorDetailsFor<C>; retryable?: boolean }
  : { details?: ErrorDetailsFor<C>; retryable?: boolean };

type CreateErrorArgs<C extends ErrorCode> = C extends DetailedErrorCode
  ? [init: CreateErrorInit<C>]
  : [init?: CreateErrorInit<C>];

/**
 * Construct a validated wire error.
 *
 * The message always comes from {@link ERROR_MESSAGE_TEMPLATES} — callers
 * cannot supply one — and `retryable` defaults to
 * {@link ERROR_RETRYABLE_DEFAULTS}, overridable per call site for cases where
 * the daemon knows better (e.g. a `backend-failure` it knows is permanent).
 * The result is parsed before it is returned, so a missing required `details`
 * throws here rather than reaching a client.
 */
export function createSandboxdError<C extends ErrorCode>(
  code: C,
  ...args: CreateErrorArgs<C>
): SandboxdErrorOf<C> {
  const init = (args[0] ?? {}) as CreateErrorInit<ErrorCode>;
  type ErrorCandidate = {
    code: C;
    message: string;
    retryable: boolean;
    details?: SandboxdError["details"];
  };
  const candidate: ErrorCandidate = {
    code,
    message: ERROR_MESSAGE_TEMPLATES[code],
    retryable: init.retryable ?? ERROR_RETRYABLE_DEFAULTS[code],
  };
  if (init.details !== undefined) candidate.details = init.details;
  return SandboxdErrorSchema.parse(candidate) as SandboxdErrorOf<C>;
}

// --------------------------------------------------------------------------
// The wire encoding (SPEC.md §6.1)
// --------------------------------------------------------------------------

/**
 * ## How a `SandboxdError` travels over RPC
 *
 * Cap'n Web (§5) propagates a thrown `Error` to the caller, carrying its
 * `message`; it has no notion of a structured error payload. The protocol
 * therefore fixes one encoding, and it is part of the wire contract rather
 * than a daemon implementation detail:
 *
 * > **An RPC failure is an `Error` whose `message` is
 * > `JSON.stringify(SandboxdError)` and which carries no other properties.**
 *
 * Three consequences, all load-bearing for §6.1's "One module owns every
 * externally visible string":
 *
 * - The payload is *complete*: `details` survives, which §6.1 requires for
 *   `cursor-pruned`, `limit-exceeded` and `operation-conflict`. Sending the
 *   bare `code` would drop the only actionable part.
 * - The payload is *closed*: {@link decodeWireError} re-validates against
 *   {@link SandboxdErrorSchema}, so a message that is not a protocol error is
 *   a protocol violation, never something a client coerces into a plausible
 *   code.
 * - "No other properties" is a security requirement, not tidiness. Cap'n Web
 *   serializes an error's own enumerable properties, so anything hung off the
 *   Error becomes a second, unreviewed channel — exactly what §6.1's ban on
 *   raw SDK errors, host paths and stack traces exists to prevent.
 *
 * Both ends import these two functions so the encoding cannot drift.
 */
export function encodeWireError(error: SandboxdError): string {
  return JSON.stringify(error);
}

/**
 * Recover the {@link SandboxdError} from a wire message or a thrown `Error`.
 *
 * Returns `null` when the input is not a valid encoded protocol error — the
 * caller decides whether that is a protocol violation (it is) rather than
 * this function guessing a code.
 */
const WireErrorSourceSchema = z.union([
  z.string(),
  z.instanceof(Error).transform((error) => error.message).pipe(z.string()),
]);

export function decodeWireError<T>(source: T): SandboxdError | null {
  const sourceResult = WireErrorSourceSchema.safeParse(source);
  if (!sourceResult.success) return null;
  const { data: message } = sourceResult;

  let parsed;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  const result = SandboxdErrorSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

import { z } from "zod";

import { OperationIdSchema } from "./identifiers.js";
import { NonNegativeIntSchema, SequenceSchema } from "./primitives.js";

// --------------------------------------------------------------------------
// Closed error-code vocabulary
// --------------------------------------------------------------------------

export const ERROR_CODES = [
  "invalid-argument",
  "invalid-reference",
  "operation-conflict",
  "fenced",
  /** Non-ref resources only. Ref failures are `invalid-reference`. */
  "not-found",
  "host-capacity",
  "limit-exceeded",
  "cursor-pruned",
  "subscriber-lagged",
  "backend-failure",
  "outcome-unknown",
  /** The operation is not admissible in the resource's current state. */
  "invalid-state",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorCodeSchema = z.enum(ERROR_CODES);

// --------------------------------------------------------------------------
// Fixed message templates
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
// Closed per-code `details` schemas
// --------------------------------------------------------------------------

const artifactsExpired = {
  artifactsExpired: z.literal(true).optional(),
};

/** `cursor-pruned` → `{ earliestRetainedSequence }`. */
export const CursorPrunedDetailsSchema = z.strictObject({
  earliestRetainedSequence: SequenceSchema,
  ...artifactsExpired,
});
export type CursorPrunedDetails = z.infer<typeof CursorPrunedDetailsSchema>;

/** `limit-exceeded` → `{ limit }`. The bound that was exceeded. */
export const LimitExceededDetailsSchema = z.strictObject({
  limit: NonNegativeIntSchema,
  ...artifactsExpired,
});
export type LimitExceededDetails = z.infer<typeof LimitExceededDetailsSchema>;

/** `operation-conflict` → `{ operationId }`. */
export const OperationConflictDetailsSchema = z.strictObject({
  operationId: OperationIdSchema,
  ...artifactsExpired,
});
export type OperationConflictDetails = z.infer<
  typeof OperationConflictDetailsSchema
>;

/** Every other code: no payload beyond the replay marker. */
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
 * The three codes whose `details` is required have actionable payloads:
 * each precisely so callers can act on it (resume from
 * `earliestRetainedSequence`, report the `limit`, name the conflicting
 * `operationId`). Emitting them without their payload would strip the only
 * actionable information, so the schema requires it. Every other code has
 * optional `details`, matching `details?`.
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
// The wire encoding
// --------------------------------------------------------------------------

/**
 * ## How a `SandboxdError` travels over RPC
 *
 * Cap'n Web propagates a thrown `Error` to the caller, carrying its
 * `message`; it has no notion of a structured error payload. The protocol
 * therefore fixes one encoding, and it is part of the wire contract rather
 * than a daemon implementation detail:
 *
 * > **An RPC failure is an `Error` whose `message` is
 * > `JSON.stringify(SandboxdError)` and which carries no other properties.**
 *
 * Three consequences, all load-bearing for "One module owns every
 * externally visible string":
 *
 * - The payload is complete: `details` survives, which is required for
 *   `cursor-pruned`, `limit-exceeded` and `operation-conflict`. Sending the
 *   bare `code` would drop the only actionable part.
 * - The payload is *closed*: {@link decodeWireError} re-validates against
 *   {@link SandboxdErrorSchema}, so a message that is not a protocol error is
 *   a protocol violation, never something a client coerces into a plausible
 *   code.
 * - "No other properties" is a security requirement, not tidiness. Cap'n Web
 *   serializes an error's own enumerable properties, so anything hung off the
 *   Error becomes a second, unreviewed channel that could expose raw SDK
 *   errors, host paths, or stack traces.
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

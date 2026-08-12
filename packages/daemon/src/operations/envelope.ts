/**
 * The three-phase operation envelope. SPEC.md §8.3, §8.2, §8.7.
 *
 * §8.3: "Every external effect (`Machine.*` call, workspace/checkpoint
 * filesystem work) runs inside a three-phase envelope executed under that
 * mutex:
 *   1. **Admit** (SQLite tx): validate fencing generation, record operation
 *      `running` + transitional resource state ...
 *   2. **Effect**: the SDK/filesystem call.
 *   3. **Resolve** (SQLite tx): record terminal operation state + resource
 *      state.
 * ... The generation check is inside the admit transaction's UPDATE … WHERE."
 *
 * Everything the daemon mutates goes through {@link runOperation}. The caller
 * supplies three callbacks — `admit` (inside the admit tx), `effect` (outside
 * SQLite), `resolve` (inside the resolve tx) — and the envelope owns
 * idempotency, fencing, the mutex, sanitization, and the fault seams.
 *
 * ## Idempotency and replay (§8.2)
 *
 * "Acceptance inserts the operation row — `(owner_id, operation_id)` key;
 * recorded `kind`, `session_id`, `fencing_generation`, canonical `params_hash`
 * — in the same transaction as the mutation's first state transition. Replay
 * matching all recorded fields returns the recorded result; any mismatch →
 * `operation-conflict` [R2-11]."
 *
 * Ordering inside the admit transaction is therefore: **idempotency first**,
 * fencing second. That order is deliberate and has an observable consequence
 * worth stating: a replay carrying a *stale* generation matches its own
 * recorded generation and replays successfully, rather than failing `fenced`.
 * That is the right answer — the operation was admitted while the ref was
 * still current, and §8.2's replay guarantee is about the operation, not the
 * ref. A *new* operation id from a stale generation still fails `fenced`
 * before any effect, which is what §8.3 and §8.7 actually promise.
 *
 * ## Capability-producing replay (§8.2 [R2-12])
 *
 * "Capability-producing operations (`create`, `exec`) commit the resource row,
 * the sturdy-ref row, and the operation result in one transaction. On replay
 * after a lost response, the daemon **mints a fresh equivalent sturdy ref** in
 * a new transaction and returns it with a fresh live handle; replay is
 * semantically equivalent, not byte-identical."
 *
 * The envelope models this with two distinct hooks, matching the two distinct
 * transactions the spec describes:
 *
 * - `resolve` runs **inside the resolve transaction**. A capability-producing
 *   operation mints its sturdy-ref row there, alongside the resource row and
 *   the operation result, and returns `{ record, value }`: `record` is the
 *   durable *descriptor* persisted to `operations.result_json`, `value` is the
 *   live result handed to this (first) caller.
 * - `materialize` runs **only on the replay path**, after the recorded
 *   descriptor is read back, and is expected to open its **own** transaction
 *   (it is handed the `Journal`, not a `db`) to mint a fresh equivalent ref.
 *
 * A descriptor must therefore contain what a fresh ref can be minted *from*
 * (session id, command id, policy, generation) and must not contain the ref
 * itself — a replay that returned the recorded ref string would be
 * byte-identical replay of a capability, which [R2-12] explicitly rejects.
 *
 * Operations that produce no capability omit `materialize`; their recorded
 * descriptor *is* the result and replays byte-identically.
 */

import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";

import type { ErrorCode, SandboxdError, TerminalOperationState } from "@sandboxd/protocol";
import { createSandboxdError } from "@sandboxd/protocol";

import type { Clock } from "../clock.js";
import { SandboxdException, failure, sanitizeInternalReason } from "../errors.js";
import type { FaultInjector } from "../faults.js";
import { NoopFaultInjector, isInjectedCrash, operationKey } from "../faults.js";
import type { Journal } from "../journal/db.js";
import { hashParams } from "../journal/params-hash.js";
import type { JsonValue } from "../json.js";
import { SessionMutex } from "../sessions/mutex.js";
import {
  SANDBOXD_ATTRIBUTES,
  definedAttributes,
  recordOperation,
  setMainSpanAttributes,
} from "../telemetry/index.js";
import type { OperationKind } from "./kinds.js";

// --------------------------------------------------------------------------
// Distinguished control-flow errors
// --------------------------------------------------------------------------

/**
 * Thrown from an `effect` when the effect's outcome genuinely cannot be
 * determined — §8.5's 30 s `Machine.delete` bound, §9.3's "stream closure
 * without a durably observed exit". The envelope resolves the operation
 * `outcome-unknown` (§8.2: "surfaced, never auto-retried") and rethrows it as
 * the `outcome-unknown` wire error.
 */
export class UnknownOutcomeError extends Error {
  readonly internalReason: string;

  constructor(internalReason = "effect-outcome-unknown", options?: { cause?: unknown }) {
    super("operation outcome is unknown", options);
    this.name = "UnknownOutcomeError";
    this.internalReason = sanitizeInternalReason(internalReason);
  }
}

/**
 * Thrown after a resolve transaction commits when
 * {@link FaultInjector.dropResponseAfterCommit} is armed: the operation is
 * durably terminal, but the caller never learns its result (§8.2's lost
 * response, acceptance step 9). The correct client behaviour is to replay the
 * same `operationId`.
 */
export class DroppedResponseError extends Error {
  readonly ownerId: string;
  readonly operationId: string;

  constructor(ownerId: string, operationId: string) {
    super("response dropped after commit (injected fault)");
    this.name = "DroppedResponseError";
    this.ownerId = ownerId;
    this.operationId = operationId;
  }
}

// --------------------------------------------------------------------------
// Fault labels
// --------------------------------------------------------------------------

/**
 * The labeled crash points the envelope offers (§5 "crash-at-labeled-point").
 * Each is consulted twice: once with the bare label, once as
 * `` `${label}:${kind}` `` — so a test can arm "any operation" or "only this
 * kind of operation".
 *
 * `afterAdmit` is the interesting one for recovery: crashing there leaves the
 * operation row `running` with its transitional resource state committed,
 * which is exactly the input state §8.4's recovery table consumes.
 */
export const OPERATION_CRASH_POINTS = {
  beforeAdmit: "operation.before-admit",
  afterAdmit: "operation.after-admit",
  afterEffect: "operation.after-effect",
  afterResolve: "operation.after-resolve",
} as const;

export type OperationCrashPoint =
  (typeof OPERATION_CRASH_POINTS)[keyof typeof OPERATION_CRASH_POINTS];

/** The kind-qualified form of a crash point, e.g. `operation.after-admit:exec`. */
export function crashLabel(point: OperationCrashPoint, kind: OperationKind): string {
  return `${point}:${kind}`;
}

function crash(faults: FaultInjector, point: OperationCrashPoint, kind: OperationKind): void {
  faults.crashPoint(point);
  faults.crashPoint(crashLabel(point, kind));
}

// --------------------------------------------------------------------------
// Environment and callback contexts
// --------------------------------------------------------------------------

export interface OperationEnv {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly faults: FaultInjector;
  readonly mutex: SessionMutex;
}

/** The recorded identity of an operation (§8.2), shared by every callback. */
export interface OperationIdentity {
  readonly ownerId: string;
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly sessionId: string | null;
  readonly fencingGeneration: number | null;
  /** Canonical `params_hash`. The params themselves are never retained. */
  readonly paramsHash: string;
}

/** Runs inside the admit transaction, after the fencing check. */
export interface AdmitContext extends OperationIdentity {
  readonly db: DatabaseSync;
  readonly now: number;
  /**
   * Record the session id this operation created, for operations admitted
   * with `sessionId: null`.
   *
   * §8.1 gives `operations` a `session_id` column, but `create` mints the
   * session id *inside* its own admit transaction — there is nothing to
   * declare beforehand and nothing to fence against. Without this hook the
   * `creating` row would have no link back to its operation, and §8.4 pass 3
   * ("every repair updates resource and operation rows in one transaction")
   * would be unimplementable.
   *
   * The bound id is written into the operation row's `session_id` and is
   * deliberately **excluded from replay matching** (see
   * {@link recordedFieldsMatch}): the operation declared `null`, so `null` is
   * what a replay declares too, and `(owner_id, operation_id)` already
   * identifies the row uniquely.
   *
   * Throws if the operation declared a session id.
   */
  bindSessionId(sessionId: string): void;
}

/** Runs outside SQLite. Nothing here may touch the journal. */
export interface EffectContext extends OperationIdentity {
  readonly clock: Clock;
  readonly faults: FaultInjector;
  /** Forwards verbatim to {@link FaultInjector.crashPoint}. */
  crashPoint(label: string): void;
}

/** Runs inside the resolve transaction, before the operation row is updated. */
export interface ResolveContext<TRecord> extends OperationIdentity {
  readonly db: DatabaseSync;
  readonly now: number;
  /** Whatever the effect returned. */
  readonly record: TRecord;
}

/**
 * Runs inside the *failure* resolve transaction. This is the seam for §8.5's
 * compensating transitions ("`destroying → ready|stopped` is a legal,
 * journaled compensating transition").
 */
export interface CompensateContext extends OperationIdentity {
  readonly db: DatabaseSync;
  readonly now: number;
  readonly state: Extract<TerminalOperationState, "failed" | "outcome-unknown">;
  readonly error: SandboxdException;
}

/**
 * Runs on the replay path only, *outside* any transaction: open your own via
 * `journal.withTx` (§8.2 requires a fresh ref to be minted "in a new
 * transaction").
 */
export interface MaterializeContext extends OperationIdentity {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly replayed: true;
}

/** What `resolve` may return: the durable descriptor plus the live value. */
export interface ResolveOutcome<TRecord, TValue> {
  /** Persisted to `operations.result_json`. Defaults to the effect's return. */
  readonly record?: TRecord;
  /** Returned to this caller. Defaults to the record. */
  readonly value: TValue;
}

export interface RunOperationSpec<TRecord extends JsonValue, TValue = TRecord> {
  readonly ownerId: string;
  readonly operationId: string;
  readonly kind: OperationKind;
  /**
   * The session the operation serializes on, or `null` for an operation with
   * no session yet (`create`), which serializes per owner instead.
   */
  readonly sessionId: string | null;
  /**
   * Full parameters. Hashed (§8.2) and then discarded: the envelope never
   * persists or forwards them, which is what keeps exec env *values* out of
   * the journal (§8.1 [rev-8]).
   */
  readonly params: JsonValue;
  /**
   * The generation the caller's ref carries. `null` skips the fencing check
   * (only legitimate when no sandbox row exists yet, i.e. `create`).
   */
  readonly fencingGeneration: number | null;
  /** Admit-phase resource-state transition. Throw to refuse admission. */
  readonly admit?: (ctx: AdmitContext) => void;
  /** The external effect. */
  readonly effect: (ctx: EffectContext) => TRecord | Promise<TRecord>;
  /** Resolve-phase resource transition; may amend the record and supply the value. */
  readonly resolve?: (ctx: ResolveContext<TRecord>) => ResolveOutcome<TRecord, TValue> | void;
  /** Compensating transition when the effect fails (§8.5). */
  readonly compensate?: (ctx: CompensateContext) => void;
  /** Replay-path re-materialization (§8.2 [R2-12]). */
  readonly materialize?: (record: TRecord, ctx: MaterializeContext) => TValue | Promise<TValue>;
}

export interface OperationOutcome<TValue> {
  readonly value: TValue;
  readonly state: "succeeded";
  /** True when the value came from a recorded result rather than an effect. */
  readonly replayed: boolean;
}

// --------------------------------------------------------------------------
// Journal row shapes and SQL
// --------------------------------------------------------------------------

interface OperationRow {
  readonly owner_id: string;
  readonly operation_id: string;
  readonly kind: string;
  readonly session_id: string | null;
  readonly params_hash: string;
  readonly fencing_generation: number | null;
  readonly state: string;
  readonly result_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface LedgerRow {
  readonly owner_id: string;
  readonly operation_id: string;
  readonly kind: string;
  readonly session_id: string | null;
  readonly params_hash: string;
  readonly terminal_outcome: string;
  readonly created_at: number;
}

const SELECT_OPERATION = `
  SELECT owner_id, operation_id, kind, session_id, params_hash, fencing_generation,
         state, result_json, created_at, updated_at
    FROM operations
   WHERE owner_id = ? AND operation_id = ?`;

const SELECT_LEDGER = `
  SELECT owner_id, operation_id, kind, session_id, params_hash, terminal_outcome, created_at
    FROM operation_ledger
   WHERE owner_id = ? AND operation_id = ?`;

/** §8.3: "The generation check is inside the admit transaction's UPDATE … WHERE." */
const FENCE_GUARD = `
  UPDATE sandboxes
     SET fencing_generation = ?
   WHERE session_id = ? AND fencing_generation = ?`;

const SELECT_SANDBOX_GENERATION = `SELECT fencing_generation FROM sandboxes WHERE session_id = ?`;

const INSERT_OPERATION = `
  INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                          fencing_generation, state, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?)`;

const UPDATE_OPERATION_TERMINAL = `
  UPDATE operations
     SET state = ?, result_json = ?, updated_at = ?
   WHERE owner_id = ? AND operation_id = ?`;

const TERMINAL_OPERATION_STATE_SET: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "outcome-unknown",
]);

// --------------------------------------------------------------------------
// Sanitized failure records (§6.1)
// --------------------------------------------------------------------------

/**
 * What a non-succeeded operation stores in `result_json`.
 *
 * §6.1: raw SDK errors, host paths, stack traces, env values and archive
 * member names never leave the daemon, and "journal rows store internal reason
 * codes plus sanitized detail". So: the closed wire code, the closed wire
 * `details`, and a closed-shaped internal reason token. Never a message.
 */
interface FailureRecord {
  readonly code: ErrorCode;
  readonly internalReason?: string;
  readonly details?: SandboxdError["details"];
}

type MutableFailureRecord = {
  code: ErrorCode;
  internalReason?: string;
  details?: SandboxdError["details"];
};

/** `createSandboxdError` with the code narrowed at runtime rather than by types. */
const createWireError = createSandboxdError as (
  code: ErrorCode,
  init?: { details?: SandboxdError["details"]; retryable?: boolean },
) => SandboxdError;

function wireErrorFrom(
  code: ErrorCode,
  details: SandboxdError["details"] | undefined,
  artifactsExpired: boolean,
): SandboxdError {
  const merged = artifactsExpired ? { ...details, artifactsExpired: true as const } : details;
  const init = merged === undefined ? undefined : { details: merged };
  try {
    return createWireError(code, init);
  } catch {
    // A recorded code whose required `details` did not survive (or a code
    // this daemon no longer knows) degrades to an opaque backend failure
    // rather than leaking anything.
    return createWireError(
      "backend-failure",
      artifactsExpired
        ? { retryable: false, details: { artifactsExpired: true } }
        : { retryable: false },
    );
  }
}

interface ClassifiedEffectFailure {
  readonly state: Extract<TerminalOperationState, "failed" | "outcome-unknown">;
  readonly record: FailureRecord;
  readonly exception: SandboxdException;
}

/** Turn any thrown value into a sanitized, persistable failure record. */
function classifyEffectFailure<T>(error: T): ClassifiedEffectFailure {
  if (error instanceof UnknownOutcomeError) {
    const wire = createSandboxdError("outcome-unknown");
    return {
      state: "outcome-unknown",
      record: { code: "outcome-unknown", internalReason: error.internalReason },
      exception: new SandboxdException(wire, {
        internalReason: error.internalReason,
        terminalOutcome: "outcome-unknown",
        cause: error,
      }),
    };
  }

  if (error instanceof SandboxdException) {
    const record: MutableFailureRecord = { code: error.wire.code };
    if (error.internalReason !== undefined) record.internalReason = error.internalReason;
    if (error.wire.details !== undefined) record.details = error.wire.details;
    return { state: "failed", record, exception: error };
  }

  // Anything else — an SDK throw, a TypeError, a string — is opaque by
  // construction: only the fact of failure is recorded.
  const wire = createSandboxdError("backend-failure");
  return {
    state: "failed",
    record: { code: "backend-failure", internalReason: "effect-threw" },
    exception: new SandboxdException(wire, {
      internalReason: "effect-threw",
      terminalOutcome: "failed",
      cause: error,
    }),
  };
}

function conflict(operationId: string, internalReason: string): SandboxdException {
  return failure(createSandboxdError("operation-conflict", { details: { operationId } }), {
    internalReason,
  });
}

// --------------------------------------------------------------------------
// Admission
// --------------------------------------------------------------------------

type Admission<TRecord> =
  | { readonly kind: "admitted" }
  | {
      readonly kind: "replay-operation";
      readonly state: TerminalOperationState;
      readonly record: TRecord;
      readonly failureRecord: FailureRecord | undefined;
    }
  | { readonly kind: "replay-ledger"; readonly state: TerminalOperationState };

function recordedFieldsMatch(row: OperationRow, identity: OperationIdentity): boolean {
  // A session-less operation (`create`) binds its session id inside the admit
  // transaction (see AdmitContext.bindSessionId), so the recorded column holds
  // a value the replay cannot possibly declare. The other three recorded
  // fields plus the (owner_id, operation_id) key still pin the operation.
  const sessionMatches =
    identity.sessionId === null || (row.session_id ?? null) === identity.sessionId;
  return (
    row.kind === identity.kind &&
    sessionMatches &&
    row.params_hash === identity.paramsHash &&
    (row.fencing_generation ?? null) === identity.fencingGeneration
  );
}

function admitTransaction<TRecord extends JsonValue, TValue>(
  db: DatabaseSync,
  spec: RunOperationSpec<TRecord, TValue>,
  identity: OperationIdentity,
  now: number,
): Admission<TRecord> {
  const existing = db
    .prepare(SELECT_OPERATION)
    .get(identity.ownerId, identity.operationId) as OperationRow | undefined;

  if (existing !== undefined) {
    if (!recordedFieldsMatch(existing, identity)) {
      throw conflict(identity.operationId, "operation-params-mismatch");
    }
    if (!TERMINAL_OPERATION_STATE_SET.has(existing.state)) {
      // The session mutex serializes same-session operations in-process, so a
      // non-terminal row here means a previous daemon died between admit and
      // resolve. §8.4's recovery table is what terminalizes it at startup;
      // encountering one at runtime is honestly `outcome-unknown` (§8.2:
      // "surfaced, never auto-retried"). Re-executing would be the one thing
      // idempotency forbids.
      throw failure(createSandboxdError("outcome-unknown"), {
        internalReason: "operation-in-flight",
        terminalOutcome: "outcome-unknown",
      });
    }
    const state = existing.state as TerminalOperationState;
    if (state === "succeeded") {
      const record = (
        existing.result_json === null ? null : JSON.parse(existing.result_json)
      ) as TRecord;
      return { kind: "replay-operation", state, record, failureRecord: undefined };
    }
    return {
      kind: "replay-operation",
      state,
      record: null as TRecord,
      failureRecord:
        existing.result_json === null ? undefined : (JSON.parse(existing.result_json) as FailureRecord),
    };
  }

  // §8.2 [rev-6]: idempotency outlives artifact retention.
  const ledger = db
    .prepare(SELECT_LEDGER)
    .get(identity.ownerId, identity.operationId) as LedgerRow | undefined;
  if (ledger !== undefined) {
    // The ledger has no `fencing_generation` column (§8.1), so the recorded
    // fields it can compare are kind, session and params hash.
    const ledgerSessionMatches =
      identity.sessionId === null || (ledger.session_id ?? null) === identity.sessionId;
    if (
      ledger.kind !== identity.kind ||
      !ledgerSessionMatches ||
      ledger.params_hash !== identity.paramsHash
    ) {
      throw conflict(identity.operationId, "ledger-params-mismatch");
    }
    return { kind: "replay-ledger", state: ledger.terminal_outcome as TerminalOperationState };
  }

  // §8.3/§8.7: fencing generation validated inside the admit tx's UPDATE … WHERE.
  if (identity.fencingGeneration !== null) {
    if (identity.sessionId === null) {
      throw new TypeError("runOperation: fencingGeneration requires a sessionId");
    }
    const changes = Number(
      db
        .prepare(FENCE_GUARD)
        .run(identity.fencingGeneration, identity.sessionId, identity.fencingGeneration).changes,
    );
    if (changes === 0) {
      const row = db.prepare(SELECT_SANDBOX_GENERATION).get(identity.sessionId) as
        | { fencing_generation: number }
        | undefined;
      if (row === undefined) {
        // The ref named a session this journal does not have. §6.1: every
        // ref failure is `invalid-reference`, never `not-found`.
        throw failure(createSandboxdError("invalid-reference"), {
          internalReason: "session-row-missing",
        });
      }
      throw failure(createSandboxdError("fenced"), { internalReason: "stale-generation" });
    }
  }

  let boundSessionId = identity.sessionId;
  spec.admit?.({
    ...identity,
    db,
    now,
    bindSessionId: (sessionId: string): void => {
      if (identity.sessionId !== null) {
        throw new TypeError("bindSessionId is only valid for a session-less operation");
      }
      boundSessionId = sessionId;
    },
  });

  db.prepare(INSERT_OPERATION).run(
    identity.ownerId,
    identity.operationId,
    identity.kind,
    boundSessionId,
    identity.paramsHash,
    identity.fencingGeneration,
    now,
    now,
  );

  return { kind: "admitted" };
}

// --------------------------------------------------------------------------
// The envelope
// --------------------------------------------------------------------------

/**
 * Execute one operation under the §8.3 three-phase envelope.
 *
 * Resolves with the operation's value; throws {@link SandboxdException} for
 * every protocol-visible failure (`operation-conflict`, `fenced`,
 * `invalid-reference`, whatever the effect raised, `outcome-unknown`),
 * {@link DroppedResponseError} when the response fault is armed, and
 * `InjectedCrashError` when a crash point is armed — the last of which
 * deliberately leaves the operation row exactly as a dead daemon would.
 */
export function runOperation<TRecord extends JsonValue>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TRecord> & { readonly materialize?: undefined },
): Promise<OperationOutcome<TRecord>>;
export function runOperation<TRecord extends JsonValue, TValue>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TValue> & {
    readonly materialize: NonNullable<RunOperationSpec<TRecord, TValue>["materialize"]>;
  },
): Promise<OperationOutcome<TValue>>;
export function runOperation<TRecord extends JsonValue, TValue>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TValue>,
): Promise<OperationOutcome<TRecord | TValue>> {
  return runOperationInternal(env, spec);
}

function runOperationInternal<TRecord extends JsonValue, TValue>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TValue>,
): Promise<OperationOutcome<TRecord | TValue>> {
  const identity: OperationIdentity = {
    ownerId: spec.ownerId,
    operationId: spec.operationId,
    kind: spec.kind,
    sessionId: spec.sessionId,
    fencingGeneration: spec.fencingGeneration,
    paramsHash: hashParams(spec.params),
  };

  // §8.3: one mutex per session. An operation with no session yet (`create`)
  // serializes per owner, which is what §12's "<= 2 concurrent non-destroyed
  // sandboxes" admission check will need to be atomic against.
  const lockKey = spec.sessionId ?? `owner:${spec.ownerId}`;
  const waitStartedAt = performance.now();
  const operationStartedAt = waitStartedAt;
  let replayed = false;

  setMainSpanAttributes(definedAttributes([
    [SANDBOXD_ATTRIBUTES.ownerId, identity.ownerId],
    [SANDBOXD_ATTRIBUTES.sessionId, identity.sessionId ?? undefined],
    [SANDBOXD_ATTRIBUTES.operationId, identity.operationId],
    [SANDBOXD_ATTRIBUTES.operationKind, identity.kind],
    [SANDBOXD_ATTRIBUTES.operationReplayed, false],
  ]));

  return env.mutex.withSessionLock(lockKey, async () => {
    setMainSpanAttributes({
      [SANDBOXD_ATTRIBUTES.operationMutexWaitMs]: performance.now() - waitStartedAt,
    });
    try {
      const outcome = await runLocked(env, spec, identity, () => {
        replayed = true;
      });
      setMainSpanAttributes({
        [SANDBOXD_ATTRIBUTES.operationOutcome]: outcome.state,
        [SANDBOXD_ATTRIBUTES.operationReplayed]: outcome.replayed,
      });
      recordOperation(
        identity.kind,
        outcome.state,
        outcome.replayed,
        performance.now() - operationStartedAt,
      );
      return outcome;
    } catch (error) {
      const attributes = {
        [SANDBOXD_ATTRIBUTES.operationOutcome]: operationFailureOutcome(error),
      };
      setMainSpanAttributes(attributes);
      recordOperation(
        identity.kind,
        operationFailureOutcome(error),
        replayed,
        performance.now() - operationStartedAt,
      );
      throw error;
    }
  });
}

function operationFailureOutcome<T>(error: T): string {
  if (error instanceof SandboxdException && error.terminalOutcome !== undefined) {
    return error.terminalOutcome;
  }
  return "failed";
}

async function runLocked<TRecord extends JsonValue, TValue>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TValue>,
  identity: OperationIdentity,
  onReplay: () => void,
): Promise<OperationOutcome<TRecord | TValue>> {
  const { journal, clock, faults } = env;

  crash(faults, OPERATION_CRASH_POINTS.beforeAdmit, identity.kind);

  // ---- Phase 1: admit (one transaction) --------------------------------
  const admitStartedAt = performance.now();
  let admission: Admission<TRecord>;
  try {
    admission = journal.withTx((db) =>
      admitTransaction(db, spec, identity, clock.now()),
    ) as Admission<TRecord>;
  } finally {
    setMainSpanAttributes({
      [SANDBOXD_ATTRIBUTES.operationAdmitMs]: performance.now() - admitStartedAt,
    });
  }

  if (admission.kind === "replay-ledger") {
    onReplay();
    setMainSpanAttributes({ [SANDBOXD_ATTRIBUTES.operationReplayed]: true });
    throw ledgerReplayException(admission.state);
  }
  if (admission.kind === "replay-operation") {
    onReplay();
    setMainSpanAttributes({ [SANDBOXD_ATTRIBUTES.operationReplayed]: true });
    if (admission.state !== "succeeded") {
      throw replayFailureException(admission.failureRecord, admission.state);
    }
    if (spec.materialize === undefined) {
      return { value: admission.record, state: "succeeded", replayed: true };
    }
    const value = await spec.materialize(admission.record, {
      ...identity,
      journal,
      clock,
      replayed: true,
    });
    return { value, state: "succeeded", replayed: true };
  }

  crash(faults, OPERATION_CRASH_POINTS.afterAdmit, identity.kind);

  // ---- Phase 2: effect (outside SQLite) --------------------------------
  let record: TRecord;
  const effectStartedAt = performance.now();
  try {
    record = await spec.effect({
      ...identity,
      clock,
      faults,
      crashPoint: (label: string) => {
        faults.crashPoint(label);
      },
    });
  } catch (error) {
    setMainSpanAttributes({
      [SANDBOXD_ATTRIBUTES.operationEffectMs]: performance.now() - effectStartedAt,
    });
    // A crash point models daemon death: no resolve transaction is written,
    // and the operation row stays `running` for §8.4's recovery.
    if (error instanceof Error && isInjectedCrash(error)) throw error;
    const failureResolveStartedAt = performance.now();
    const resolved = resolveFailure(env, spec, identity, error);
    setMainSpanAttributes({
      [SANDBOXD_ATTRIBUTES.operationResolveMs]: performance.now() - failureResolveStartedAt,
    });
    throw resolved;
  }
  setMainSpanAttributes({
    [SANDBOXD_ATTRIBUTES.operationEffectMs]: performance.now() - effectStartedAt,
  });

  crash(faults, OPERATION_CRASH_POINTS.afterEffect, identity.kind);

  // ---- Phase 3: resolve (one transaction) ------------------------------
  let value!: TRecord | TValue;
  const resolveStartedAt = performance.now();
  journal.withTx((db) => {
    const now = clock.now();
    const outcome = spec.resolve?.({ ...identity, db, now, record });
    const persisted = outcome?.record === undefined ? record : outcome.record;
    value = outcome === undefined || outcome === null ? persisted : outcome.value;
    db.prepare(UPDATE_OPERATION_TERMINAL).run(
      "succeeded",
      JSON.stringify(persisted ?? null),
      now,
      identity.ownerId,
      identity.operationId,
    );
  });
  setMainSpanAttributes({
    [SANDBOXD_ATTRIBUTES.operationResolveMs]: performance.now() - resolveStartedAt,
  });

  crash(faults, OPERATION_CRASH_POINTS.afterResolve, identity.kind);
  if (faults.dropResponseAfterCommit(operationKey(identity.ownerId, identity.operationId))) {
    throw new DroppedResponseError(identity.ownerId, identity.operationId);
  }

  return { value, state: "succeeded", replayed: false };
}

/** Resolve transaction for a failed effect, then hand back what to throw. */
function resolveFailure<TRecord extends JsonValue, TValue, TError>(
  env: OperationEnv,
  spec: RunOperationSpec<TRecord, TValue>,
  identity: OperationIdentity,
  error: TError,
): Error {
  const { journal, clock, faults } = env;
  const classified = classifyEffectFailure(error);

  journal.withTx((db) => {
    const now = clock.now();
    spec.compensate?.({
      ...identity,
      db,
      now,
      state: classified.state,
      error: classified.exception,
    });
    db.prepare(UPDATE_OPERATION_TERMINAL).run(
      classified.state,
      JSON.stringify(classified.record),
      now,
      identity.ownerId,
      identity.operationId,
    );
  });

  crash(faults, OPERATION_CRASH_POINTS.afterResolve, identity.kind);
  if (faults.dropResponseAfterCommit(operationKey(identity.ownerId, identity.operationId))) {
    return new DroppedResponseError(identity.ownerId, identity.operationId);
  }
  return classified.exception;
}

/** Rebuild the exception a recorded non-succeeded operation replays as. */
function replayFailureException(
  record: FailureRecord | undefined,
  state: TerminalOperationState,
  artifactsExpired = false,
): SandboxdException {
  const code: ErrorCode = record?.code ?? (state === "outcome-unknown" ? "outcome-unknown" : "backend-failure");
  return new SandboxdException(wireErrorFrom(code, record?.details, artifactsExpired), {
    internalReason: record?.internalReason,
    terminalOutcome: state,
  });
}

/**
 * §8.2 [rev-6]: "Replaying an operation whose artifacts are gone returns its
 * recorded terminal outcome with `details.artifactsExpired: true` — it never
 * re-executes".
 *
 * **Judgment call (flagged).** The ledger row is deliberately compact: it
 * keeps the terminal *outcome* but not the result, so a replayed `succeeded`
 * operation has no value left to return. The envelope therefore surfaces every
 * ledger replay as a throw carrying `details.artifactsExpired: true`, mapping
 * the recorded outcome onto the closed §6.1 vocabulary:
 *
 * - `succeeded` → `not-found` (the operation did succeed; its artifacts are
 *   gone). `not-found` is "non-ref resources only" per §6.1, which fits: the
 *   missing thing is a journal artifact, not a reference.
 * - `failed` → `backend-failure`, non-retryable (the specific recorded code
 *   was not retained).
 * - `outcome-unknown` → `outcome-unknown`.
 *
 * In every case `SandboxdException.terminalOutcome` carries the exact recorded
 * outcome for daemon-side callers, and the operation is never re-executed.
 */
function ledgerReplayException(state: TerminalOperationState): SandboxdException {
  const code: ErrorCode =
    state === "succeeded" ? "not-found" : state === "failed" ? "backend-failure" : "outcome-unknown";
  return new SandboxdException(wireErrorFrom(code, undefined, true), {
    internalReason: "artifacts-expired",
    terminalOutcome: state,
  });
}

// --------------------------------------------------------------------------
// Ergonomic wrapper
// --------------------------------------------------------------------------

export interface OperationRunnerOptions {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly faults?: FaultInjector;
  readonly mutex?: SessionMutex;
}

/** `runOperation` with its environment bound. */
export class OperationRunner {
  readonly env: OperationEnv;

  constructor(options: OperationRunnerOptions) {
    this.env = {
      journal: options.journal,
      clock: options.clock,
      faults: options.faults ?? NoopFaultInjector,
      mutex: options.mutex ?? new SessionMutex(),
    };
  }

  get journal(): Journal {
    return this.env.journal;
  }

  get clock(): Clock {
    return this.env.clock;
  }

  get faults(): FaultInjector {
    return this.env.faults;
  }

  get mutex(): SessionMutex {
    return this.env.mutex;
  }

  run<TRecord extends JsonValue>(
    spec: RunOperationSpec<TRecord, TRecord> & { readonly materialize?: undefined },
  ): Promise<OperationOutcome<TRecord>>;
  run<TRecord extends JsonValue, TValue>(
    spec: RunOperationSpec<TRecord, TValue> & {
      readonly materialize: NonNullable<RunOperationSpec<TRecord, TValue>["materialize"]>;
    },
  ): Promise<OperationOutcome<TValue>>;
  run<TRecord extends JsonValue, TValue>(
    spec: RunOperationSpec<TRecord, TValue>,
  ): Promise<OperationOutcome<TRecord | TValue>> {
    return runOperationInternal(this.env, spec);
  }
}

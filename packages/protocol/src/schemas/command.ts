/**
 * Command wire types: `ExecRequest`, `CommandInfo`, and retained output.
 * The daemon's smol spool may use sequenced events internally, but those
 * cursors are deliberately not part of the portable wire contract.
 */

import { z } from "zod";

import { CommandIdSchema, OperationIdSchema, SandboxIdSchema } from "../identifiers.js";
import {
  containsControlCharacter,
  containsNul,
  EpochMillisSchema,
  isWithinWorkspace,
  KIB,
  MIB,
  SequenceSchema,
  utf8ByteLength,
} from "../primitives.js";
import { CommandReasonCodeSchema } from "../reason-codes.js";
import { CancelCauseSchema, CommandStateSchema } from "../states.js";

// --------------------------------------------------------------------------
// ExecRequest bounds (SPEC.md §9.1)
// --------------------------------------------------------------------------

/** "each arg <= 8 KiB" — bytes, not characters. */
export const ARG_MAX_BYTES = 8 * KIB;
/** "total <= 128 KiB" across all of argv. */
export const ARGV_MAX_TOTAL_BYTES = 128 * KIB;
/**
 * Judgment call: SPEC.md bounds argv only by bytes, which leaves a
 * pathological 100k-element array of empty strings admissible. 1024 entries
 * is far above any real command line and caps per-element parsing work.
 */
export const ARGV_MAX_ENTRIES = 1024;
/** "env <= 64 entries". */
export const ENV_MAX_ENTRIES = 64;
/** "names `[A-Z_][A-Z0-9_]*` <= 128 B". */
export const ENV_NAME_MAX_BYTES = 128;
/** "values <= 8 KiB". */
export const ENV_VALUE_MAX_BYTES = 8 * KIB;
/** SPEC.md §10.2 bounds workspace paths at 1 KiB; cwd uses the same bound. */
export const CWD_MAX_BYTES = 1 * KIB;
/** "`timeoutSeconds <= 1800`". */
export const TIMEOUT_SECONDS_MIN = 1;
export const TIMEOUT_SECONDS_MAX = 1800;

/**
 * SPEC.md §9.1 [R1-10]: "names must not collide with a fixed denylist
 * (`LD_*`, `ENV`, `BASH_ENV`, `SHELLOPTS`, `IFS`, `PS4`, `PATH`)".
 */
export const ENV_NAME_DENYLIST = [
  "ENV",
  "BASH_ENV",
  "SHELLOPTS",
  "IFS",
  "PS4",
  "PATH",
] as const;

export const ENV_NAME_DENIED_PREFIXES = ["LD_"] as const;

/** True when an env name is forbidden by the §9.1 denylist. */
export function isDeniedEnvName(name: string): boolean {
  if ((ENV_NAME_DENYLIST as readonly string[]).includes(name)) return true;
  return ENV_NAME_DENIED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const ArgSchema = z
  .string()
  .refine((value) => !containsNul(value), {
    error: "argv entries must not contain NUL",
  })
  .refine((value) => utf8ByteLength(value) <= ARG_MAX_BYTES, {
    error: `each argv entry must be at most ${ARG_MAX_BYTES} bytes`,
  });

export const ArgvSchema = z
  .array(ArgSchema)
  .min(1, { error: "argv must not be empty" })
  .max(ARGV_MAX_ENTRIES)
  .refine(
    (argv) => argv.reduce((total, arg) => total + utf8ByteLength(arg), 0) <= ARGV_MAX_TOTAL_BYTES,
    { error: `argv must total at most ${ARGV_MAX_TOTAL_BYTES} bytes` },
  );

export const EnvNameSchema = z
  .string()
  .max(ENV_NAME_MAX_BYTES)
  .regex(/^[A-Z_][A-Z0-9_]*$/u, {
    error: "env names must match [A-Z_][A-Z0-9_]*",
  })
  .refine((name) => !isDeniedEnvName(name), {
    error: "env name is on the fixed denylist",
  });

export const EnvValueSchema = z
  .string()
  .refine((value) => !containsNul(value), {
    error: "env values must not contain NUL",
  })
  .refine((value) => utf8ByteLength(value) <= ENV_VALUE_MAX_BYTES, {
    error: `env values must be at most ${ENV_VALUE_MAX_BYTES} bytes`,
  });

export const EnvSchema = z
  .record(EnvNameSchema, EnvValueSchema)
  .refine((env) => Object.keys(env).length <= ENV_MAX_ENTRIES, {
    error: `env must have at most ${ENV_MAX_ENTRIES} entries`,
  });

/**
 * SPEC.md §9.1: "cwd is an absolute path, lexically normalized, required to
 * be `/workspace` or below".
 *
 * Control characters (NUL included) are rejected as well — a judgment call
 * consistent with §6.1's escaping requirement and §10.2's rejection of
 * control bytes in archive member names. Only the lexical half of the check
 * lives here; §9.1's in-guest resolution with symlink-escape rejection is a
 * daemon responsibility performed immediately before exec.
 */
export const WorkspacePathSchema = z
  .string()
  .min(1)
  .refine((value) => utf8ByteLength(value) <= CWD_MAX_BYTES, {
    error: `path must be at most ${CWD_MAX_BYTES} bytes`,
  })
  .refine((value) => !containsControlCharacter(value), {
    error: "path must not contain control characters",
  })
  .refine((value) => isWithinWorkspace(value), {
    error: "cwd must be an absolute path at or below /workspace, with no '..' segments",
  });

/**
 * SPEC.md §6: `exec(req: ExecRequest)`.
 *
 * `operationId` is required (§8.2: "Every mutation carries `operationId`").
 * `env`, `cwd` and `timeoutSeconds` are optional: the spec states bounds for
 * each but also gives the daemon a fixed default environment (§9.2), a
 * `/workspace` root (§10.1) and a maximum command duration advertised as
 * `limits.maxCommandSeconds` (§6.4), so omission is meaningful and the
 * defaults are daemon-side. Flagged as a judgment call.
 */
export const ExecRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  argv: ArgvSchema,
  env: EnvSchema.optional(),
  cwd: WorkspacePathSchema.optional(),
  timeoutSeconds: z.int().min(TIMEOUT_SECONDS_MIN).max(TIMEOUT_SECONDS_MAX).optional(),
});

export type ExecRequest = z.infer<typeof ExecRequestSchema>;

// --------------------------------------------------------------------------
// CommandInfo (SPEC.md §6.3, §9.3, §9.5)
// --------------------------------------------------------------------------

/**
 * Judgment call: SPEC.md does not bound `exit_code`. POSIX wait statuses
 * expose an 8-bit exit code, so 0–255 is used. A signal-terminated command is
 * *not* reported as an exit code: §9.3 requires a terminal `reasonCode`
 * (`canceled`, `timeout`, `guest-stop`, ...) instead.
 */
export const ExitCodeSchema = z.int().min(0).max(255);

/**
 * The client-visible command fields required by SPEC.md §6.3. Withheld from
 * the §8.1 `commands` row: `operation_id`, `argv_json`, `env_names_json` and
 * `cwd` (the caller supplied them and §6.1 keeps env detail internal).
 */
export const CommandInfoSchema = z.strictObject({
  commandId: CommandIdSchema,
  sessionId: SandboxIdSchema,
  state: CommandStateSchema,
  /** Present only for `succeeded`/`failed`, per §9.3's single terminal tx. */
  exitCode: ExitCodeSchema.optional(),
  reasonCode: CommandReasonCodeSchema.optional(),
  /** Set once cancellation is requested (§9.3, §9.4). */
  cancelCause: CancelCauseSchema.optional(),
  createdAt: EpochMillisSchema,
  /** Set when the §9.2 handshake commits `running`. */
  startedAt: EpochMillisSchema.optional(),
  /** Set by the §9.3 terminal transaction. */
  endedAt: EpochMillisSchema.optional(),
});

export type CommandInfo = z.infer<typeof CommandInfoSchema>;

// --------------------------------------------------------------------------
// Internal spool event shapes
// --------------------------------------------------------------------------

/**
 * Judgment call: SPEC.md does not bound a single event's payload. §6.2 caps
 * an RPC message at 1 MiB, which is the hard ceiling any event must respect;
 * §9.5's batching (flush <= 50 ms or 64 KiB) keeps real events far below it.
 */
export const EVENT_DATA_MAX_BYTES = 1 * MIB;

export const EventDataSchema = z
  .instanceof(Uint8Array)
  .refine((data) => data.byteLength <= EVENT_DATA_MAX_BYTES, {
    error: `event data must be at most ${EVENT_DATA_MAX_BYTES} bytes`,
  });

/**
 * SPEC.md §6 key rules: "`CommandEvent` is a strict discriminated union —
 * `{ sequence, kind: "stdout" | "stderr", data }` |
 * `{ sequence, kind: "exit", exitCode }` |
 * `{ sequence, kind: "error", reasonCode }` — no variant admits another
 * variant's fields. `sequence` is daemon-assigned, contiguous, starting at 1."
 *
 * Every variant is a strict object, so `{ kind: "exit", exitCode, data }` and
 * `{ kind: "stdout", data, reasonCode }` are both rejected.
 */
export const CommandEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    sequence: SequenceSchema,
    kind: z.literal("stdout"),
    data: EventDataSchema,
  }),
  z.strictObject({
    sequence: SequenceSchema,
    kind: z.literal("stderr"),
    data: EventDataSchema,
  }),
  z.strictObject({
    sequence: SequenceSchema,
    kind: z.literal("exit"),
    exitCode: ExitCodeSchema,
  }),
  z.strictObject({
    sequence: SequenceSchema,
    kind: z.literal("error"),
    reasonCode: CommandReasonCodeSchema,
  }),
]);

export type CommandEvent = z.infer<typeof CommandEventSchema>;

export const COMMAND_EVENT_KINDS = ["stdout", "stderr", "exit", "error"] as const;
export type CommandEventKind = (typeof COMMAND_EVENT_KINDS)[number];

// These types remain exported for the daemon's exact smol spool. They are
// intentionally absent from the capability interfaces and client surface.

export const OutputRetentionSchema = z.enum(["complete", "truncated", "unknown"]);
export type OutputRetention = z.infer<typeof OutputRetentionSchema>;

export const CommandOutputSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  retention: OutputRetentionSchema,
});
export type CommandOutput = z.infer<typeof CommandOutputSchema>;

export const CommandOutputEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stdout"), text: z.string() }),
  z.strictObject({ kind: z.literal("stderr"), text: z.string() }),
]);
export type CommandOutputEvent = z.infer<typeof CommandOutputEventSchema>;

export const ReadOutputRequestSchema = z.strictObject({
  maxBytes: z.int().min(1).max(8 * MIB).optional(),
});
export type ReadOutputRequest = z.infer<typeof ReadOutputRequestSchema>;

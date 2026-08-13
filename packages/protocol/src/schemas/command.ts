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
// ExecRequest bounds
// --------------------------------------------------------------------------

/** "each arg <= 8 KiB" — bytes, not characters. */
export const ARG_MAX_BYTES = 8 * KIB;
/** "total <= 128 KiB" across all of argv. */
export const ARGV_MAX_TOTAL_BYTES = 128 * KIB;
export const ARGV_MAX_ENTRIES = 1024;
/** "env <= 64 entries". */
export const ENV_MAX_ENTRIES = 64;
/** "names `[A-Z_][A-Z0-9_]*` <= 128 B". */
export const ENV_NAME_MAX_BYTES = 128;
/** "values <= 8 KiB". */
export const ENV_VALUE_MAX_BYTES = 8 * KIB;
export const CWD_MAX_BYTES = 1 * KIB;
/** "`timeoutSeconds <= 1800`". */
export const TIMEOUT_SECONDS_MIN = 1;
export const TIMEOUT_SECONDS_MAX = 1800;

export const ENV_NAME_DENYLIST = [
  "ENV",
  "BASH_ENV",
  "SHELLOPTS",
  "IFS",
  "PS4",
  "PATH",
] as const;

export const ENV_NAME_DENIED_PREFIXES = ["LD_"] as const;

/** True when an env name is forbidden by the denylist. */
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

export const ExecRequestSchema = z.strictObject({
  operationId: OperationIdSchema,
  argv: ArgvSchema,
  env: EnvSchema.optional(),
  cwd: WorkspacePathSchema.optional(),
  timeoutSeconds: z.int().min(TIMEOUT_SECONDS_MIN).max(TIMEOUT_SECONDS_MAX).optional(),
});

export type ExecRequest = z.infer<typeof ExecRequestSchema>;

// --------------------------------------------------------------------------
// CommandInfo
// --------------------------------------------------------------------------

export const ExitCodeSchema = z.int().min(0).max(255);

export const CommandInfoSchema = z.strictObject({
  commandId: CommandIdSchema,
  sessionId: SandboxIdSchema,
  state: CommandStateSchema,
  /** Present only for `succeeded`/`failed`, per single terminal tx. */
  exitCode: ExitCodeSchema.optional(),
  reasonCode: CommandReasonCodeSchema.optional(),
  /** Set once cancellation is requested. */
  cancelCause: CancelCauseSchema.optional(),
  createdAt: EpochMillisSchema,
  /** Set when the handshake commits `running`. */
  startedAt: EpochMillisSchema.optional(),
  /** Set by the terminal transaction. */
  endedAt: EpochMillisSchema.optional(),
});

export type CommandInfo = z.infer<typeof CommandInfoSchema>;

// --------------------------------------------------------------------------
// Internal spool event shapes
// --------------------------------------------------------------------------

export const EVENT_DATA_MAX_BYTES = 1 * MIB;

export const EventDataSchema = z
  .instanceof(Uint8Array)
  .refine((data) => data.byteLength <= EVENT_DATA_MAX_BYTES, {
    error: `event data must be at most ${EVENT_DATA_MAX_BYTES} bytes`,
  });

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

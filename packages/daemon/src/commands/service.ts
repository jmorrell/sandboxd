/**
 * The command runtime. SPEC.md §9 in full, §8.3, §8.4 pass 2.
 *
 * User commands are detached managed jobs. Short backend calls install and
 * launch a fixed guest runner, read its atomic state and immutable output
 * chunks, acknowledge copied chunks, and request cancellation. A running
 * user process never occupies the embedded SDK operation queue.
 *
 * ## The two truths this module exists to keep
 *
 * - **§9.3 terminal truth.** "Exactly one transaction commits: the terminal
 *   `exit`/`error` event, the command's terminal state + `ended_at` +
 *   `exit_code`/`reason_code`, and any dependent operation transition. Stream
 *   closure without a durably observed exit → `interrupted` (known cause) or
 *   `outcome-unknown`; **never inferred success**." No path here writes a
 *   terminal state outside `CommandSpool.commitTerminal`.
 * - **§9.4 honesty.** A command becomes terminal only after a valid runner
 *   snapshot reports its result, or after the runner itself is confirmed
 *   gone. Signaling alone is never treated as proof of death.
 *
 * ## In-memory runtime state (§3 F1/F2)
 *
 * Poll cursors and timers exist only in this process. A daemon restart kills
 * the local VM, and recovery terminalizes non-settled commands (§8.4 pass 2).
 */

import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";

import { ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Attributes, Span } from "@opentelemetry/api";

import type {
  CancelCause,
  CommandInfo,
  CommandReasonCode,
  ExecRequest,
  Permission,
} from "@sandboxd/protocol";
import {
  CommandIdSchema,
  CommandInfoSchema,
  ExecRequestSchema,
  PermissionPolicySchema,
  createSandboxdError,
} from "@sandboxd/protocol";
import { z } from "zod";

import type { SandboxBackend } from "../backend/types.js";
import type { Clock, TimerHandle } from "../clock.js";
import type { DaemonConfig } from "../config.js";
import { SandboxdException, failure } from "../errors.js";
import type { FaultInjector } from "../faults.js";
import { NoopFaultInjector } from "../faults.js";
import type { Journal } from "../journal/db.js";
import { appendEvent } from "../journal/events.js";
import { envNames } from "../journal/params-hash.js";
import type { JsonObject } from "../json.js";
import { runOperation } from "../operations/envelope.js";
import type { OperationEnv } from "../operations/envelope.js";
import { mintRef } from "../refs/sturdy-refs.js";
import { requireSandboxRow } from "../sandboxes/rows.js";
import { assertAdmissible } from "../sandboxes/state-machine.js";
import { SessionMutex } from "../sessions/mutex.js";
import {
  INSTRUMENTATION_NAME,
  SANDBOXD_ATTRIBUTES,
  SERVICE_VERSION,
  activeRpcSessionContext,
  linksToMainSpan,
  recordCommandTerminal,
} from "../telemetry/index.js";
import type { CommandRow } from "./rows.js";
import { requireCommandRow, toCommandInfo } from "./rows.js";
import { DEFAULT_CWD, buildKillArgv } from "./shim.js";
import {
  JOB_PROTOCOL_VERSION,
  JOB_RUNNER_PATH,
  JOB_RUNNER_TEXT,
  JOB_UNACKED_OUTPUT_BYTES,
  buildFakeJobLaunchArgv,
  buildSmolJobLaunchArgv,
  encodeJobRequest,
  jobAckPath,
  jobCancelPath,
  jobDirectory,
  jobEventPath,
  jobRequestPath,
  jobStatePath,
  parseJobEvent,
  parseJobState,
  type JobState,
} from "./job-runner.js";
import type { TerminalEvent } from "./spool.js";
import { CommandSpool } from "./spool.js";

// --------------------------------------------------------------------------
// Bounds (§9.6) and vocabulary
// --------------------------------------------------------------------------

/** §9.6: "<= 8 concurrent running commands" per sandbox. */
export const MAX_RUNNING_COMMANDS = 8;
/** The local smolmachines SDK permits only one active machine operation. */
export const SMOL_LOCAL_MAX_RUNNING_COMMANDS = MAX_RUNNING_COMMANDS;

export function maxConcurrentCommands(backend: Pick<SandboxBackend, "id">): number {
  return backend.id === "smol-local" ? SMOL_LOCAL_MAX_RUNNING_COMMANDS : MAX_RUNNING_COMMANDS;
}

/** §9.6: "<= 100 commands/hour" per sandbox. */
export const MAX_COMMANDS_PER_HOUR = 100;
export const COMMANDS_PER_HOUR_WINDOW_MS = 3_600_000;

/** §9.4: "SIGTERM, 5 s, SIGKILL". */
export const SIGTERM_GRACE_MS = 5_000;

/** §6: milestone one issues `command.read|command.cancel` command refs. */
export const COMMAND_REF_POLICY: readonly Permission[] = Object.freeze([
  "command.read",
  "command.cancel",
]);

/**
 * §9.4/§9.3: which terminal state a settled cancellation commits, per cause.
 *
 * `stop` is `interrupted`/`guest-stop` because §9.4 says so in as many words:
 * "commands whose streams end without exit events become `interrupted`
 * (`guest-stop`)". `destroy` follows `user`: the caller asked for the sandbox
 * to go away and the command went with it, which is a cancellation, not an
 * interruption of work that was expected to continue.
 */
export const CANCEL_TERMINAL: Readonly<
  Record<CancelCause, { state: "canceled" | "timeout" | "interrupted"; reason: CommandReasonCode }>
> = Object.freeze({
  user: { state: "canceled", reason: "canceled" },
  timeout: { state: "timeout", reason: "timeout" },
  stop: { state: "interrupted", reason: "guest-stop" },
  destroy: { state: "canceled", reason: "canceled" },
});

// --------------------------------------------------------------------------
// Requests
// --------------------------------------------------------------------------

export interface ExecCommandRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly fencingGeneration: number;
  readonly request: ExecRequest;
}

export interface StartedCommandRecord {
  readonly commandId: string;
  /** §8.6 command ref, `command.read|command.cancel` (§6). */
  readonly commandRef: string;
  readonly info: CommandInfo;
}

export interface CancelCommandRequest {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly commandId: string;
  readonly operationId: string;
  readonly fencingGeneration: number;
}

/** What `SandboxService` needs from the runtime for §9.4's stop-order. */
export interface CommandRuntime {
  settleCommands(sessionId: string, cause: "stop" | "destroy"): Promise<SettleResult>;
}

export interface SettleResult {
  /** True when every command reached a terminal state. */
  readonly settled: boolean;
  /** Commands still holding a live stream (§9.4's honest failure). */
  readonly live: readonly string[];
  /** Whether this attempt used SIGKILL from the start (§9.4 escalation). */
  readonly escalated: boolean;
}

// --------------------------------------------------------------------------
// Live state
// --------------------------------------------------------------------------

interface LiveCommand {
  readonly commandId: string;
  readonly sessionId: string;
  readonly machineName: string;
  readonly bootId: string;
  /** Resolves once the terminal transaction has committed. Never rejects. */
  readonly terminal: Promise<void>;
  timeoutTimer: TimerHandle | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  polling: boolean;
  guestSequence: number;
  quietPolls: number;
  readonly nonce: string;
  cancelCause: CancelCause | null;
  killed: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  readonly deadlineAt: number;
  readonly telemetrySpan: Span;
}

const commandTracer = trace.getTracer(INSTRUMENTATION_NAME, SERVICE_VERSION);

// --------------------------------------------------------------------------
// Service
// --------------------------------------------------------------------------

export interface CommandServiceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly backend: SandboxBackend;
  readonly config: DaemonConfig;
  readonly mutex: SessionMutex;
  readonly faults?: FaultInjector;
  readonly spool?: CommandSpool;
  readonly newCommandId: () => string;
}

export class CommandService implements CommandRuntime {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #backend: SandboxBackend;
  readonly #config: DaemonConfig;
  readonly #mutex: SessionMutex;
  readonly #env: OperationEnv;
  readonly #spool: CommandSpool;
  readonly #newCommandId: () => string;
  readonly #live = new Map<string, LiveCommand>();
  #closed = false;

  constructor(deps: CommandServiceDeps) {
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#backend = deps.backend;
    this.#config = deps.config;
    this.#mutex = deps.mutex;
    this.#env = {
      journal: deps.journal,
      clock: deps.clock,
      faults: deps.faults ?? NoopFaultInjector,
      mutex: deps.mutex,
    };
    this.#spool = deps.spool ?? new CommandSpool({ journal: deps.journal, clock: deps.clock });
    this.#newCommandId = deps.newCommandId;
  }

  get spool(): CommandSpool {
    return this.#spool;
  }

  /** Commands this process is holding a stream for. */
  liveCommandIds(): string[] {
    return [...this.#live.keys()];
  }

  inspect(commandId: string): CommandInfo {
    return toCommandInfo(requireCommandRow(this.#journal.db, commandId));
  }

  listCommands(sessionId: string): CommandInfo[] {
    const rows = this.#journal.queryAll<CommandRow>(
      `SELECT * FROM commands WHERE session_id = ? ORDER BY created_at DESC, command_id DESC`,
      sessionId,
    );
    return rows.map((row) => toCommandInfo(row));
  }

  // ------------------------------------------------------------------------
  // exec (§9.1, §9.2, §9.6)
  // ------------------------------------------------------------------------

  async exec(request: ExecCommandRequest): Promise<StartedCommandRecord> {
    const parsed = ExecRequestSchema.safeParse(request.request);
    if (!parsed.success) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "exec-request-invalid",
      });
    }
    const req = parsed.data;
    const cwd = req.cwd ?? DEFAULT_CWD;
    const timeoutSeconds = req.timeoutSeconds ?? this.#config.commandTimeoutSecondsDefault;

    let commandId = "";
    let machineName = "";
    let launched: LaunchOutcome | null = null;
    let commandSpan: Span | undefined;
    let commandSpanStartedAt = 0;

    const finishCommandSpan = (attributes: Attributes, failed = false): void => {
      if (commandSpan === undefined) return;
      commandSpan.setAttributes(attributes);
      if (failed) commandSpan.setStatus({ code: SpanStatusCode.ERROR });
      const terminalState = String(attributes["sandboxd.command.state"] ?? "failed");
      // `operation-failed` can mean the launch operation lost its response
      // after the command was accepted; it is not a terminal command state.
      if (terminalState !== "operation-failed") {
        recordCommandTerminal({
          state: terminalState,
          durationMs: performance.now() - commandSpanStartedAt,
          stdoutBytes: 0,
          stderrBytes: 0,
          retainedBytes: 0,
        });
      }
      commandSpan.end();
      commandSpan = undefined;
    };

    const outcome = await runOperation<JsonObject, StartedCommandRecord>(this.#env, {
      ownerId: request.ownerId,
      operationId: req.operationId,
      kind: "exec",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      // §8.1 [rev-8]: env *values* are covered by this hash and never stored.
      params: { argv: req.argv, cwd, env: req.env ?? {}, timeoutSeconds },
      admit: (ctx) => {
        const sandbox = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(sandbox.state, "exec");
        machineName = sandbox.machine_name;
        this.#assertCommandBudget(ctx.db, request.sessionId, ctx.now);

        commandId = this.#newCommandId();
        commandSpanStartedAt = performance.now();
        commandSpan = commandTracer.startSpan("sandboxd.command", {
          attributes: {
            [SANDBOXD_ATTRIBUTES.main]: true,
            [SANDBOXD_ATTRIBUTES.ownerId]: request.ownerId,
            [SANDBOXD_ATTRIBUTES.sessionId]: request.sessionId,
            [SANDBOXD_ATTRIBUTES.commandId]: commandId,
            [SANDBOXD_ATTRIBUTES.operationId]: req.operationId,
            "sandboxd.command.argv_count": req.argv.length,
            "sandboxd.command.env_key_count": Object.keys(req.env ?? {}).length,
            "sandboxd.command.cwd_category": cwd === DEFAULT_CWD ? "workspace-root" : "workspace-relative",
            "sandboxd.command.timeout_seconds": timeoutSeconds,
          },
          links: linksToMainSpan(),
        }, activeRpcSessionContext() ?? ROOT_CONTEXT);
        // §9.2: "The command journals as `accepted`, then launches".
        ctx.db
          .prepare(
            `INSERT INTO commands (command_id, session_id, operation_id, argv_json, cwd,
                                   env_names_json, timeout_seconds, state, cancel_cause,
                                   exit_code, reason_code, next_sequence, spool_bytes,
                                   earliest_retained_sequence, created_at, started_at, ended_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, NULL, NULL, 1, 0, 1, ?, NULL, NULL)`,
          )
          .run(
            commandId,
            request.sessionId,
            req.operationId,
            JSON.stringify(req.argv),
            cwd,
            // §8.1 [rev-8]: names only; values live in daemon memory only.
            JSON.stringify(envNames(req.env)),
            timeoutSeconds,
            ctx.now,
          );
      },
      effect: async () => {
        launched = await this.#launch({
          commandId,
          sessionId: request.sessionId,
          machineName,
          argv: req.argv,
          cwd,
          env: req.env ?? {},
          timeoutSeconds,
        });
        return { commandId };
      },
      resolve: (ctx) => {
        // §9.2: "marks the command `running` only after the handshake line
        // arrives"; §9.3: the exec operation succeeds once identity + launch
        // are durable.
        ctx.db
          .prepare(`UPDATE commands SET state = 'running', started_at = ? WHERE command_id = ?`)
          .run(ctx.now, commandId);
        const refPolicy = [...COMMAND_REF_POLICY];
        const refGeneration = request.fencingGeneration;
        const minted = mintRef(ctx.db, {
          kind: "command",
          sessionId: request.sessionId,
          commandId,
          ownerId: request.ownerId,
          policy: refPolicy,
          fencingGeneration: refGeneration,
          now: ctx.now,
        });
        appendEvent(ctx.db, {
          sessionId: request.sessionId,
          kind: "command-launched",
          detail: { commandId, timeoutSeconds },
          now: ctx.now,
        });
        const info = toCommandInfo(requireCommandRow(ctx.db, commandId));
        return {
          record: { commandId, refPolicy, refGeneration },
          value: { commandId, commandRef: minted.ref, info },
        };
      },
      compensate: (ctx) => {
        // §9.2: "if the stream ends before the handshake, the command is
        // `failed` (`launch-failed`), never `outcome-unknown`." The command's
        // terminal row and the operation's failure land in this one
        // transaction (§9.3).
        commitTerminalRow(ctx.db, {
          commandId,
          state: "failed",
          event: { kind: "error", reasonCode: "launch-failed" },
          reasonCode: "launch-failed",
          now: ctx.now,
        });
        finishCommandSpan({
          "sandboxd.command.state": "failed",
          "sandboxd.command.reason_code": "launch-failed",
          "sandboxd.command.launch_ms": performance.now() - commandSpanStartedAt,
        }, true);
      },
      materialize: (record, ctx) =>
        // §8.2 [R2-12] + the step-3 descriptor rule: the replay ref carries the
        // policy and generation recorded at first execution, so replaying an
        // old operationId after a fence advance cannot resurrect
        // `command.cancel` (a write, §8.7).
        ctx.journal.withTx((db) => {
          const descriptor = readCommandDescriptor(record);
          const row = requireCommandRow(db, descriptor.commandId);
          const minted = mintRef(db, {
            kind: "command",
            sessionId: row.session_id,
            commandId: descriptor.commandId,
            ownerId: request.ownerId,
            policy: descriptor.refPolicy,
            fencingGeneration: descriptor.refGeneration,
            now: ctx.clock.now(),
          });
          return {
            commandId: descriptor.commandId,
            commandRef: minted.ref,
            info: toCommandInfo(row),
          };
        }),
    }).catch((error) => {
      finishCommandSpan({ "sandboxd.command.state": "operation-failed" }, true);
      throw error;
    });

    // The stream is pumped only on the path that actually launched it: a
    // replay returns a fresh ref for a command that is already running (or
    // long finished), and must not start a second pump.
    if (!outcome.replayed && launched !== null) {
      if (commandSpan === undefined) {
        throw new TypeError("command telemetry span missing after launch");
      }
      commandSpan?.setAttribute(
        "sandboxd.command.launch_ms",
        performance.now() - commandSpanStartedAt,
      );
      this.#startPump(launched, commandSpan);
      commandSpan = undefined;
    }
    return outcome.value;
  }

  /** §9.6: "<= 8 concurrent running commands ... <= 100 commands/hour". */
  #assertCommandBudget(db: DatabaseSync, sessionId: string, now: number): void {
    const running = db
      .prepare(
        `SELECT count(*) AS n FROM commands
          WHERE session_id = ? AND state IN ('accepted', 'running', 'cancel_requested')`,
      )
      .get(sessionId) as { n: number };
    const limit = maxConcurrentCommands(this.#backend);
    if (running.n >= limit) {
      throw failure(
        createSandboxdError("limit-exceeded", { details: { limit } }),
        { internalReason: "concurrent-commands" },
      );
    }
    const hourly = db
      .prepare(`SELECT count(*) AS n FROM commands WHERE session_id = ? AND created_at > ?`)
      .get(sessionId, now - COMMANDS_PER_HOUR_WINDOW_MS) as { n: number };
    if (hourly.n >= MAX_COMMANDS_PER_HOUR) {
      throw failure(
        createSandboxdError("limit-exceeded", { details: { limit: MAX_COMMANDS_PER_HOUR } }),
        { internalReason: "commands-per-hour" },
      );
    }
  }

  // ------------------------------------------------------------------------
  // §9.2 launch handshake
  // ------------------------------------------------------------------------

  async #launch(spec: {
    commandId: string;
    sessionId: string;
    machineName: string;
    argv: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
    timeoutSeconds: number;
  }): Promise<LaunchOutcome> {
    const bootId = await this.#backend.bootId(spec.machineName);
    if (bootId === null) {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "machine-missing",
      });
    }

    const handle = this.#backend.machineHandle(spec.machineName);
    const deadlineAt = this.#clock.now() + spec.timeoutSeconds * 1000;
    const nonce = randomBytes(24).toString("hex");
    const jobDir = this.#resolveGuestPath(spec.machineName, jobDirectory(spec.commandId));
    const runnerPath = this.#resolveGuestPath(spec.machineName, JOB_RUNNER_PATH);
    const requestPath = this.#resolveGuestPath(spec.machineName, jobRequestPath(spec.commandId));
    const statePath = this.#resolveGuestPath(spec.machineName, jobStatePath(spec.commandId));

    const mkdir = await handle.exec(["/bin/mkdir", "-p", `${jobDir}/events`], {
      timeoutSeconds: 10,
    });
    if (mkdir.exitCode !== 0) throw launchFailure();
    await handle.writeFile(JOB_RUNNER_PATH, new TextEncoder().encode(JOB_RUNNER_TEXT), 0o700);
    await handle.writeFile(
      jobRequestPath(spec.commandId),
      encodeJobRequest({
        version: JOB_PROTOCOL_VERSION,
        commandId: spec.commandId,
        nonce,
        bootId,
        argv: spec.argv,
        cwd: spec.cwd,
        executionCwd: this.#resolveGuestPath(spec.machineName, spec.cwd),
        workspaceRoot: this.#resolveGuestPath(spec.machineName, DEFAULT_CWD),
        env: spec.env,
        timeoutMs: spec.timeoutSeconds * 1000,
        maxUnackedOutputBytes: JOB_UNACKED_OUTPUT_BYTES,
        verifyKernelBootId: this.#backend.id !== "fake",
      }),
      0o600,
    );

    let launchArgv = this.#backend.id === "fake"
      ? buildFakeJobLaunchArgv(spec.commandId, process.execPath, {
          runnerPath,
          requestPath,
          statePath,
        })
      : buildSmolJobLaunchArgv(spec.commandId);
    const result = await handle.exec(launchArgv, { timeoutSeconds: 12 });
    if (result.exitCode !== 0) throw launchFailure();
    let state: JobState;
    try {
      state = parseJobState(await handle.readFile(jobStatePath(spec.commandId)), {
        commandId: spec.commandId,
        nonce,
        bootId,
      });
    } catch {
      throw launchFailure();
    }
    if (state.state === "terminal" && state.terminal.kind === "error" && state.terminal.reason === "launch-failed") {
      throw launchFailure();
    }
    return {
      commandId: spec.commandId,
      sessionId: spec.sessionId,
      machineName: spec.machineName,
      bootId,
      nonce,
      deadlineAt,
    };
  }

  /** Start polling the detached job and arm the daemon-side deadline backup. */
  #startPump(launch: LaunchOutcome, telemetrySpan: Span): void {
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });

    const live: LiveCommand = {
      commandId: launch.commandId,
      sessionId: launch.sessionId,
      machineName: launch.machineName,
      bootId: launch.bootId,
      terminal,
      timeoutTimer: null,
      pollTimer: null,
      polling: false,
      guestSequence: 1,
      quietPolls: 0,
      nonce: launch.nonce,
      cancelCause: null,
      killed: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      deadlineAt: launch.deadlineAt,
      telemetrySpan,
    };
    this.#live.set(launch.commandId, live);

    // Match the deadline already passed to the SDK at launch.
    live.timeoutTimer = this.#clock.setTimer(
      Math.max(0, launch.deadlineAt - this.#clock.now()),
      () => {
        void this.#onTimeout(live);
      },
    );

    this.#schedulePoll(live, 0, resolveTerminal);
  }

  #schedulePoll(live: LiveCommand, delayMs: number, resolveTerminal: () => void): void {
    if (this.#closed || !this.#live.has(live.commandId)) return;
    if (live.pollTimer !== null) clearTimeout(live.pollTimer);
    live.pollTimer = setTimeout(() => {
      live.pollTimer = null;
      void this.#poll(live, resolveTerminal);
    }, delayMs);
    live.pollTimer.unref?.();
  }

  async #poll(live: LiveCommand, resolveTerminal: () => void): Promise<void> {
    if (live.polling || this.#closed || !this.#live.has(live.commandId)) return;
    live.polling = true;
    let changed = false;
    try {
      const handle = this.#backend.machineHandle(live.machineName);
      const state = parseJobState(await handle.readFile(jobStatePath(live.commandId)), {
        commandId: live.commandId,
        nonce: live.nonce,
        bootId: live.bootId,
      });
      if (state.earliestEvent > live.guestSequence) throw new Error("job output gap");
      while (live.guestSequence < state.nextEvent) {
        const chunk = parseJobEvent(
          await handle.readFile(jobEventPath(live.commandId, live.guestSequence)),
        );
        if (chunk.kind === "stdout") live.stdoutBytes += chunk.data.byteLength;
        else live.stderrBytes += chunk.data.byteLength;
        this.#spool.append(live.commandId, chunk.kind, chunk.data);
        live.guestSequence += 1;
        changed = true;
      }
      if (changed) {
        await handle.writeFile(
          jobAckPath(live.commandId),
          new TextEncoder().encode(JSON.stringify({
            version: JOB_PROTOCOL_VERSION,
            nonce: live.nonce,
            sequence: live.guestSequence - 1,
          })),
          0o600,
        );
      }
      if (state.state === "terminal") {
        this.#commitTerminal(live, state);
        if (live.timeoutTimer !== null) this.#clock.clearTimer(live.timeoutTimer);
        this.#live.delete(live.commandId);
        resolveTerminal();
        return;
      }
      if (!changed && live.quietPolls >= 8) {
        const probe = await handle.exec(["/bin/kill", "-0", String(state.runner.pid)], {
          timeoutSeconds: 10,
        });
        if (probe.exitCode !== 0) {
          // Close the race where the runner replaced state immediately before
          // exiting: one final state read wins over the liveness probe.
          const finalState = parseJobState(await handle.readFile(jobStatePath(live.commandId)), {
            commandId: live.commandId,
            nonce: live.nonce,
            bootId: live.bootId,
          });
          const terminalState: Extract<JobState, { state: "terminal" }> =
            finalState.state === "terminal"
              ? finalState
              : {
                  ...finalState,
                  state: "terminal",
                  terminal: { kind: "error", reason: "stream-lost" },
                };
          this.#commitTerminal(live, terminalState);
          if (live.timeoutTimer !== null) this.#clock.clearTimer(live.timeoutTimer);
          this.#live.delete(live.commandId);
          resolveTerminal();
          return;
        }
      }
    } catch {
      // A transient management failure is retried. Stop/cancel remains honest
      // because terminal state is committed only from a valid runner snapshot.
    } finally {
      live.polling = false;
    }
    live.quietPolls = changed ? 0 : live.quietPolls + 1;
    const delay = changed ? 50 : live.quietPolls < 3 ? 100 : live.quietPolls < 8 ? 250 : 500;
    this.#schedulePoll(live, delay, resolveTerminal);
  }

  /** §9.3's single terminal transaction. */
  #commitTerminal(live: LiveCommand, state: Extract<JobState, { state: "terminal" }>): void {
    // A pump can outlive the journal at shutdown (§3 F1: the daemon dying is
    // the normal end of every command). There is nothing to record then —
    // §8.4 pass 2 terminalizes the row on the next start.
    if (this.#closed || this.#journal.closed) return;
    const row = this.#journal.queryOne<{ state: string }>(
      `SELECT state FROM commands WHERE command_id = ?`,
      live.commandId,
    );
    if (row === undefined) return;
    if (!NON_TERMINAL_COMMAND_STATES.has(row.state)) return;

    if (live.cancelCause !== null) {
      const mapped = CANCEL_TERMINAL[live.cancelCause];
      this.#spool.commitTerminal({
        commandId: live.commandId,
        state: mapped.state,
        event: { kind: "error", reasonCode: mapped.reason },
        reasonCode: mapped.reason,
      });
      this.#finishLiveSpan(live, mapped.state, undefined, mapped.reason);
      return;
    }

    if (state.terminal.kind === "exit") {
      const exitCode = state.terminal.exitCode;
      this.#spool.commitTerminal({
        commandId: live.commandId,
        state: exitCode === 0 ? "succeeded" : "failed",
        event: { kind: "exit", exitCode },
        exitCode,
      });
      this.#finishLiveSpan(
        live,
        exitCode === 0 ? "succeeded" : "failed",
        exitCode,
        undefined,
      );
      return;
    }
    const reason = state.terminal.reason === "output-limit" ? "stream-lost" : state.terminal.reason;
    const mapped = reason === "timeout"
      ? { state: "timeout" as const, reason: "timeout" as const }
      : reason === "canceled"
        ? { state: "canceled" as const, reason: "canceled" as const }
        : { state: "interrupted" as const, reason: "stream-lost" as const };
    this.#spool.commitTerminal({
      commandId: live.commandId,
      state: mapped.state,
      event: { kind: "error", reasonCode: mapped.reason },
      reasonCode: mapped.reason,
    });
    this.#finishLiveSpan(live, mapped.state, undefined, mapped.reason);
  }

  #finishLiveSpan(
    live: LiveCommand,
    state: string,
    exitCode: number | undefined,
    reasonCode: string | undefined,
  ): void {
    const row = this.#journal.queryOne<{
      started_at: number | null;
      ended_at: number | null;
      spool_bytes: number;
    }>(
      `SELECT started_at, ended_at, spool_bytes FROM commands WHERE command_id = ?`,
      live.commandId,
    );
    const retainedOutput = this.#journal.queryOne<{ bytes: number }>(
      `SELECT coalesce(sum(length(data)), 0) AS bytes
         FROM command_output
        WHERE command_id = ? AND kind IN ('stdout', 'stderr')`,
      live.commandId,
    );
    const retainedBytes = row?.spool_bytes ?? 0;
    const producedBytes = live.stdoutBytes + live.stderrBytes;
    const prunedBytes = Math.max(0, producedBytes - (retainedOutput?.bytes ?? 0));
    const attributes: Attributes = {
      "sandboxd.command.state": state,
      "sandboxd.command.stdout_bytes": live.stdoutBytes,
      "sandboxd.command.stderr_bytes": live.stderrBytes,
      "sandboxd.command.retained_bytes": retainedBytes,
      "sandboxd.command.pruned_bytes": prunedBytes,
      "sandboxd.command.retention_status": prunedBytes === 0 ? "retained" : "partially-pruned",
      "sandboxd.command.escalated": live.killed,
    };
    const durationMs = row?.started_at !== null && row?.started_at !== undefined && row.ended_at !== null
      ? row.ended_at - row.started_at
      : 0;
    recordCommandTerminal({
      state,
      durationMs,
      stdoutBytes: live.stdoutBytes,
      stderrBytes: live.stderrBytes,
      retainedBytes,
      prunedBytes,
    });
    if (exitCode !== undefined) attributes["sandboxd.command.exit_code"] = exitCode;
    if (reasonCode !== undefined) attributes["sandboxd.command.reason_code"] = reasonCode;
    if (row?.started_at !== null && row?.started_at !== undefined && row.ended_at !== null) {
      attributes["sandboxd.command.wall_ms"] = row.ended_at - row.started_at;
    }
    live.telemetrySpan.setAttributes(attributes);
    if (state !== "succeeded") live.telemetrySpan.setStatus({ code: SpanStatusCode.ERROR });
    live.telemetrySpan.end();
  }

  // ------------------------------------------------------------------------
  // §9.4 cancellation
  // ------------------------------------------------------------------------

  async cancel(request: CancelCommandRequest): Promise<CommandInfo> {
    const outcome = await runOperation<JsonObject, CommandInfo>(this.#env, {
      ownerId: request.ownerId,
      operationId: request.operationId,
      kind: "cancel",
      sessionId: request.sessionId,
      fencingGeneration: request.fencingGeneration,
      params: { commandId: request.commandId },
      admit: (ctx) => {
        const sandbox = requireSandboxRow(ctx.db, request.sessionId);
        assertAdmissible(sandbox.state, "cancel");
        const command = requireCommandRow(ctx.db, request.commandId);
        if (command.session_id !== request.sessionId) {
          throw failure(createSandboxdError("invalid-reference"), {
            internalReason: "command-session-mismatch",
          });
        }
        if (NON_TERMINAL_COMMAND_STATES.has(command.state)) {
          markCancelRequested(ctx.db, request.commandId, "user");
        }
      },
      effect: async () => {
        const live = this.#live.get(request.commandId);
        if (live !== undefined) {
          live.cancelCause = "user";
          await this.#escalate(live, false);
        }
        return { commandId: request.commandId };
      },
      resolve: (ctx) => {
        const info = toCommandInfo(requireCommandRow(ctx.db, request.commandId));
        return { record: asJson(info), value: info };
      },
      materialize: (record) => CommandInfoSchema.parse(record),
    });
    return outcome.value;
  }

  /**
   * §9.4's escalation: "SIGTERM, 5 s, SIGKILL, via SDK exec with argv (never
   * shell interpolation) ... `canceled` is committed only when the held stream
   * settles."
   *
   * Returns when the command has settled or the bounded wait elapsed. It never
   * claims more than it achieved: an unsettled stream leaves the command in
   * `cancel_requested`, which is exactly what §9.4 requires.
   */
  async #escalate(live: LiveCommand, killImmediately: boolean): Promise<boolean> {
    await this.#writeCancel(live);
    const pgid = await this.#readPgid(live);
    if (pgid === null) {
      // §9.4: "If signaling fails ... the command stays `cancel_requested`."
      return await this.#waitForTerminal(live, this.#config.stopSettleTimeoutMs);
    }

    if (!killImmediately) {
      await this.#signal(live, pgid, "TERM");
      if (await this.#waitForTerminal(live, SIGTERM_GRACE_MS)) return true;
    }
    await this.#signal(live, pgid, "KILL");
    live.killed = true;
    return await this.#waitForTerminal(live, this.#config.stopSettleTimeoutMs);
  }

  /**
   * Resolve a guest-absolute path to what the backend's exec will see. Identity
   * on a real guest; rooted in the machine's disk for `FakeBackend`.
   */
  #resolveGuestPath(machineName: string, guestPath: string): string {
    const prefix = this.#backend.guestPathPrefix(machineName);
    return prefix === null ? guestPath : `${prefix}${guestPath}`;
  }

  /** Read the nonce/boot-bound child process group from runner state. */
  async #readPgid(live: LiveCommand): Promise<number | null> {
    try {
      const state = parseJobState(
        await this.#backend.machineHandle(live.machineName).readFile(jobStatePath(live.commandId)),
        { commandId: live.commandId, nonce: live.nonce, bootId: live.bootId },
      );
      return state.child?.pid ?? null;
    } catch {
      return null;
    }
  }

  async #writeCancel(live: LiveCommand): Promise<void> {
    try {
      await this.#backend.machineHandle(live.machineName).writeFile(
        jobCancelPath(live.commandId),
        new TextEncoder().encode(JSON.stringify({
          version: JOB_PROTOCOL_VERSION,
          nonce: live.nonce,
          cause: live.cancelCause ?? "user",
        })),
        0o600,
      );
    } catch {
      // The direct signal path below may still work; terminal truth remains
      // pending until polling observes the runner's terminal state.
    }
  }

  async #signal(live: LiveCommand, pgid: number, signal: "TERM" | "KILL"): Promise<void> {
    try {
      // §9.4: through an exec with argv, so the path is identical on a real
      // guest — never a host `kill(2)` the daemon could only reach in the fake.
      const handle = this.#backend.machineHandle(live.machineName);
      await handle.exec(buildKillArgv(pgid, signal), { timeoutSeconds: 10 });
    } catch {
      // §9.4: signalling failure is not an error the caller can act on; the
      // command's state stays truthful.
    }
  }

  /** Wait up to `budgetMs` on the injected Clock for the terminal commit. */
  async #waitForTerminal(live: LiveCommand, budgetMs: number): Promise<boolean> {
    if (!this.#live.has(live.commandId)) return true;
    let timer: TimerHandle | null = null;
    const timeout = new Promise<false>((resolve) => {
      timer = this.#clock.setTimer(budgetMs, () => resolve(false));
    });
    const settled = live.terminal.then(() => true as const);
    const result = await Promise.race([settled, timeout]);
    if (timer !== null) this.#clock.clearTimer(timer);
    return result;
  }

  // ------------------------------------------------------------------------
  // §9.4 timeouts [rev-3]
  // ------------------------------------------------------------------------

  async #onTimeout(live: LiveCommand): Promise<void> {
    if (!this.#live.has(live.commandId)) return;
    await this.#mutex.withSessionLock(live.sessionId, async () => {
      if (!this.#live.has(live.commandId)) return;
      live.cancelCause = "timeout";
      this.#journal.withTx((db) => {
        const row = this.#journal.queryOne<{ state: string }>(
          `SELECT state FROM commands WHERE command_id = ?`,
          live.commandId,
        );
        if (row !== undefined && NON_TERMINAL_COMMAND_STATES.has(row.state)) {
          markCancelRequested(db, live.commandId, "timeout");
        }
      });
      await this.#escalate(live, false);
    });
  }

  // ------------------------------------------------------------------------
  // §9.4 stop-order
  // ------------------------------------------------------------------------

  /**
   * "`stop(sandbox)`: cancel all running commands; wait <= 10 s for streams to
   * settle; if any stream is still live, **fail the stop operation** ... a
   * subsequent stop with a **new** operationId escalates: SIGKILL the process
   * groups, wait another 10 s".
   *
   * Escalation is inferred from the journal rather than from a flag the caller
   * passes: a command already sitting in `cancel_requested` for this cause is
   * precisely the trace a previous, failed attempt leaves behind.
   */
  async settleCommands(sessionId: string, cause: "stop" | "destroy"): Promise<SettleResult> {
    const rows = this.#journal.queryAll<CommandRow>(
      `SELECT * FROM commands
        WHERE session_id = ? AND state IN ('accepted', 'running', 'cancel_requested')`,
      sessionId,
    );
    if (rows.length === 0) return { settled: true, live: [], escalated: false };

    const escalated = rows.some(
      (row) => row.state === "cancel_requested" && row.cancel_cause === cause,
    );

    this.#journal.withTx((db) => {
      for (const row of rows) markCancelRequested(db, row.command_id, cause);
    });

    await Promise.all(
      rows.map(async (row) => {
        const live = this.#live.get(row.command_id);
        if (live === undefined) return;
        live.cancelCause = cause;
        await this.#escalate(live, escalated);
      }),
    );

    const stillLive = rows
      .map((row) => row.command_id)
      .filter((commandId) => this.#live.has(commandId));
    return { settled: stillLive.length === 0, live: stillLive, escalated };
  }

  /** Release timers and streams (daemon shutdown). Nothing is journaled. */
  close(): void {
    this.#closed = true;
    for (const live of this.#live.values()) {
      if (live.timeoutTimer !== null) this.#clock.clearTimer(live.timeoutTimer);
      if (live.pollTimer !== null) clearTimeout(live.pollTimer);
      live.telemetrySpan.setAttribute("sandboxd.command.state", "daemon-exit");
      live.telemetrySpan.end();
    }
    this.#live.clear();
    this.#spool.close();
  }
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

interface LaunchOutcome {
  readonly commandId: string;
  readonly sessionId: string;
  readonly machineName: string;
  readonly bootId: string;
  readonly nonce: string;
  readonly deadlineAt: number;
}

const NON_TERMINAL_COMMAND_STATES: ReadonlySet<string> = new Set([
  "accepted",
  "running",
  "cancel_requested",
]);

function markCancelRequested(db: DatabaseSync, commandId: string, cause: CancelCause): void {
  db.prepare(
    `UPDATE commands SET state = 'cancel_requested', cancel_cause = ?
      WHERE command_id = ? AND state IN ('accepted', 'running', 'cancel_requested')`,
  ).run(cause, commandId);
}

/**
 * Write a command's terminal row and state inside a caller-provided
 * transaction — the launch-failure path, where §9.3's "exactly one
 * transaction" is the operation envelope's own compensating transaction.
 */
export function commitTerminalRow(
  db: DatabaseSync,
  spec: {
    commandId: string;
    state: "failed" | "interrupted" | "canceled" | "timeout" | "succeeded";
    event: TerminalEvent;
    exitCode?: number;
    reasonCode?: CommandReasonCode;
    now: number;
  },
): void {
  const row = db
    .prepare(`SELECT next_sequence FROM commands WHERE command_id = ?`)
    .get(spec.commandId) as { next_sequence: number } | undefined;
  if (row === undefined) return;
  const payload =
    spec.event.kind === "exit"
      ? JSON.stringify({ exitCode: spec.event.exitCode })
      : JSON.stringify({ reasonCode: spec.event.reasonCode });
  db.prepare(
    `INSERT INTO command_output (command_id, sequence, kind, data, created_at)
          VALUES (?, ?, ?, ?, ?)`,
  ).run(
    spec.commandId,
    row.next_sequence,
    spec.event.kind,
    new Uint8Array(Buffer.from(payload, "utf8")),
    spec.now,
  );
  db.prepare(
    `UPDATE commands
        SET state = ?, ended_at = ?, exit_code = ?, reason_code = ?, next_sequence = ?
      WHERE command_id = ?`,
  ).run(
    spec.state,
    spec.now,
    spec.exitCode ?? null,
    spec.reasonCode ?? null,
    row.next_sequence + 1,
    spec.commandId,
  );
}

function asJson<T>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function launchFailure(): SandboxdException {
  return failure(createSandboxdError("backend-failure", { retryable: false }), {
    internalReason: "launch-failed",
  });
}

interface CommandRefDescriptor {
  readonly commandId: string;
  readonly refPolicy: Permission[];
  readonly refGeneration: number;
}

function readCommandDescriptor(record: JsonObject): CommandRefDescriptor {
  const policy = PermissionPolicySchema.safeParse(record["refPolicy"]);
  const commandId = CommandIdSchema.safeParse(record["commandId"]);
  const generation = z.number().int().min(1).safeParse(record["refGeneration"]);
  return {
    commandId: commandId.success ? commandId.data : "",
    refPolicy: policy.success ? [...policy.data] : [...COMMAND_REF_POLICY],
    refGeneration: generation.success ? generation.data : 1,
  };
}

export { SandboxdException };

/**
 * The command runtime. SPEC.md §9 in full, §8.3, §8.4 pass 2.
 *
 * Everything a command does is layered on `SandboxBackend.execStream`'s raw
 * primitive (§3 F3/F5), so this module ports from `FakeBackend` to
 * `SmolLocalBackend` unchanged: the shim, the handshake, the sequencing, the
 * escalation and every state transition are daemon-side.
 *
 * ## The two truths this module exists to keep
 *
 * - **§9.3 terminal truth.** "Exactly one transaction commits: the terminal
 *   `exit`/`error` event, the command's terminal state + `ended_at` +
 *   `exit_code`/`reason_code`, and any dependent operation transition. Stream
 *   closure without a durably observed exit → `interrupted` (known cause) or
 *   `outcome-unknown`; **never inferred success**." No path here writes a
 *   terminal state outside `CommandSpool.commitTerminal`.
 * - **§9.4 honesty.** "If signaling fails or the stream survives SIGKILL, the
 *   command stays `cancel_requested` — the spec deliberately claims **no**
 *   stronger mechanism." Nothing here escalates past SIGKILL or pretends a
 *   command died.
 *
 * ## In-memory runtime state (§3 F1/F2)
 *
 * The live stream, its pump and its timeout timer exist only in this process.
 * "Timers are never persisted: a restart interrupts or terminalizes every
 * non-settled command anyway (§8.4 pass 2)."
 */

import type { DatabaseSync } from "node:sqlite";

import type {
  CancelCause,
  CommandInfo,
  CommandReasonCode,
  ExecRequest,
  Permission,
} from "@sandboxd/protocol";
import { ExecRequestSchema, createSandboxdError } from "@sandboxd/protocol";

import type { ExecStream, ExecStreamEvent, SandboxBackend } from "../backend/types.js";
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
import type { CommandRow } from "./rows.js";
import { requireCommandRow, toCommandInfo } from "./rows.js";
import {
  DEFAULT_CWD,
  PIDFILE_DIR,
  buildKillArgv,
  buildShimArgv,
  parsePidfile,
  pidfilePath,
  readHandshake,
} from "./shim.js";
import type { TerminalEvent } from "./spool.js";
import { CommandSpool } from "./spool.js";

// --------------------------------------------------------------------------
// Bounds (§9.6) and vocabulary
// --------------------------------------------------------------------------

/** §9.6: "<= 8 concurrent running commands" per sandbox. */
export const MAX_RUNNING_COMMANDS = 8;
/** The local smolmachines SDK permits only one active machine operation. */
export const SMOL_LOCAL_MAX_RUNNING_COMMANDS = 1;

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

export interface CreatedCommandRecord {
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
  readonly stream: ExecStream;
  /** Resolves once the terminal transaction has committed. Never rejects. */
  readonly terminal: Promise<void>;
  timeoutTimer: TimerHandle | null;
  exitCode: number | null;
  cancelCause: CancelCause | null;
  killed: boolean;
  readonly deadlineAt: number;
}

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
  /** Absolute host path of the §9.2 shim script, per machine. */
  readonly shimPath: (machineName: string) => string;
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
  readonly #shimPath: (machineName: string) => string;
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
    this.#shimPath = deps.shimPath;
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

  // ------------------------------------------------------------------------
  // exec (§9.1, §9.2, §9.6)
  // ------------------------------------------------------------------------

  async exec(request: ExecCommandRequest): Promise<CreatedCommandRecord> {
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

    const outcome = await runOperation<JsonObject, CreatedCommandRecord>(this.#env, {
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
    });

    // The stream is pumped only on the path that actually launched it: a
    // replay returns a fresh ref for a command that is already running (or
    // long finished), and must not start a second pump.
    if (!outcome.replayed && launched !== null) {
      this.#startPump(launched);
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
    // The local SDK's timeout starts with the shim launch. Keep the durable
    // deadline on the same clock so exit 124 classification cannot disagree.
    const deadlineAt = this.#clock.now() + spec.timeoutSeconds * 1000;
    const stream = await handle.execStream(
      buildShimArgv({
        shimPath: this.#shimPath(spec.machineName),
        commandId: spec.commandId,
        bootId,
        pidfileDir: this.#resolveGuestPath(spec.machineName, PIDFILE_DIR),
        pidfilePath: this.#resolveGuestPath(spec.machineName, pidfilePath(spec.commandId)),
        argv: spec.argv,
        env: spec.env,
      }),
      { cwd: spec.cwd, timeoutSeconds: spec.timeoutSeconds },
    );

    // Consume stdout until the handshake line. §9.2: "the line is consumed,
    // not spooled".
    const iterator = stream.events[Symbol.asyncIterator]();
    let buffered: Uint8Array = new Uint8Array(0);
    const earlyStderr: Uint8Array[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) break;
      const event = next.value;
      if (event.kind === "error") {
        await iterator.return?.();
        break;
      }
      if (event.kind === "stderr") {
        earlyStderr.push(event.data);
        continue;
      }
      if (event.kind === "exit") break;
      buffered = concat(buffered, event.data);
      const handshake = readHandshake(buffered, spec.commandId);
      if (handshake.kind === "pending") continue;
      if (handshake.kind === "mismatch") break;
      return {
        commandId: spec.commandId,
        sessionId: spec.sessionId,
        machineName: spec.machineName,
        bootId,
        stream,
        iterator,
        deadlineAt,
        residualStdout: handshake.rest,
        earlyStderr,
      };
    }

    // §9.2: no handshake — a failed launch, never `outcome-unknown`.
    stream.close();
    throw failure(createSandboxdError("backend-failure", { retryable: false }), {
      internalReason: "launch-failed",
    });
  }

  /** Start consuming the stream and arm the §9.4 deadline. */
  #startPump(launch: LaunchOutcome): void {
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });

    const live: LiveCommand = {
      commandId: launch.commandId,
      sessionId: launch.sessionId,
      machineName: launch.machineName,
      bootId: launch.bootId,
      stream: launch.stream,
      terminal,
      timeoutTimer: null,
      exitCode: null,
      cancelCause: null,
      killed: false,
      deadlineAt: launch.deadlineAt,
    };
    this.#live.set(launch.commandId, live);

    // Match the deadline already passed to the SDK at launch.
    live.timeoutTimer = this.#clock.setTimer(
      Math.max(0, launch.deadlineAt - this.#clock.now()),
      () => {
        void this.#onTimeout(live);
      },
    );

    void this.#pump(live, launch).finally(() => {
      resolveTerminal();
    });
  }

  async #pump(live: LiveCommand, launch: LaunchOutcome): Promise<void> {
    if (launch.residualStdout.byteLength > 0) {
      this.#spool.append(live.commandId, "stdout", launch.residualStdout);
    }
    for (const chunk of launch.earlyStderr) {
      this.#spool.append(live.commandId, "stderr", chunk);
    }

    try {
      for (;;) {
        const next = await launch.iterator.next();
        if (next.done === true) break;
        const event = next.value;
        // The raw SDK emits an error event and then closes. Keep draining so
        // the adapter can settle; terminal truth below remains "stream-lost".
        if (event.kind === "error") continue;
        if (event.kind === "exit") {
          live.exitCode = event.exitCode;
          continue;
        }
        this.#spool.append(live.commandId, event.kind, event.data);
      }
      await live.stream.settled;
    } catch {
      // A broken stream is indistinguishable from one that ended; §9.3 decides
      // the outcome from whether an exit was durably observed, not from this.
    } finally {
      this.#commitTerminal(live);
      if (live.timeoutTimer !== null) this.#clock.clearTimer(live.timeoutTimer);
      this.#live.delete(live.commandId);
    }
  }

  /** §9.3's single terminal transaction. */
  #commitTerminal(live: LiveCommand): void {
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
      return;
    }

    if (live.exitCode !== null) {
      // A durably observed exit. §9.3 never infers success without one.
      const exitCode = live.exitCode;
      if (exitCode === 124 && this.#clock.now() >= live.deadlineAt) {
        this.#spool.commitTerminal({
          commandId: live.commandId,
          state: "timeout",
          event: { kind: "error", reasonCode: "timeout" },
          reasonCode: "timeout",
        });
        return;
      }
      this.#spool.commitTerminal({
        commandId: live.commandId,
        state: exitCode === 0 ? "succeeded" : "failed",
        event: { kind: "exit", exitCode },
        exitCode,
      });
      return;
    }

    const mapped =
      live.cancelCause === null
        ? { state: "interrupted" as const, reason: "stream-lost" as const }
        : CANCEL_TERMINAL[live.cancelCause];
    this.#spool.commitTerminal({
      commandId: live.commandId,
      state: mapped.state,
      event: { kind: "error", reasonCode: mapped.reason },
      reasonCode: mapped.reason,
    });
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
          if (this.#backend.id !== "smol-local") await this.#escalate(live, false);
        }
        return { commandId: request.commandId };
      },
      resolve: (ctx) => {
        const info = toCommandInfo(requireCommandRow(ctx.db, request.commandId));
        return { record: asJson(info), value: info };
      },
      materialize: (record) => record as unknown as CommandInfo,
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
    if (this.#backend.id === "smol-local") {
      return await this.#waitForTerminal(live, this.#config.stopSettleTimeoutMs);
    }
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

  /** §9.4: the strict pidfile parse, against the machine's current bootId. */
  async #readPgid(live: LiveCommand): Promise<number | null> {
    try {
      const { readFileSync } = await import("node:fs");
      const path = this.#resolveGuestPath(live.machineName, pidfilePath(live.commandId));
      return parsePidfile(readFileSync(path, "utf8"), live.bootId);
    } catch {
      return null;
    }
  }

  async #signal(live: LiveCommand, pgid: number, signal: "TERM" | "KILL"): Promise<void> {
    try {
      // §9.4: through an exec with argv, so the path is identical on a real
      // guest — never a host `kill(2)` the daemon could only reach in the fake.
      const handle = this.#backend.machineHandle(live.machineName);
      const stream = await handle.execStream(buildKillArgv(pgid, signal));
      for await (const event of stream.events) void event;
      await stream.settled;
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
      if (this.#backend.id !== "smol-local") await this.#escalate(live, false);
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
      live.stream.close();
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
  readonly stream: ExecStream;
  readonly deadlineAt: number;
  readonly iterator: AsyncIterator<ExecStreamEvent>;
  readonly residualStdout: Uint8Array;
  readonly earlyStderr: readonly Uint8Array[];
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

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function asJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

interface CommandRefDescriptor {
  readonly commandId: string;
  readonly refPolicy: Permission[];
  readonly refGeneration: number;
}

function readCommandDescriptor(record: unknown): CommandRefDescriptor {
  const raw = (record ?? {}) as Record<string, unknown>;
  const policy = Array.isArray(raw["refPolicy"])
    ? (raw["refPolicy"] as Permission[])
    : [...COMMAND_REF_POLICY];
  const generation = raw["refGeneration"];
  return {
    commandId: String(raw["commandId"] ?? ""),
    refPolicy: policy,
    refGeneration:
      typeof generation === "number" && Number.isInteger(generation) && generation >= 1
        ? generation
        : 1,
  };
}

export { SandboxdException };

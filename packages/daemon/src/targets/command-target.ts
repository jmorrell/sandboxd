/**
 * The command target's *semantics*, without the RPC. SPEC.md §6, §8.7.
 *
 * §6 declares `Command { inspect, events, cancel }`. Only `inspect` ships
 * here: `events` needs the durable spool (§9.5) and `cancel` needs the
 * signalling escalation (§9.4), both of which arrive with implementation-order
 * step 5. They are absent rather than stubbed, for the reason given in
 * `session-target.ts`.
 *
 * §8.7 applies to command refs exactly as it does to session refs: "write
 * authority of **all** older session *and command* refs ends atomically with
 * the generation bump ... `cancel` is a write." The generation is a property
 * of the *session*, so a command target re-reads its session's live generation
 * on every call.
 */

import type {
  CommandInfo,
  CommandOutput,
  CommandOutputEvent,
  Permission,
} from "@sandboxd/protocol";
import { TERMINAL_COMMAND_STATES, createSandboxdError } from "@sandboxd/protocol";

import { requireCommandRow, toCommandInfo } from "../commands/rows.js";
import type { CommandService } from "../commands/service.js";
import type { Subscription } from "../commands/spool.js";
import { failure } from "../errors.js";
import { currentGeneration, requirePermission } from "../refs/permissions.js";
import type { TargetContext } from "./session-target.js";

/** Which permission each §6 `Command` method requires. */
export const COMMAND_PERMISSIONS = Object.freeze({
  inspect: "command.read",
  wait: "command.read",
  readOutput: "command.read",
  followOutput: "command.read",
  /** §8.7: "`cancel` is a write." */
  cancel: "command.cancel",
} as const) satisfies Readonly<Record<string, Permission>>;

export interface CommandTargetState {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly commandId: string;
  readonly policy: readonly Permission[];
  readonly refGeneration: number;
}

interface OutputSubscription {
  readonly events: AsyncIterable<CommandOutputEvent>;
  cancel(): void;
}

export class CommandTarget {
  readonly #ctx: TargetContext;
  readonly #state: CommandTargetState;

  constructor(ctx: TargetContext, state: CommandTargetState) {
    this.#ctx = ctx;
    this.#state = state;
  }

  get commandId(): string {
    return this.#state.commandId;
  }

  get sessionId(): string {
    return this.#state.sessionId;
  }

  get ownerId(): string {
    return this.#state.ownerId;
  }

  get policy(): readonly Permission[] {
    return this.#state.policy;
  }

  get refGeneration(): number {
    return this.#state.refGeneration;
  }

  /** The live generation of the owning session, re-read per call (§8.7). */
  liveGeneration(): number {
    const generation = currentGeneration(this.#ctx.journal, this.#state.sessionId);
    if (generation === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "session-row-missing",
      });
    }
    return generation;
  }

  effectivePolicy(): Permission[] {
    const live = this.liveGeneration();
    return this.#state.policy.filter((permission) => {
      try {
        requirePermission({
          policy: this.#state.policy,
          refGeneration: this.#state.refGeneration,
          currentGeneration: live,
          permission,
        });
        return true;
      } catch {
        return false;
      }
    });
  }

  #require(permission: Permission): void {
    requirePermission({
      policy: this.#state.policy,
      refGeneration: this.#state.refGeneration,
      currentGeneration: this.liveGeneration(),
      permission,
    });
  }

  // ---- §6 Command --------------------------------------------------------

  async followOutput(): Promise<OutputSubscription> {
    this.#require(COMMAND_PERMISSIONS.followOutput);
    const row = this.#ctx.journal.queryOne<{ earliest_retained_sequence: number }>(
      `SELECT earliest_retained_sequence FROM commands WHERE command_id = ?`,
      this.#state.commandId,
    );
    if (row === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "command-row-missing",
      });
    }
    const subscription: Subscription = this.#requireCommands().spool.subscribe(
      this.#state.commandId,
      row.earliest_retained_sequence - 1,
    );
    return {
      cancel: () => subscription.cancel(),
      events: (async function* outputEvents() {
        try {
          for await (const event of subscription.events) {
            if (event.kind === "stdout" || event.kind === "stderr") {
              yield {
                kind: event.kind,
                text: Buffer.from(event.data).toString("utf8"),
              } satisfies CommandOutputEvent;
            }
          }
        } finally {
          subscription.cancel();
        }
      })(),
    };
  }

  async readOutput(maxBytes?: number): Promise<CommandOutput> {
    this.#require(COMMAND_PERMISSIONS.readOutput);
    const command = requireCommandRow(this.#ctx.journal.db, this.#state.commandId);
    const rows = this.#ctx.journal.queryAll<{ kind: string; data: Uint8Array | null }>(
      `SELECT kind, data FROM command_output WHERE command_id = ? ORDER BY sequence`,
      this.#state.commandId,
    );
    const budget = maxBytes ?? Number.POSITIVE_INFINITY;
    let used = 0;
    let stdout = "";
    let stderr = "";
    let limited = false;
    for (const row of rows) {
      if (row.kind !== "stdout" && row.kind !== "stderr") continue;
      const bytes = Buffer.from(row.data ?? new Uint8Array(0));
      const remaining = Math.max(0, budget - used);
      const retained = bytes.byteLength <= remaining ? bytes : bytes.subarray(0, remaining);
      if (retained.byteLength < bytes.byteLength) limited = true;
      used += retained.byteLength;
      if (row.kind === "stdout") stdout += retained.toString("utf8");
      else stderr += retained.toString("utf8");
      if (used >= budget) limited = true;
      if (used >= budget) break;
    }
    return {
      stdout,
      stderr,
      retention: limited || command.earliest_retained_sequence > 1 ? "truncated" : "complete",
    };
  }

  /** Wait for the durable terminal event, then return the authoritative row. */
  async wait(): Promise<CommandInfo> {
    this.#require(COMMAND_PERMISSIONS.wait);
    const initial = await this.inspect();
    if ((TERMINAL_COMMAND_STATES as readonly string[]).includes(initial.state)) return initial;

    // Start at the current tail rather than replaying output merely to wait.
    // The inspect-before-subscribe race is safe because spool events are
    // durable and subscriptions close only after delivering a terminal one.
    const row = this.#ctx.journal.queryOne<{ next_sequence: number }>(
      `SELECT next_sequence FROM commands WHERE command_id = ?`,
      this.#state.commandId,
    );
    if (row === undefined) {
      throw failure(createSandboxdError("invalid-reference"), { internalReason: "command-row-missing" });
    }
    const subscription = this.#requireCommands().spool.subscribe(
      this.#state.commandId,
      row.next_sequence - 1,
    );
    try {
      for await (const event of subscription.events) {
        if (event.kind === "exit" || event.kind === "error") break;
      }
    } finally {
      subscription.cancel();
    }
    return await this.inspect();
  }

  /** §6, §9.4. §8.7: "`cancel` is a write." */
  async cancel(operationId: string): Promise<CommandInfo> {
    this.#require(COMMAND_PERMISSIONS.cancel);
    return this.#requireCommands().cancel({
      ownerId: this.#state.ownerId,
      sessionId: this.#state.sessionId,
      commandId: this.#state.commandId,
      operationId,
      fencingGeneration: this.#state.refGeneration,
    });
  }

  #requireCommands(): CommandService {
    const commands = this.#ctx.commands;
    if (commands === undefined) {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "command-runtime-absent",
      });
    }
    return commands;
  }

  async inspect(): Promise<CommandInfo> {
    this.#require(COMMAND_PERMISSIONS.inspect);
    const row = requireCommandRow(this.#ctx.journal.db, this.#state.commandId);
    // Defence in depth: the ref named this session, so the row must too
    // (§6 [R1-2]). A mismatch means the journal moved under us.
    if (row.session_id !== this.#state.sessionId) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "command-session-mismatch",
      });
    }
    return toCommandInfo(row);
  }
}

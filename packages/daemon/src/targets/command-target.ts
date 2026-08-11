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

import type { CommandInfo, Permission } from "@sandboxd/protocol";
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
  events: "command.read",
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

  /**
   * §6: `events(opts: { after: number })`. Requires `command.read`, which §8.7
   * keeps in the read subset — so a stale-generation ref can still follow a
   * command's output even though it can no longer cancel it.
   */
  async events(after: number): Promise<Subscription> {
    this.#require(COMMAND_PERMISSIONS.events);
    return this.#requireCommands().spool.subscribe(this.#state.commandId, after);
  }

  /** Wait for the durable terminal event, then return the authoritative row. */
  async wait(): Promise<CommandInfo> {
    this.#require(COMMAND_PERMISSIONS.wait);
    const initial = await this.inspect();
    if ((TERMINAL_COMMAND_STATES as readonly string[]).includes(initial.state)) return initial;

    // Start at the current tail rather than replaying output merely to wait.
    // The inspect-before-subscribe race is safe because spool events are
    // durable and subscriptions close only after delivering a terminal one.
    const subscription = this.#requireCommands().spool.subscribe(
      this.#state.commandId,
      initial.nextSequence - 1,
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

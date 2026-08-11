/**
 * Durable sequenced command output. SPEC.md §9.5 [R2-6, R2-7], §9.6, §8.1.
 *
 * "The spool writer allocates `sequence`, inserts `command_output`, and
 * updates `spool_bytes`/`next_sequence` in one transaction; publication to
 * subscribers happens only after commit. Subscriber registration happens under
 * the writer's lock and captures the committed high-water sequence: replay
 * from SQLite through the high-water mark, then live events above it,
 * deduplicated by sequence — no gap, no duplicate."
 *
 * ## What makes "no gap, no duplicate" true here
 *
 * Every mutation of the spool happens inside a single synchronous critical
 * section: `node:sqlite` is synchronous, and JavaScript is single-threaded, so
 * a flush transaction and the publication that follows it cannot interleave
 * with a subscriber registering. `subscribe()` therefore reads the committed
 * high-water and joins the subscriber set with no `await` between the two —
 * that is "under the writer's lock", expressed in the only way this runtime
 * can express it. Nothing here depends on a lock object; it depends on there
 * being no suspension point, which the code makes explicit.
 *
 * ## Sequencing (§3 F5)
 *
 * "`execStream` events are `{kind, data}` with no sequence numbers." The
 * daemon assigns them: contiguous, starting at 1 (§6), allocated from
 * `commands.next_sequence` inside the same transaction that inserts the rows,
 * so a crash can never leave a gap or reuse a number.
 */

import type { DatabaseSync } from "node:sqlite";

import type { CommandEvent, CommandEventKind, CommandReasonCode } from "@sandboxd/protocol";
import { KIB, MIB, createSandboxdError } from "@sandboxd/protocol";

import type { Clock, TimerHandle } from "../clock.js";
import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";

// --------------------------------------------------------------------------
// Bounds (§9.5, §9.6)
// --------------------------------------------------------------------------

/** §9.5: "Batching: flush <= 50 ms or 64 KiB." */
export const FLUSH_INTERVAL_MS = 50;
export const FLUSH_BYTES = 64 * KIB;

/** §9.5: "Spool cap 8 MiB/command". */
export const COMMAND_SPOOL_CAP_BYTES = 8 * MIB;

/** §9.6: "<= 64 MiB total retained spool" per sandbox. */
export const SESSION_SPOOL_CAP_BYTES = 64 * MIB;

/** §9.6: "Global: <= 256 MiB spool". */
export const GLOBAL_SPOOL_CAP_BYTES = 256 * MIB;

/** §9.5: "per-subscriber bounded queues (1 MiB)". */
export const SUBSCRIBER_QUEUE_BYTES = 1 * MIB;

/** §9.6: "<= 16 event subscribers" per sandbox. */
export const MAX_SUBSCRIBERS_PER_SESSION = 16;

/** §8.1: "output replay reads in short paginated transactions (<= 256 rows each)". */
export const REPLAY_PAGE_ROWS = 256;

// --------------------------------------------------------------------------
// Terminal payloads
// --------------------------------------------------------------------------

/**
 * §8.1 gives `command_output` a single `data BLOB`, while §6 defines `exit`
 * and `error` events as carrying `exitCode` / `reasonCode`. Terminal rows
 * therefore encode their payload as a small JSON object in `data`; the
 * authoritative copies remain `commands.exit_code` / `commands.reason_code`,
 * which §9.3's single terminal transaction writes at the same instant.
 */
export type TerminalEvent =
  | { readonly kind: "exit"; readonly exitCode: number }
  | { readonly kind: "error"; readonly reasonCode: CommandReasonCode };

function encodeTerminal(event: TerminalEvent): Uint8Array {
  return toBytes(
    JSON.stringify(
      event.kind === "exit" ? { exitCode: event.exitCode } : { reasonCode: event.reasonCode },
    ),
  );
}

/** `Buffer.from` yields `Uint8Array<ArrayBufferLike>`; narrow it once, here. */
function toBytes(text: string): Uint8Array {
  const buffer = Buffer.from(text, "utf8");
  return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

interface OutputRow {
  readonly sequence: number;
  readonly kind: CommandEventKind;
  readonly data: Uint8Array | null;
}

function rowToEvent(row: OutputRow): CommandEvent {
  if (row.kind === "stdout" || row.kind === "stderr") {
    return {
      sequence: row.sequence,
      kind: row.kind,
      data: row.data === null ? new Uint8Array(0) : new Uint8Array(row.data),
    };
  }
  const payload = JSON.parse(
    Buffer.from(row.data ?? new Uint8Array(0)).toString("utf8"),
  ) as {
    exitCode?: number;
    reasonCode?: CommandReasonCode;
  };
  if (row.kind === "exit") {
    return { sequence: row.sequence, kind: "exit", exitCode: payload.exitCode ?? 0 };
  }
  return {
    sequence: row.sequence,
    kind: "error",
    reasonCode: payload.reasonCode ?? "stream-lost",
  };
}

function isTerminalEvent(event: CommandEvent): boolean {
  return event.kind === "exit" || event.kind === "error";
}

function eventBytes(event: CommandEvent): number {
  return event.kind === "stdout" || event.kind === "stderr" ? event.data.byteLength : 64;
}

// --------------------------------------------------------------------------
// Subscribers
// --------------------------------------------------------------------------

class Subscriber {
  readonly commandId: string;
  readonly sessionId: string;
  #queue: CommandEvent[] = [];
  #queuedBytes = 0;
  #lagged = false;
  #closed = false;
  #wake: (() => void) | null = null;

  constructor(commandId: string, sessionId: string) {
    this.commandId = commandId;
    this.sessionId = sessionId;
  }

  get lagged(): boolean {
    return this.#lagged;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get queuedBytes(): number {
    return this.#queuedBytes;
  }

  /** §9.5: "overflow errors that subscriber's stream with `subscriber-lagged`". */
  publish(event: CommandEvent): void {
    if (this.#closed || this.#lagged) return;
    const bytes = eventBytes(event);
    if (this.#queuedBytes + bytes > SUBSCRIBER_QUEUE_BYTES) {
      this.#lagged = true;
      this.#queue = [];
      this.#queuedBytes = 0;
      this.#wake?.();
      return;
    }
    this.#queue.push(event);
    this.#queuedBytes += bytes;
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  /** §9.5: an overflowed subscriber is errored, whichever path it is on. */
  assertNotLagged(): void {
    if (!this.#lagged) return;
    throw failure(createSandboxdError("subscriber-lagged"), {
      internalReason: "subscriber-queue-overflow",
    });
  }

  /** Drain queued events, waiting when empty. Ends when closed and drained. */
  async *drain(): AsyncGenerator<CommandEvent> {
    for (;;) {
      while (this.#queue.length > 0) {
        const event = this.#queue.shift()!;
        this.#queuedBytes -= eventBytes(event);
        yield event;
      }
      if (this.#lagged) {
        throw failure(createSandboxdError("subscriber-lagged"), {
          internalReason: "subscriber-queue-overflow",
        });
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#wake = () => {
          this.#wake = null;
          resolve();
        };
      });
    }
  }
}

export interface Subscription {
  /** Events from `after + 1` onward: replay, then live, deduped by sequence. */
  readonly events: AsyncIterable<CommandEvent>;
  cancel(): void;
}

// --------------------------------------------------------------------------
// The spool
// --------------------------------------------------------------------------

interface PendingChunk {
  readonly kind: "stdout" | "stderr";
  readonly data: Uint8Array;
}

interface PendingBuffer {
  chunks: PendingChunk[];
  bytes: number;
  timer: TimerHandle | null;
}

export interface TerminalCommit {
  readonly commandId: string;
  readonly state: "succeeded" | "failed" | "canceled" | "interrupted" | "timeout";
  readonly event: TerminalEvent;
  readonly exitCode?: number | undefined;
  readonly reasonCode?: CommandReasonCode | undefined;
  /** Extra work for §9.3's "any dependent operation transition". */
  readonly inTransaction?: ((db: DatabaseSync) => void) | undefined;
}

export interface CommandSpoolOptions {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly flushIntervalMs?: number;
  readonly flushBytes?: number;
  readonly commandCapBytes?: number;
  readonly sessionCapBytes?: number;
  readonly globalCapBytes?: number;
}

export class CommandSpool {
  readonly #journal: Journal;
  readonly #clock: Clock;
  readonly #flushIntervalMs: number;
  readonly #flushBytes: number;
  readonly #commandCap: number;
  readonly #sessionCap: number;
  readonly #globalCap: number;
  readonly #pending = new Map<string, PendingBuffer>();
  readonly #subscribers = new Map<string, Set<Subscriber>>();

  constructor(options: CommandSpoolOptions) {
    this.#journal = options.journal;
    this.#clock = options.clock;
    this.#flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    this.#flushBytes = options.flushBytes ?? FLUSH_BYTES;
    this.#commandCap = options.commandCapBytes ?? COMMAND_SPOOL_CAP_BYTES;
    this.#sessionCap = options.sessionCapBytes ?? SESSION_SPOOL_CAP_BYTES;
    this.#globalCap = options.globalCapBytes ?? GLOBAL_SPOOL_CAP_BYTES;
  }

  // ---- writing -----------------------------------------------------------

  /** Buffer one chunk. §9.5: "flush <= 50 ms or 64 KiB". */
  append(commandId: string, kind: "stdout" | "stderr", data: Uint8Array): void {
    if (data.byteLength === 0) return;
    let buffer = this.#pending.get(commandId);
    if (buffer === undefined) {
      buffer = { chunks: [], bytes: 0, timer: null };
      this.#pending.set(commandId, buffer);
    }
    buffer.chunks.push({ kind, data });
    buffer.bytes += data.byteLength;

    if (buffer.bytes >= this.#flushBytes) {
      this.flush(commandId);
      return;
    }
    if (buffer.timer === null) {
      buffer.timer = this.#clock.setTimer(this.#flushIntervalMs, () => {
        const current = this.#pending.get(commandId);
        if (current !== undefined) current.timer = null;
        this.flush(commandId);
      });
    }
  }

  /** Bytes buffered but not yet committed, for tests and diagnostics. */
  pendingBytes(commandId: string): number {
    return this.#pending.get(commandId)?.bytes ?? 0;
  }

  /**
   * Commit every buffered chunk for one command.
   *
   * One transaction allocates the contiguous sequences, inserts the rows and
   * advances `next_sequence`/`spool_bytes`; publication happens strictly after
   * the commit returns.
   */
  flush(commandId: string): void {
    if (this.#journal.closed) return;
    const buffer = this.#pending.get(commandId);
    if (buffer === undefined || buffer.chunks.length === 0) return;
    if (buffer.timer !== null) {
      this.#clock.clearTimer(buffer.timer);
      buffer.timer = null;
    }
    const chunks = buffer.chunks;
    buffer.chunks = [];
    buffer.bytes = 0;

    const now = this.#clock.now();
    const published = this.#journal.withTx((db) => {
      const start = nextSequence(db, commandId);
      if (start === null) return [];
      const events: CommandEvent[] = [];
      let sequence = start;
      let bytes = 0;
      for (const chunk of chunks) {
        insertOutput(db, commandId, sequence, chunk.kind, chunk.data, now);
        events.push({ sequence, kind: chunk.kind, data: new Uint8Array(chunk.data) });
        bytes += chunk.data.byteLength;
        sequence += 1;
      }
      db.prepare(
        `UPDATE commands SET next_sequence = ?, spool_bytes = spool_bytes + ?
          WHERE command_id = ?`,
      ).run(sequence, bytes, commandId);
      this.#enforceCaps(db, commandId);
      return events;
    });

    for (const event of published) this.#publish(commandId, event);
  }

  flushAll(): void {
    for (const commandId of [...this.#pending.keys()]) this.flush(commandId);
  }

  /**
   * §9.3: "Exactly one transaction commits: the terminal `exit`/`error` event,
   * the command's terminal state + `ended_at` + `exit_code`/`reason_code`, and
   * any dependent operation transition."
   *
   * Buffered output is flushed first so the terminal row is genuinely last.
   */
  commitTerminal(commit: TerminalCommit): CommandEvent | null {
    if (this.#journal.closed) return null;
    this.flush(commit.commandId);
    const now = this.#clock.now();

    const event = this.#journal.withTx((db) => {
      const sequence = nextSequence(db, commit.commandId);
      if (sequence === null) return null;
      insertOutput(
        db,
        commit.commandId,
        sequence,
        commit.event.kind,
        encodeTerminal(commit.event),
        now,
      );
      db.prepare(
        `UPDATE commands
            SET state = ?, ended_at = ?, exit_code = ?, reason_code = ?,
                next_sequence = ?
          WHERE command_id = ?`,
      ).run(
        commit.state,
        now,
        commit.exitCode ?? null,
        commit.reasonCode ?? null,
        sequence + 1,
        commit.commandId,
      );
      commit.inTransaction?.(db);
      return { sequence, ...commit.event } as CommandEvent;
    });

    if (event !== null) this.#publish(commit.commandId, event);
    return event;
  }

  // ---- caps (§9.5, §9.6) -------------------------------------------------

  /**
   * §9.5: "Spool cap 8 MiB/command: oldest stdout/stderr rows are pruned,
   * `earliest_retained_sequence` advances, and the terminal event row is never
   * pruned." §9.6 adds the per-sandbox and global ceilings.
   */
  #enforceCaps(db: DatabaseSync, commandId: string): void {
    pruneCommandSpool(db, commandId, this.#commandCap);

    const session = db
      .prepare(`SELECT session_id FROM commands WHERE command_id = ?`)
      .get(commandId) as { session_id: string } | undefined;
    if (session !== undefined) {
      pruneScopeSpool(db, this.#sessionCap, session.session_id);
    }
    pruneScopeSpool(db, this.#globalCap, null);
  }

  // ---- subscribers (§9.5) ------------------------------------------------

  #publish(commandId: string, event: CommandEvent): void {
    const set = this.#subscribers.get(commandId);
    if (set === undefined) return;
    for (const subscriber of set) {
      subscriber.publish(event);
      if (isTerminalEvent(event)) subscriber.close();
    }
  }

  subscriberCount(commandId: string): number {
    return this.#subscribers.get(commandId)?.size ?? 0;
  }

  sessionSubscriberCount(sessionId: string): number {
    let total = 0;
    for (const set of this.#subscribers.values()) {
      for (const subscriber of set) {
        if (subscriber.sessionId === sessionId) total += 1;
      }
    }
    return total;
  }

  /**
   * §6: `events({ after })`. Registration captures the committed high-water
   * and joins the subscriber set in one synchronous step, so no event can slip
   * between the two.
   */
  subscribe(commandId: string, after: number): Subscription {
    const command = this.#journal.queryOne<{
      session_id: string;
      earliest_retained_sequence: number;
      next_sequence: number;
      state: string;
    }>(
      `SELECT session_id, earliest_retained_sequence, next_sequence, state
         FROM commands WHERE command_id = ?`,
      commandId,
    );
    if (command === undefined) {
      throw failure(createSandboxdError("invalid-reference"), {
        internalReason: "command-row-missing",
      });
    }

    // §9.5 [R2-6]: "`events({ after })` with `after + 1 <
    // earliest_retained_sequence` fails with `cursor-pruned` carrying
    // `earliestRetainedSequence`; callers resume from there."
    if (after + 1 < command.earliest_retained_sequence) {
      throw failure(
        createSandboxdError("cursor-pruned", {
          details: { earliestRetainedSequence: command.earliest_retained_sequence },
        }),
        { internalReason: "cursor-pruned" },
      );
    }

    // §9.6: "<= 16 event subscribers" per sandbox.
    if (this.sessionSubscriberCount(command.session_id) >= MAX_SUBSCRIBERS_PER_SESSION) {
      throw failure(
        createSandboxdError("limit-exceeded", {
          details: { limit: MAX_SUBSCRIBERS_PER_SESSION },
        }),
        { internalReason: "event-subscribers" },
      );
    }

    // --- critical section: no `await` between reading the high-water and
    // joining the set, so publication cannot interleave.
    const highWater = command.next_sequence - 1;
    const subscriber = new Subscriber(commandId, command.session_id);
    let set = this.#subscribers.get(commandId);
    if (set === undefined) {
      set = new Set<Subscriber>();
      this.#subscribers.set(commandId, set);
    }
    set.add(subscriber);
    // --- end critical section

    const journal = this.#journal;
    const detach = (): void => {
      set.delete(subscriber);
      if (set.size === 0) this.#subscribers.delete(commandId);
    };

    const events: AsyncIterable<CommandEvent> = {
      async *[Symbol.asyncIterator]() {
        let cursor = after;
        let sawTerminal = false;
        try {
          // Replay through the captured high-water, in short paginated reads
          // (§8.1) so a long-lived reader never pins the WAL.
          while (cursor < highWater) {
            const rows = journal.queryAll<OutputRow>(
              `SELECT sequence, kind, data FROM command_output
                WHERE command_id = ? AND sequence > ? AND sequence <= ?
                ORDER BY sequence LIMIT ${REPLAY_PAGE_ROWS}`,
              commandId,
              cursor,
              highWater,
            );
            if (rows.length === 0) break;
            for (const row of rows) {
              const event = rowToEvent(row);
              cursor = event.sequence;
              if (isTerminalEvent(event)) sawTerminal = true;
              yield event;
            }
          }
          if (sawTerminal) return;

          // A command that is already terminal can produce nothing further, so
          // everything that will ever exist is already durable: read the rest
          // and end, rather than waiting for an event that cannot come. This
          // is the path a subscription takes when the terminal row fell
          // outside the captured high-water, or when a long-finished
          // command's output was pruned entirely under §9.6's per-sandbox cap.
          if (isTerminalCommandState(journal, commandId)) {
            for (;;) {
              subscriber.assertNotLagged();
              const rows = journal.queryAll<OutputRow>(
                `SELECT sequence, kind, data FROM command_output
                  WHERE command_id = ? AND sequence > ?
                  ORDER BY sequence LIMIT ${REPLAY_PAGE_ROWS}`,
                commandId,
                cursor,
              );
              if (rows.length === 0) return;
              for (const row of rows) {
                const event = rowToEvent(row);
                cursor = event.sequence;
                yield event;
                if (isTerminalEvent(event)) return;
              }
            }
          }

          // Live events above the high-water, deduplicated by sequence.
          for await (const event of subscriber.drain()) {
            if (event.sequence <= cursor) continue;
            cursor = event.sequence;
            yield event;
            if (isTerminalEvent(event)) return;
          }
        } finally {
          detach();
        }
      },
    };

    return {
      events,
      cancel: () => {
        subscriber.close();
        detach();
      },
    };
  }

  /** Release timers and end every subscription (daemon shutdown). */
  close(): void {
    for (const [commandId, buffer] of this.#pending) {
      if (buffer.timer !== null) this.#clock.clearTimer(buffer.timer);
      buffer.timer = null;
      void commandId;
    }
    this.#pending.clear();
    for (const set of this.#subscribers.values()) {
      for (const subscriber of set) subscriber.close();
    }
    this.#subscribers.clear();
  }
}

// --------------------------------------------------------------------------
// SQL helpers
// --------------------------------------------------------------------------

const TERMINAL_COMMAND_STATES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "canceled",
  "interrupted",
  "timeout",
]);

function isTerminalCommandState(journal: Journal, commandId: string): boolean {
  const row = journal.queryOne<{ state: string }>(
    `SELECT state FROM commands WHERE command_id = ?`,
    commandId,
  );
  return row === undefined || TERMINAL_COMMAND_STATES.has(row.state);
}

function nextSequence(db: DatabaseSync, commandId: string): number | null {
  const row = db
    .prepare(`SELECT next_sequence FROM commands WHERE command_id = ?`)
    .get(commandId) as { next_sequence: number } | undefined;
  return row?.next_sequence ?? null;
}

function insertOutput(
  db: DatabaseSync,
  commandId: string,
  sequence: number,
  kind: CommandEventKind,
  data: Uint8Array,
  now: number,
): void {
  db.prepare(
    `INSERT INTO command_output (command_id, sequence, kind, data, created_at)
          VALUES (?, ?, ?, ?, ?)`,
  ).run(commandId, sequence, kind, data, now);
}

/**
 * Prune one command's stdout/stderr back under `cap`, oldest first, and
 * advance `earliest_retained_sequence`. Terminal rows are never candidates.
 */
export function pruneCommandSpool(db: DatabaseSync, commandId: string, cap: number): number {
  const row = db
    .prepare(`SELECT spool_bytes, next_sequence FROM commands WHERE command_id = ?`)
    .get(commandId) as { spool_bytes: number; next_sequence: number } | undefined;
  if (row === undefined || row.spool_bytes <= cap) return 0;

  let over = row.spool_bytes - cap;
  let freed = 0;
  while (over > 0) {
    const candidates = db
      .prepare(
        `SELECT sequence, length(data) AS bytes FROM command_output
          WHERE command_id = ? AND kind IN ('stdout', 'stderr')
          ORDER BY sequence LIMIT 64`,
      )
      .all(commandId) as { sequence: number; bytes: number }[];
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      db.prepare(`DELETE FROM command_output WHERE command_id = ? AND sequence = ?`).run(
        commandId,
        candidate.sequence,
      );
      over -= candidate.bytes;
      freed += candidate.bytes;
      if (over <= 0) break;
    }
  }

  if (freed > 0) advanceEarliestRetained(db, commandId, row.next_sequence);
  return freed;
}

function advanceEarliestRetained(db: DatabaseSync, commandId: string, nextSeq: number): void {
  const remaining = db
    .prepare(`SELECT MIN(sequence) AS earliest FROM command_output WHERE command_id = ?`)
    .get(commandId) as { earliest: number | null } | undefined;
  const earliest = remaining?.earliest ?? null;
  const retainedBytes = db
    .prepare(
      `SELECT COALESCE(SUM(length(data)), 0) AS bytes FROM command_output
        WHERE command_id = ? AND kind IN ('stdout', 'stderr')`,
    )
    .get(commandId) as { bytes: number };
  db.prepare(
    `UPDATE commands SET earliest_retained_sequence = ?, spool_bytes = ? WHERE command_id = ?`,
  ).run(earliest ?? nextSeq, retainedBytes.bytes, commandId);
}

/**
 * §9.6: hold a sandbox (or the whole daemon) under its retained-spool ceiling
 * by dropping "oldest terminal commands' output ... first" — a running
 * command's output is what a live subscriber is reading, so it is evicted last.
 */
export function pruneScopeSpool(
  db: DatabaseSync,
  cap: number,
  sessionId: string | null,
): number {
  const scopeClause = sessionId === null ? "" : "WHERE session_id = ?";
  const args = sessionId === null ? [] : [sessionId];
  const total = db
    .prepare(`SELECT COALESCE(SUM(spool_bytes), 0) AS bytes FROM commands ${scopeClause}`)
    .get(...(args as never[])) as { bytes: number };
  if (total.bytes <= cap) return 0;

  let over = total.bytes - cap;
  let freed = 0;
  const victims = db
    .prepare(
      `SELECT command_id, spool_bytes, next_sequence FROM commands
        ${scopeClause === "" ? "WHERE" : `${scopeClause} AND`}
          state NOT IN ('accepted', 'running', 'cancel_requested') AND spool_bytes > 0
        ORDER BY COALESCE(ended_at, created_at) ASC`,
    )
    .all(...(args as never[])) as {
    command_id: string;
    spool_bytes: number;
    next_sequence: number;
  }[];

  for (const victim of victims) {
    if (over <= 0) break;
    db.prepare(
      `DELETE FROM command_output WHERE command_id = ? AND kind IN ('stdout', 'stderr')`,
    ).run(victim.command_id);
    advanceEarliestRetained(db, victim.command_id, victim.next_sequence);
    over -= victim.spool_bytes;
    freed += victim.spool_bytes;
  }
  return freed;
}

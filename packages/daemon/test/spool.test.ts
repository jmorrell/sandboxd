/**
 * Durable sequenced output. SPEC.md §9.5 [R2-6, R2-7], §9.6, §8.1.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CommandEvent } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import {
  FLUSH_INTERVAL_MS,
  MAX_SUBSCRIBERS_PER_SESSION,
  REPLAY_PAGE_ROWS,
  SUBSCRIBER_QUEUE_BYTES,
  CommandSpool,
} from "../src/commands/spool.js";
import type { Harness } from "./helpers.js";
import { OWNER, createHarness, insertSandbox, tick } from "./helpers.js";

const SESSION = "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMAND = "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "cmd_bbbbbbbbbbbbbbbbbbbbbbbbbb";

let h: Harness;

beforeEach(() => {
  h = createHarness();
  insertSandbox(h.journal, { sessionId: SESSION, fencingGeneration: 1 });
  insertCommand(COMMAND);
});

afterEach(() => {
  h.dispose();
});

function insertCommand(commandId: string, state = "running"): void {
  h.journal.run(
    `INSERT INTO commands (command_id, session_id, operation_id, argv_json, cwd,
                           env_names_json, timeout_seconds, state, cancel_cause, exit_code,
                           reason_code, next_sequence, spool_bytes, earliest_retained_sequence,
                           created_at, started_at, ended_at)
          VALUES (?, ?, ?, '["true"]', '/workspace', '[]', 60, ?, NULL, NULL, NULL,
                  1, 0, 1, 0, 1, NULL)`,
    commandId,
    SESSION,
    `op-${commandId}`,
    state,
  );
}

function spool(options: Partial<ConstructorParameters<typeof CommandSpool>[0]> = {}): CommandSpool {
  return new CommandSpool({ journal: h.journal, clock: h.clock, ...options });
}

function bytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function rows(commandId = COMMAND) {
  return h.journal.queryAll<{ sequence: number; kind: string; data: Uint8Array | null }>(
    `SELECT sequence, kind, data FROM command_output WHERE command_id = ? ORDER BY sequence`,
    commandId,
  );
}

async function collect(events: AsyncIterable<CommandEvent>): Promise<CommandEvent[]> {
  const out: CommandEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

// --------------------------------------------------------------------------
// Sequencing and batching
// --------------------------------------------------------------------------

describe("sequencing (§9.5, §3 F5)", () => {
  it("allocates contiguous sequences from 1 across batches", () => {
    const writer = spool({ flushBytes: 1 });
    writer.append(COMMAND, "stdout", bytes("a"));
    writer.append(COMMAND, "stderr", bytes("b"));
    writer.flush(COMMAND);
    writer.append(COMMAND, "stdout", bytes("c"));
    writer.flush(COMMAND);
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });

    expect(rows().map((row) => row.sequence)).toEqual([1, 2, 3, 4]);
    expect(rows().map((row) => row.kind)).toEqual(["stdout", "stderr", "stdout", "exit"]);
    expect(
      h.journal.queryOne<{ next_sequence: number }>(
        `SELECT next_sequence FROM commands WHERE command_id = ?`,
        COMMAND,
      )?.next_sequence,
    ).toBe(5);
  });

  it("flushes on the 50 ms timer as well as the byte threshold (§9.5)", () => {
    const writer = spool();
    writer.append(COMMAND, "stdout", bytes("buffered"));
    // Nothing committed yet: neither bound has been crossed.
    expect(rows()).toHaveLength(0);
    expect(writer.pendingBytes(COMMAND)).toBe(8);

    h.clock.advance(FLUSH_INTERVAL_MS);
    expect(rows()).toHaveLength(1);
    expect(writer.pendingBytes(COMMAND)).toBe(0);
  });

  it("flushes immediately once the byte threshold is crossed", () => {
    const writer = spool({ flushBytes: 4 });
    writer.append(COMMAND, "stdout", bytes("ab"));
    expect(rows()).toHaveLength(0);
    writer.append(COMMAND, "stdout", bytes("cd"));
    expect(rows()).toHaveLength(2);
  });

  it("tracks spool_bytes and ignores empty chunks", () => {
    const writer = spool({ flushBytes: 1 });
    writer.append(COMMAND, "stdout", new Uint8Array(0));
    expect(rows()).toHaveLength(0);
    writer.append(COMMAND, "stdout", bytes("hello"));
    expect(
      h.journal.queryOne<{ spool_bytes: number }>(
        `SELECT spool_bytes FROM commands WHERE command_id = ?`,
        COMMAND,
      )?.spool_bytes,
    ).toBe(5);
  });

  it("commits the terminal row after everything buffered (§9.3)", () => {
    const writer = spool();
    writer.append(COMMAND, "stdout", bytes("tail"));
    writer.commitTerminal({
      commandId: COMMAND,
      state: "canceled",
      event: { kind: "error", reasonCode: "canceled" },
      reasonCode: "canceled",
    });
    expect(rows().map((row) => row.kind)).toEqual(["stdout", "error"]);
  });
});

// --------------------------------------------------------------------------
// Caps (§9.5, §9.6)
// --------------------------------------------------------------------------

describe("spool caps (§9.5, §9.6)", () => {
  it("prunes oldest stdout past the per-command cap and advances the cursor", () => {
    const writer = spool({ flushBytes: 1, commandCapBytes: 40 });
    for (let index = 0; index < 10; index += 1) {
      writer.append(COMMAND, "stdout", bytes("0123456789"));
    }

    const command = h.journal.queryOne<{
      spool_bytes: number;
      earliest_retained_sequence: number;
    }>(
      `SELECT spool_bytes, earliest_retained_sequence FROM commands WHERE command_id = ?`,
      COMMAND,
    )!;
    expect(command.spool_bytes).toBeLessThanOrEqual(40);
    expect(command.earliest_retained_sequence).toBeGreaterThan(1);
    expect(rows()[0]?.sequence).toBe(command.earliest_retained_sequence);
  });

  it("never prunes the terminal event row (§9.5)", () => {
    const writer = spool({ flushBytes: 1, commandCapBytes: 20 });
    writer.append(COMMAND, "stdout", bytes("x".repeat(10)));
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });
    for (let index = 0; index < 10; index += 1) {
      writer.append(COMMAND, "stdout", bytes("y".repeat(10)));
    }
    expect(rows().some((row) => row.kind === "exit")).toBe(true);
  });

  it("evicts oldest terminal commands first at the per-sandbox cap (§9.6)", () => {
    insertCommand(OTHER, "succeeded");
    h.journal.run(`UPDATE commands SET ended_at = 1 WHERE command_id = ?`, OTHER);
    const writer = spool({ flushBytes: 1, sessionCapBytes: 60 });

    writer.append(OTHER, "stdout", bytes("z".repeat(50)));
    writer.append(COMMAND, "stdout", bytes("w".repeat(50)));

    // The finished command's output is dropped; the running one's survives.
    expect(rows(OTHER)).toHaveLength(0);
    expect(rows(COMMAND).length).toBeGreaterThan(0);
  });
});

// --------------------------------------------------------------------------
// Subscribers (§9.5)
// --------------------------------------------------------------------------

describe("subscribers (§9.5)", () => {
  it("replays retained history then streams live events with no gap or duplicate", async () => {
    const writer = spool({ flushBytes: 1 });
    writer.append(COMMAND, "stdout", bytes("one"));
    writer.append(COMMAND, "stdout", bytes("two"));

    const subscription = writer.subscribe(COMMAND, 0);
    const collected = collect(subscription.events);

    writer.append(COMMAND, "stdout", bytes("three"));
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });

    const events = await collected;
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
    expect(events.at(-1)).toMatchObject({ kind: "exit", exitCode: 0 });
    expect(
      events
        .filter((event): event is Extract<CommandEvent, { kind: "stdout" }> => event.kind === "stdout")
        .map((event) => Buffer.from(event.data).toString()),
    ).toEqual(["one", "two", "three"]);
  });

  it("resumes from a retained cursor (§16 step 8)", async () => {
    const writer = spool({ flushBytes: 1 });
    for (const text of ["a", "b", "c"]) writer.append(COMMAND, "stdout", bytes(text));
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });

    const events = await collect(writer.subscribe(COMMAND, 2).events);
    expect(events.map((event) => event.sequence)).toEqual([3, 4]);
  });

  it("fails a pruned cursor with cursor-pruned and the earliest retained (§9.5 [R2-6])", () => {
    const writer = spool({ flushBytes: 1, commandCapBytes: 20 });
    for (let index = 0; index < 10; index += 1) {
      writer.append(COMMAND, "stdout", bytes("0123456789"));
    }
    const earliest = h.journal.queryOne<{ earliest_retained_sequence: number }>(
      `SELECT earliest_retained_sequence FROM commands WHERE command_id = ?`,
      COMMAND,
    )!.earliest_retained_sequence;
    expect(earliest).toBeGreaterThan(1);

    let thrown: unknown;
    try {
      writer.subscribe(COMMAND, 0);
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("cursor-pruned");
    expect(exception.wire.details).toMatchObject({ earliestRetainedSequence: earliest });

    // Resuming from where it says works.
    expect(() => writer.subscribe(COMMAND, earliest - 1)).not.toThrow();
  });

  it("pages long replays (§8.1: <= 256 rows per read)", async () => {
    const writer = spool({ flushBytes: 1 });
    const total = REPLAY_PAGE_ROWS * 2 + 5;
    for (let index = 0; index < total; index += 1) {
      writer.append(COMMAND, "stdout", bytes("x"));
    }
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });
    const events = await collect(writer.subscribe(COMMAND, 0).events);
    expect(events).toHaveLength(total + 1);
    expect(events.map((event) => event.sequence)).toEqual(
      events.map((_event, index) => index + 1),
    );
  });

  it("errors a slow subscriber with subscriber-lagged, leaving a fast one intact", async () => {
    const writer = spool({ flushBytes: 1 });

    const slow = writer.subscribe(COMMAND, 0);
    const fast = writer.subscribe(COMMAND, 0);
    const fastEvents: CommandEvent[] = [];
    const fastDone = (async () => {
      for await (const event of fast.events) fastEvents.push(event);
    })();

    // The fast subscriber drains; the slow one never starts iterating, so its
    // 1 MiB queue fills.
    const chunk = bytes("y".repeat(64 * 1024));
    for (let index = 0; index < 24; index += 1) {
      writer.append(COMMAND, "stdout", chunk);
      await tick(1);
    }
    writer.commitTerminal({
      commandId: COMMAND,
      state: "succeeded",
      event: { kind: "exit", exitCode: 0 },
      exitCode: 0,
    });

    await expect(collect(slow.events)).rejects.toMatchObject({
      wire: { code: "subscriber-lagged" },
    });
    await fastDone;
    expect(fastEvents.at(-1)).toMatchObject({ kind: "exit" });
    expect(SUBSCRIBER_QUEUE_BYTES).toBe(1024 * 1024);
  });

  it("caps subscribers per sandbox (§9.6)", () => {
    const writer = spool();
    const subscriptions = [];
    for (let index = 0; index < MAX_SUBSCRIBERS_PER_SESSION; index += 1) {
      subscriptions.push(writer.subscribe(COMMAND, 0));
    }
    let thrown: unknown;
    try {
      writer.subscribe(COMMAND, 0);
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("limit-exceeded");
    expect(exception.wire.details).toMatchObject({ limit: MAX_SUBSCRIBERS_PER_SESSION });

    // Cancelling one frees a slot.
    subscriptions[0]!.cancel();
    expect(() => writer.subscribe(COMMAND, 0)).not.toThrow();
  });

  it("reports invalid-reference for an unknown command", () => {
    expect(() => spool().subscribe("cmd_zzzzzzzzzzzzzzzzzzzzzzzzzz", 0)).toThrow(
      SandboxdException,
    );
  });

  it("ends a subscription when it is cancelled", async () => {
    const writer = spool({ flushBytes: 1 });
    writer.append(COMMAND, "stdout", bytes("a"));
    const subscription = writer.subscribe(COMMAND, 0);
    const collected = collect(subscription.events);
    await tick(1);
    subscription.cancel();
    expect((await collected).map((event) => event.sequence)).toEqual([1]);
    expect(writer.subscriberCount(COMMAND)).toBe(0);
  });
});

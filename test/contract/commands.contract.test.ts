/**
 * The backend-neutral contract suite — command subset. SPEC.md §9, §16.
 *
 * Acceptance-shaped: step 5 (concurrent commands with interleaved streamed
 * output), step 8 (resume from a retained cursor; a pruned cursor reports
 * `cursor-pruned` with the earliest retained sequence), step 10 (a daemon
 * restart interrupts every running command), and the FakeBackend half of step
 * 15 (cancellation truth).
 *
 * §16 [TL-12] additions exercised here: "output replay follows the advertised
 * cursor semantics", and that a workspace-less backend still reports
 * `process.*` truthfully through §6.4.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { CommandEvent } from "@sandboxd/protocol";

import { SandboxdException } from "@sandboxd/daemon";

import type { CommandHarness } from "../../packages/daemon/test/command-harness.js";
import {
  BUSY_LOOP,
  OWNER,
  createCommandHarness,
} from "../../packages/daemon/test/command-harness.js";

let h: CommandHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

async function collect(events: AsyncIterable<CommandEvent>): Promise<CommandEvent[]> {
  const out: CommandEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function text(events: readonly CommandEvent[], kind: "stdout" | "stderr"): string {
  return events
    .filter((event) => event.kind === kind)
    .map((event) => Buffer.from((event as { data: Uint8Array }).data).toString("utf8"))
    .join("");
}

describe("command contract [fake]", () => {
  it("runs concurrent commands with interleaved stdout/stderr and exits (§16 step 5)", async () => {
    h = await createCommandHarness();

    const commands = await Promise.all([
      h.exec(["/bin/sh", "-c", "echo out-1; echo err-1 >&2; exit 0"]),
      h.exec(["/bin/sh", "-c", "echo out-2; echo err-2 >&2; exit 4"]),
      h.exec(["/bin/sh", "-c", "echo out-3; exit 0"]),
    ]);

    const rows = await Promise.all(commands.map((c) => h!.waitTerminal(c.commandId)));
    expect(rows.map((row) => row.state)).toEqual(["succeeded", "failed", "succeeded"]);
    expect(rows.map((row) => row.exit_code)).toEqual([0, 4, 0]);

    // Each command's stream is its own: no cross-talk, contiguous sequences.
    for (const [index, command] of commands.entries()) {
      const events = await collect(h.spool.subscribe(command.commandId, 0).events);
      expect(events.map((event) => event.sequence)).toEqual(
        events.map((_event, position) => position + 1),
      );
      expect(text(events, "stdout")).toBe(`out-${index + 1}\n`);
      if (index < 2) expect(text(events, "stderr")).toBe(`err-${index + 1}\n`);
      expect(events.at(-1)?.kind).toBe("exit");
    }
  });

  it("keeps stdout and stderr distinguishable in one stream", async () => {
    h = await createCommandHarness();
    const created = await h.exec([
      "/bin/sh",
      "-c",
      "echo to-out; echo to-err >&2; echo to-out-again",
    ]);
    await h.waitTerminal(created.commandId);

    const events = await collect(h.spool.subscribe(created.commandId, 0).events);
    expect(text(events, "stdout")).toContain("to-out");
    expect(text(events, "stdout")).toContain("to-out-again");
    expect(text(events, "stderr")).toBe("to-err\n");
  });

  it("resumes from a retained cursor, and reports a pruned one (§16 step 8)", async () => {
    h = await createCommandHarness({ commandCapBytes: 64 });
    const created = await h.exec([
      "/bin/sh",
      "-c",
      "i=0; while [ $i -lt 40 ]; do echo line-$i; i=$((i+1)); done",
    ]);
    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("succeeded");

    // A retained cursor resumes exactly where it left off.
    const all = await collect(h.spool.subscribe(created.commandId, row.earliest_retained_sequence - 1).events);
    expect(all.length).toBeGreaterThan(0);
    const resumeFrom = all[0]!.sequence;
    const rest = await collect(h.spool.subscribe(created.commandId, resumeFrom).events);
    expect(rest.map((event) => event.sequence)).toEqual(
      all.slice(1).map((event) => event.sequence),
    );

    // A cursor older than the retained window says so, and says where to go.
    expect(row.earliest_retained_sequence).toBeGreaterThan(1);
    let thrown: unknown;
    try {
      h.spool.subscribe(created.commandId, 0);
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("cursor-pruned");
    expect(exception.wire.details).toMatchObject({
      earliestRetainedSequence: row.earliest_retained_sequence,
    });
  });

  it("cancels a busy loop only once the stream settles (§16 step 15)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));
    expect(h.row(created.commandId).state).toBe("running");

    await h.commands.cancel({
      ownerId: OWNER,
      sessionId: h.sessionId,
      commandId: created.commandId,
      operationId: "op-cancel",
      fencingGeneration: 1,
    });

    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("canceled");
    expect(row.reason_code).toBe("canceled");
    // §9.3: no exit was observed, so none is claimed.
    expect(row.exit_code).toBeNull();

    const events = await collect(h.spool.subscribe(created.commandId, 0).events);
    expect(events.at(-1)).toMatchObject({ kind: "error", reasonCode: "canceled" });
  });

  it("terminalizes running commands on a daemon restart (§16 step 10, §8.4 pass 2)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    const commandId = created.commandId;
    const sequenceBefore = h.row(commandId).next_sequence;

    // The daemon dies (§3 F1): its journal closes with the command still
    // `running`, and recovery is what tells the truth about it.
    const { Journal } = await import("../../packages/daemon/src/journal/db.js");
    const { Reconciler } = await import("../../packages/daemon/src/recovery/reconcile.js");
    const { FakeBackend, FakeHost } = await import("../../packages/daemon/src/backend/fake.js");
    h.backend.reapAll();
    h.commands.close();
    h.journal.close();

    const journal = Journal.open({ stateRoot: h.stateRoot });
    const backend = new FakeBackend({ host: FakeHost.at(h.stateRoot) });
    const report = await new Reconciler({
      journal,
      backend,
      clock: h.clock,
      config: h.config,
    }).run();

    expect(report.commands.terminalized).toBe(1);
    const row = journal.queryOne<{
      state: string;
      reason_code: string;
      next_sequence: number;
    }>(`SELECT state, reason_code, next_sequence FROM commands WHERE command_id = ?`, commandId)!;
    expect(row.state).toBe("interrupted");
    expect(row.reason_code).toBe("daemon-restart");

    // §8.4/§9.3: the terminal error event landed at the sequence the command
    // was holding, in the same transaction.
    const terminal = journal.queryOne<{ kind: string; data: Uint8Array }>(
      `SELECT kind, data FROM command_output WHERE command_id = ? AND sequence = ?`,
      commandId,
      sequenceBefore,
    )!;
    expect(terminal.kind).toBe("error");
    expect(JSON.parse(Buffer.from(terminal.data).toString())).toEqual({
      reasonCode: "daemon-restart",
    });
    expect(row.next_sequence).toBe(sequenceBefore + 1);

    // The held exec operation succeeded: its launch was durable (§9.3).
    const operation = journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE kind = 'exec' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(operation?.state).toBe("succeeded");
    journal.close();
  });

  it("keeps a command's output readable after it finishes (§9.5 durability)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "echo durable"]);
    await h.waitTerminal(created.commandId);

    // Two independent readers, after the fact, see identical durable history.
    const first = await collect(h.spool.subscribe(created.commandId, 0).events);
    const second = await collect(h.spool.subscribe(created.commandId, 0).events);
    expect(first.map((event) => event.sequence)).toEqual(second.map((event) => event.sequence));
    expect(text(first, "stdout")).toBe("durable\n");
  });
});

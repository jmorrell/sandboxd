/**
 * The §9 command runtime against `FakeBackend`. SPEC.md §9.1–§9.6, §8.3.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { CommandInfoSchema } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import {
  MAX_COMMANDS_PER_HOUR,
  MAX_RUNNING_COMMANDS,
  SIGTERM_GRACE_MS,
} from "../src/commands/service.js";
import { HANDSHAKE_PREFIX, parsePidfile, readHandshake } from "../src/commands/shim.js";
import { jobStatePath, parseJobState } from "../src/commands/job-runner.js";
import type { CommandHarness } from "./command-harness.js";
import { BUSY_LOOP, OWNER, SIGTERM_IGNORING, createCommandHarness } from "./command-harness.js";

let h: CommandHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire.code;
    throw error;
  }
  return "ok";
}

// --------------------------------------------------------------------------
// §9.2 launch handshake
// --------------------------------------------------------------------------

describe("shim and handshake (§9.2)", () => {
  it("parses the handshake and never spools it", () => {
    const id = "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const line = `${HANDSHAKE_PREFIX} ${id}\n`;
    expect(readHandshake(Buffer.from(line.slice(0, 5)), id)).toEqual({ kind: "pending" });
    const ok = readHandshake(Buffer.from(`${line}hello`), id);
    expect(ok.kind).toBe("ok");
    if (ok.kind !== "ok") throw new Error("unreachable");
    expect(Buffer.from(ok.rest).toString()).toBe("hello");
    expect(readHandshake(Buffer.from("nope\n"), id)).toEqual({ kind: "mismatch" });
    expect(readHandshake(Buffer.from(`${HANDSHAKE_PREFIX} other\n`), id)).toEqual({
      kind: "mismatch",
    });
  });

  it("parses a pidfile strictly, against the boot id (§9.4)", () => {
    expect(parsePidfile("1234 boot-a", "boot-a")).toBe(1234);
    expect(parsePidfile(" 1234 boot-a \n", "boot-a")).toBe(1234);
    // Wrong boot: a pgid from a previous boot must never be signalled.
    expect(parsePidfile("1234 boot-b", "boot-a")).toBeNull();
    for (const bad of ["", "abc boot-a", "-5 boot-a", "0 boot-a", "1 boot-a", "99999999 boot-a", "1234", "1234 boot a"]) {
      expect(parsePidfile(bad, "boot-a"), bad).toBeNull();
    }
  });

  it("runs a command and records a signalable process group", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "echo hi"]);

    expect(CommandInfoSchema.safeParse(created.info).success).toBe(true);
    expect(created.info.state).toBe("running");
    expect(created.info.startedAt).toBeDefined();
    expect(created.commandRef).toMatch(/^sr_/u);

    const terminal = await h.waitTerminal(created.commandId);
    expect(terminal.state).toBe("succeeded");
    expect(terminal.exit_code).toBe(0);
    expect(h.outputText(created.commandId)).toBe("hi\n");

    // The runner records a signalable child group and the current boot ID.
    const machine = h.journal.queryOne<{ machine_name: string }>(
      `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
      h.sessionId,
    )!;
    const statePath = `${h.backend.guestPathPrefix(machine.machine_name)}${jobStatePath(created.commandId)}`;
    const bootId = await h.backend.bootId(machine.machine_name);
    const state = parseJobState(readFileSync(statePath, "utf8"));
    expect(state.bootId).toBe(bootId);
    expect(state.child?.pid).toBeGreaterThan(1);
  });

  it("applies the user environment without letting argv[0] forge one (§9.1 [R1-10])", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "echo $GREETING"], {
      env: { GREETING: "hello-env" },
    });
    await h.waitTerminal(created.commandId);
    expect(h.outputText(created.commandId)).toBe("hello-env\n");

    // §9.1 denylists PATH; an argv[0] shaped like an assignment must not
    // sneak past `env` and reinstate it.
    expect(await codeOf(h.exec(["PATH=/nonexistent", "true"]))).toBe("backend-failure");
  });

  it("fails the launch when the stream ends before the handshake (§9.2)", async () => {
    h = await createCommandHarness();
    h.backend.setFailure("execStream", "fail");
    expect(await codeOf(h.exec(["/bin/sh", "-c", "true"]))).toBe("backend-failure");

    const row = h.journal.queryOne<{ state: string; reason_code: string | null }>(
      `SELECT state, reason_code FROM commands ORDER BY created_at DESC LIMIT 1`,
    );
    // "the command is `failed` (`launch-failed`), never `outcome-unknown`".
    expect(row?.state).toBe("failed");
    expect(row?.reason_code).toBe("launch-failed");

    const operation = h.journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE kind = 'exec' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(operation?.state).toBe("failed");
    expect(operation?.state).not.toBe("outcome-unknown");
  });

  it("fails the launch when the runner cannot spawn argv[0] (§9.2)", async () => {
    h = await createCommandHarness();
    expect(await codeOf(h.exec(["/definitely/not/a/program"]))).toBe("backend-failure");

    const row = h.journal.queryOne<{ state: string; reason_code: string | null }>(
      `SELECT state, reason_code FROM commands ORDER BY created_at DESC LIMIT 1`,
    );
    expect(row?.state).toBe("failed");
    expect(row?.reason_code).toBe("launch-failed");
    // §9.2 is explicit that this is never `outcome-unknown`.
    const operation = h.journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE kind = 'exec' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(operation?.state).toBe("failed");
    // Nothing was spooled because the user process never started.
    expect(h.outputText(row === undefined ? "" : (h!.journal.queryOne<{ command_id: string }>(
      `SELECT command_id FROM commands ORDER BY created_at DESC LIMIT 1`,
    )!.command_id))).toBe("");
  });

  it("writes env names but never env values (§8.1 [rev-8])", async () => {
    h = await createCommandHarness();
    const secret = "s3cr3t-value-not-persisted";
    const created = await h.exec(["/bin/sh", "-c", "true"], { env: { TOKEN: secret } });
    await h.waitTerminal(created.commandId);

    const row = h.row(created.commandId);
    expect(JSON.parse(row.env_names_json)).toEqual(["TOKEN"]);
    for (const table of ["commands", "command_output", "operations", "events"]) {
      const rows = h.journal.queryAll(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows)).not.toContain(secret);
    }
  });
});

// --------------------------------------------------------------------------
// §9.3 terminal truth
// --------------------------------------------------------------------------

describe("terminal truth (§9.3)", () => {
  const exits: ReadonlyArray<[label: string, script: string, state: string, code: number]> = [
    ["zero exit succeeds", "exit 0", "succeeded", 0],
    ["non-zero exit fails", "exit 7", "failed", 7],
  ];

  it.each(exits)("%s", async (_label, script, state, code) => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", script]);
    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe(state);
    expect(row.exit_code).toBe(code);
    expect(row.ended_at).not.toBeNull();
    expect(row.reason_code).toBeNull();
  });

  it("commits the terminal event and the terminal state together (§9.3 [R2-8])", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "echo a; exit 3"]);
    const row = await h.waitTerminal(created.commandId);

    const events = h.journal.queryAll<{ sequence: number; kind: string; data: Uint8Array }>(
      `SELECT sequence, kind, data FROM command_output WHERE command_id = ? ORDER BY sequence`,
      created.commandId,
    );
    const last = events.at(-1)!;
    expect(last.kind).toBe("exit");
    expect(JSON.parse(Buffer.from(last.data).toString())).toEqual({ exitCode: 3 });
    // Sequences are contiguous from 1 (§6; §3 F5 gives none of their own).
    expect(events.map((event) => event.sequence)).toEqual(
      events.map((_event, index) => index + 1),
    );
    expect(row.next_sequence).toBe(last.sequence + 1);
  });

  it("never infers success from a stream that closed without an exit", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    const machine = h.journal.queryOne<{ machine_name: string }>(
      `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
      h.sessionId,
    )!;
    const statePath = `${h.backend.guestPathPrefix(machine.machine_name)}${jobStatePath(created.commandId)}`;
    const childPid = parseJobState(readFileSync(statePath)).child?.pid;
    expect(childPid).toBeGreaterThan(1);

    // Kill the process group behind the daemon's back: no cancel was
    // requested, so the daemon knows only that the stream closed.
    h.backend.reapAll();
    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("interrupted");
    expect(row.reason_code).toBe("stream-lost");
    expect(row.exit_code).toBeNull();
    expect(() => process.kill(-(childPid ?? 1), 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  });

  it("succeeds the exec operation independently of the command's exit (§9.3)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "exit 9"]);
    await h.waitTerminal(created.commandId);
    const operation = h.journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE kind = 'exec' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(operation?.state).toBe("succeeded");
    expect(h.row(created.commandId).state).toBe("failed");
  });
});

// --------------------------------------------------------------------------
// §9.4 cancellation and timeouts
// --------------------------------------------------------------------------

describe("cancellation (§9.4)", () => {
  it("commits `canceled` only once the stream settles", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    const info = await h.commands.cancel({
      ownerId: OWNER,
      sessionId: h.sessionId,
      commandId: created.commandId,
      operationId: "op-cancel",
      fencingGeneration: 1,
    });

    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("canceled");
    expect(row.reason_code).toBe("canceled");
    expect(row.cancel_cause).toBe("user");
    expect(row.exit_code).toBeNull();
    expect(["cancel_requested", "canceled"]).toContain(info.state);

    const events = h.journal.queryAll<{ kind: string; data: Uint8Array }>(
      `SELECT kind, data FROM command_output WHERE command_id = ? ORDER BY sequence`,
      created.commandId,
    );
    const last = events.at(-1)!;
    expect(last.kind).toBe("error");
    expect(JSON.parse(Buffer.from(last.data).toString())).toEqual({ reasonCode: "canceled" });
  });

  it("escalates to SIGKILL when SIGTERM is ignored (§9.4)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(SIGTERM_IGNORING);
    await h.waitFor(() => h!.outputText(created.commandId).includes("ready"));

    const cancelled = h.commands.cancel({
      ownerId: OWNER,
      sessionId: h.sessionId,
      commandId: created.commandId,
      operationId: "op-cancel",
      fencingGeneration: 1,
    });

    // The command traps TERM, so it is still alive after the signal; the 5 s
    // grace is on the injected Clock, so the test does not sleep for it.
    await h.waitFor(() => h!.row(created.commandId).state === "cancel_requested");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.row(created.commandId).state).toBe("cancel_requested");

    let cancelDone = false;
    void cancelled.then(() => {
      cancelDone = true;
    });
    await h.advanceUntil(() => cancelDone, SIGTERM_GRACE_MS);
    await cancelled;

    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("canceled");
    expect(row.reason_code).toBe("canceled");
  });

  it("stays `cancel_requested` when the stream will not settle (§9.4)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    // §9.4/§8.5: "the spec deliberately claims **no** stronger mechanism".
    h.backend.setStreamSettleHold(true);

    const cancelled = h.commands.cancel({
      ownerId: OWNER,
      sessionId: h.sessionId,
      commandId: created.commandId,
      operationId: "op-cancel",
      fencingGeneration: 1,
    });
    await h.waitFor(() => h!.row(created.commandId).state === "cancel_requested");

    // Let the background pump reach its runner-liveness probe before advancing
    // the injected cancellation clock. The settlement hold must cover that
    // observation path as well as state.json reads, even when the host is slow.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(h.row(created.commandId).state).toBe("cancel_requested");

    let done = false;
    void cancelled.then(() => {
      done = true;
    });
    await h.advanceUntil(() => done, SIGTERM_GRACE_MS);

    const info = await cancelled;
    expect(info.state).toBe("cancel_requested");
    expect(h.row(created.commandId).state).toBe("cancel_requested");
    expect(h.row(created.commandId).ended_at).toBeNull();
  });

  it("rejects a command from another session (§6 [R1-2])", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "exit 0"]);
    await h.waitTerminal(created.commandId);
    expect(
      await codeOf(
        h.commands.cancel({
          ownerId: OWNER,
          sessionId: "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz",
          commandId: created.commandId,
          operationId: "op-cancel",
          fencingGeneration: 1,
        }),
      ),
    ).toBe("invalid-reference");
  });
});

describe("timeouts (§9.4 [rev-3])", () => {
  it("terminalizes `timeout` on the injected Clock", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP, { timeoutSeconds: 30 });
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    h.clock.advance(30_000);

    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("timeout");
    expect(row.reason_code).toBe("timeout");
    expect(row.cancel_cause).toBe("timeout");
    expect(row.exit_code).toBeNull();
  });

  it("uses the SIGKILL path for a SIGTERM-ignoring command", async () => {
    h = await createCommandHarness();
    const created = await h.exec(SIGTERM_IGNORING, { timeoutSeconds: 10 });
    await h.waitFor(() => h!.outputText(created.commandId).includes("ready"));

    h.clock.advance(10_000);
    await h.waitFor(() => h!.row(created.commandId).state === "cancel_requested");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.row(created.commandId).state).toBe("cancel_requested");

    await h.advanceUntil(
      () => h!.row(created.commandId).state === "timeout",
      SIGTERM_GRACE_MS,
    );
    const row = h.row(created.commandId);
    expect(row.state).toBe("timeout");
    expect(row.reason_code).toBe("timeout");
  });

  it("does not fire after the command already finished", async () => {
    h = await createCommandHarness();
    const created = await h.exec(["/bin/sh", "-c", "exit 0"], { timeoutSeconds: 5 });
    await h.waitTerminal(created.commandId);
    h.clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.row(created.commandId).state).toBe("succeeded");
  });
});

// --------------------------------------------------------------------------
// §9.4 stop-order
// --------------------------------------------------------------------------

describe("stop-order (§9.4)", () => {
  it("cancels running commands and lets the stop succeed", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));

    const stopped = await h.sandboxes.stop({
      ownerId: OWNER,
      sessionId: h.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });

    expect(stopped.state).toBe("stopped");
    const row = await h.waitTerminal(created.commandId);
    // §9.4: "commands whose streams end without exit events become
    // `interrupted` (`guest-stop`)".
    expect(row.state).toBe("interrupted");
    expect(row.reason_code).toBe("guest-stop");
    expect(row.cancel_cause).toBe("stop");
  });

  it("fails the stop truthfully when a stream will not settle, leaving the sandbox ready", async () => {
    h = await createCommandHarness();
    const created = await h.exec(BUSY_LOOP);
    await h.waitFor(() => h!.outputText(created.commandId).includes("looping"));
    h.backend.setStreamSettleHold(true);

    const stopping = h.sandboxes.stop({
      ownerId: OWNER,
      sessionId: h.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });
    await h.waitFor(() => h!.row(created.commandId).state === "cancel_requested");
    let settled = false;
    const outcome = stopping.then(
      () => "ok",
      (error) => error,
    );
    void outcome.then(() => {
      settled = true;
    });
    await h.advanceUntil(() => settled, SIGTERM_GRACE_MS);

    expect(await codeOf(stopping)).toBe("limit-exceeded");
    // §9.4: "leave the sandbox truthfully `ready`".
    expect((await h.sandboxes.inspect(h.sessionId)).state).toBe("ready");
    expect(h.row(created.commandId).state).toBe("cancel_requested");
  });

  it("stops a detached TERM-ignoring job without wedging the SDK (§9.4)", async () => {
    h = await createCommandHarness();
    const created = await h.exec(SIGTERM_IGNORING);
    await h.waitFor(() => h!.outputText(created.commandId).includes("ready"));
    const stopping = h.sandboxes.stop({
      ownerId: OWNER,
      sessionId: h.sessionId,
      operationId: "op-stop-1",
      fencingGeneration: 1,
    });
    await h.waitFor(() => h!.row(created.commandId).state === "cancel_requested");
    let done = false;
    void stopping.catch(() => undefined).then(() => {
      done = true;
    });
    // Advance in small steps so the real guest runner gets a chance to write
    // terminal state between the injected daemon deadlines.
    await h.advanceUntil(() => done, 50);
    await stopping;

    const row = await h.waitTerminal(created.commandId);
    expect(row.state).toBe("interrupted");
    expect(row.reason_code).toBe("guest-stop");
  });
});

// --------------------------------------------------------------------------
// §9.6 aggregate limits
// --------------------------------------------------------------------------

describe("aggregate limits (§9.6)", () => {
  it("runs a second command and polls output while the first remains live", async () => {
    h = await createCommandHarness();
    const long = await h.exec([
      "/bin/sh",
      "-c",
      "echo first; while [ ! -f aggregate-release ]; do sleep 0.01; done; echo last",
    ]);
    await h.waitFor(() => h!.outputText(long.commandId).includes("first"));

    const quick = await h.exec(["/bin/sh", "-c", "echo quick"]);
    const quickRow = await h.waitTerminal(quick.commandId);
    expect(quickRow.state).toBe("succeeded");
    expect(h.row(long.commandId).state).toBe("running");
    expect(h.outputText(long.commandId)).toContain("first\n");

    const release = await h.exec(["/bin/sh", "-c", "touch aggregate-release"]);
    expect((await h.waitTerminal(release.commandId)).state).toBe("succeeded");
    await h.waitTerminal(long.commandId);
    expect(h.outputText(long.commandId)).toBe("first\nlast\n");
  });

  it("refuses the 9th concurrent command", async () => {
    h = await createCommandHarness();
    const started = [];
    for (let index = 0; index < MAX_RUNNING_COMMANDS; index += 1) {
      started.push(await h.exec(BUSY_LOOP));
    }
    await h.waitFor(
      () =>
        h!.journal.queryOne<{ n: number }>(
          `SELECT count(*) AS n FROM commands WHERE state = 'running'`,
        )!.n === MAX_RUNNING_COMMANDS,
    );

    let thrown: unknown;
    try {
      await h.exec(BUSY_LOOP);
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("limit-exceeded");
    expect(exception.wire.details).toMatchObject({ limit: MAX_RUNNING_COMMANDS });
    expect(started).toHaveLength(MAX_RUNNING_COMMANDS);
  });

  it("refuses the 101st command in an hour, and admits again once the window slides", async () => {
    h = await createCommandHarness();
    // Fabricate the history rather than launching 100 processes.
    const now = h.clock.now();
    h.journal.withTx((db) => {
      for (let index = 0; index < MAX_COMMANDS_PER_HOUR; index += 1) {
        db.prepare(
          `INSERT INTO commands (command_id, session_id, operation_id, argv_json, cwd,
                                 env_names_json, timeout_seconds, state, cancel_cause, exit_code,
                                 reason_code, next_sequence, spool_bytes, earliest_retained_sequence,
                                 created_at, started_at, ended_at)
                VALUES (?, ?, ?, '["true"]', '/workspace', '[]', 60, 'succeeded', NULL, 0, NULL,
                        1, 0, 1, ?, ?, ?)`,
        ).run(
          `cmd_${String(index).padStart(26, "h")}`.slice(0, 30),
          h!.sessionId,
          `op-hist-${index}`,
          now - 60_000,
          now - 60_000,
          now - 59_000,
        );
      }
    });

    expect(await codeOf(h.exec(["/bin/sh", "-c", "true"]))).toBe("limit-exceeded");

    // §9.6's window is an hour of wall time on the injected Clock.
    h.clock.advance(3_600_001);
    const created = await h.exec(["/bin/sh", "-c", "true"]);
    expect((await h.waitTerminal(created.commandId)).state).toBe("succeeded");
  });
});

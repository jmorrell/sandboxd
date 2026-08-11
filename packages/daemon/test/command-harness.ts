/**
 * Fixture for the §9 command runtime.
 *
 * `FakeBackend` runs real host child processes in real process groups, so
 * these tests exercise §9.2's shim, §9.4's SIGTERM→SIGKILL escalation and
 * §9.3's "closed without an exit" against a real kernel. That makes reaping
 * non-negotiable: {@link CommandHarness.dispose} SIGKILLs every process group
 * the backend ever spawned, so a looping fixture can never outlive its test.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CommandInfo, ExecRequest } from "@sandboxd/protocol";

import { FakeBackend, FakeHost } from "../src/backend/fake.js";
import { TestClock } from "../src/clock.js";
import type { DaemonConfig } from "../src/config.js";
import { createDaemonConfig } from "../src/config.js";
import type { CreatedCommandRecord } from "../src/commands/service.js";
import { CommandService } from "../src/commands/service.js";
import { CommandSpool } from "../src/commands/spool.js";
import { TestFaultInjector } from "../src/faults.js";
import { Journal } from "../src/journal/db.js";
import { installShim } from "../src/main.js";
import type { CommandRow } from "../src/commands/rows.js";
import { SequentialIdSource, SequentialNameSource } from "../src/sandboxes/naming.js";
import { SandboxService } from "../src/sandboxes/service.js";
import { SessionMutex } from "../src/sessions/mutex.js";

export const OWNER = "owner-dev";

export interface CommandHarnessOptions {
  readonly commandCapBytes?: number;
  readonly sessionCapBytes?: number;
  readonly flushBytes?: number;
  readonly flushIntervalMs?: number;
  readonly stopSettleTimeoutMs?: number;
  /**
   * Install a shim that never prints the §9.2 handshake, to exercise "if the
   * stream ends before the handshake, the command is `failed`
   * (`launch-failed`), never `outcome-unknown`".
   */
  readonly brokenShim?: boolean;
}

export interface CommandHarness {
  readonly stateRoot: string;
  readonly journal: Journal;
  readonly clock: TestClock;
  readonly faults: TestFaultInjector;
  readonly mutex: SessionMutex;
  readonly backend: FakeBackend;
  readonly config: DaemonConfig;
  readonly sandboxes: SandboxService;
  readonly commands: CommandService;
  readonly spool: CommandSpool;
  readonly sessionId: string;
  exec(argv: readonly string[], overrides?: Partial<ExecRequest>): Promise<CreatedCommandRecord>;
  row(commandId: string): CommandRow;
  info(commandId: string): CommandInfo;
  /** Wait (in real time) until the command reaches a terminal state. */
  waitTerminal(commandId: string, timeoutMs?: number): Promise<CommandRow>;
  /** Wait until `check` holds, or fail. Real time — the daemon Clock is fake. */
  waitFor(check: () => boolean | Promise<boolean>, timeoutMs?: number): Promise<void>;
  /**
   * Advance the injected Clock in steps until `check` holds.
   *
   * Daemon timers (§9.4's 5 s grace, §9.4's 10 s settle budget) are armed
   * asynchronously, so a single `advance()` can fire before the timer exists.
   * Stepping while polling removes that race without making the test sleep.
   */
  advanceUntil(
    check: () => boolean | Promise<boolean>,
    stepMs: number,
    timeoutMs?: number,
  ): Promise<void>;
  outputText(commandId: string, kind?: "stdout" | "stderr"): string;
  dispose(): Promise<void>;
}

const TERMINAL = new Set(["succeeded", "failed", "canceled", "interrupted", "timeout"]);

let execCounter = 0;

export async function createCommandHarness(
  options: CommandHarnessOptions = {},
): Promise<CommandHarness> {
  const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-cmd-"));
  const host = FakeHost.at(stateRoot);
  const backend = new FakeBackend({ host });
  const journal = Journal.open({ stateRoot });
  const clock = new TestClock();
  const faults = new TestFaultInjector();
  const mutex = new SessionMutex();
  const config = createDaemonConfig({
    stateRoot,
    hostTotalMb: 16_384,
    ...(options.stopSettleTimeoutMs === undefined
      ? {}
      : { stopSettleTimeoutMs: options.stopSettleTimeoutMs }),
  });

  const sandboxes = new SandboxService({
    journal,
    clock,
    faults,
    mutex,
    backend,
    config,
    ids: new SequentialIdSource(),
    names: new SequentialNameSource(),
    hostMemAvailableMb: () => 1_000_000,
  });

  const spool = new CommandSpool({
    journal,
    clock,
    ...(options.commandCapBytes === undefined ? {} : { commandCapBytes: options.commandCapBytes }),
    ...(options.sessionCapBytes === undefined ? {} : { sessionCapBytes: options.sessionCapBytes }),
    // §9.5 flushes "<= 50 ms or 64 KiB". The 50 ms half runs on the injected
    // Clock, which a test drives deliberately; defaulting the byte threshold
    // to 1 makes every chunk commit immediately so a test that is exercising
    // §9.2/§9.4 never has to advance the clock just to see output. The timer
    // path has its own tests in `spool.test.ts`.
    flushBytes: options.flushBytes ?? 1,
    ...(options.flushIntervalMs === undefined
      ? {}
      : { flushIntervalMs: options.flushIntervalMs }),
  });

  const commandIds = new SequentialIdSource();
  const commands = new CommandService({
    journal,
    clock,
    faults,
    mutex,
    backend,
    config,
    spool,
    newCommandId: () => commandIds.commandId(),
    shimPath: (machineName) => {
      const real = installShim(backend, machineName);
      if (options.brokenShim !== true) return real;
      const broken = join(backend.guestPathPrefix(machineName), "broken-shim.sh");
      writeFileSync(broken, 'echo "not the handshake"\n', { mode: 0o700 });
      return broken;
    },
  });
  sandboxes.attachCommandRuntime(commands);

  const created = await sandboxes.create(OWNER, {
    operationId: "op-create",
    resources: { cpus: 2, memoryMb: 2048, storageGb: 10 },
  });

  const harness: CommandHarness = {
    stateRoot,
    journal,
    clock,
    faults,
    mutex,
    backend,
    config,
    sandboxes,
    commands,
    spool,
    sessionId: created.sessionId,

    exec(argv, overrides = {}) {
      execCounter += 1;
      return commands.exec({
        ownerId: OWNER,
        sessionId: created.sessionId,
        fencingGeneration: 1,
        request: {
          operationId: `op-exec-${execCounter}`,
          argv: [...argv],
          ...overrides,
        } as ExecRequest,
      });
    },

    row(commandId) {
      const row = journal.queryOne<CommandRow>(
        `SELECT * FROM commands WHERE command_id = ?`,
        commandId,
      );
      if (row === undefined) throw new Error(`no command row for ${commandId}`);
      return row;
    },

    info(commandId) {
      return commands.inspect(commandId);
    },

    async waitTerminal(commandId, timeoutMs = 8_000) {
      await harness.waitFor(() => TERMINAL.has(harness.row(commandId).state), timeoutMs);
      return harness.row(commandId);
    },

    async waitFor(check, timeoutMs = 8_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await check()) return;
        if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },

    async advanceUntil(check, stepMs, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await check()) return;
        if (Date.now() > deadline) throw new Error("timed out advancing the clock");
        clock.advance(stepMs);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },

    outputText(commandId, kind) {
      const rows = journal.queryAll<{ kind: string; data: Uint8Array | null }>(
        `SELECT kind, data FROM command_output WHERE command_id = ? ORDER BY sequence`,
        commandId,
      );
      return rows
        .filter((row) => (kind === undefined ? row.kind === "stdout" || row.kind === "stderr" : row.kind === kind))
        .map((row) => Buffer.from(row.data ?? new Uint8Array(0)).toString("utf8"))
        .join("");
    },

    async dispose(): Promise<void> {
      // Kill first, then close: a looping fixture must never outlive its test.
      backend.reapAll();
      commands.close();
      journal.close();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };

  return harness;
}

/** A shell fixture that ignores SIGTERM, for §9.4's SIGKILL path. */
export const SIGTERM_IGNORING = [
  "/bin/sh",
  "-c",
  'trap "" TERM; echo ready; while true; do sleep 0.05; done',
];

/** A shell fixture that loops until signalled. */
export const BUSY_LOOP = [
  "/bin/sh",
  "-c",
  'echo looping; while true; do sleep 0.05; done',
];

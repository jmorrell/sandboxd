/**
 * The backend-neutral contract suite — recovery subset. SPEC.md §8.4's six
 * ordered passes, driven by the §5 `FaultInjector` and `Clock` seams.
 *
 * Every crash scenario follows the same honest shape: arm a labeled crash
 * point inside the §8.3 envelope, let the operation die there, then *restart*
 * — close the journal, re-open it at the same state root, re-attach the
 * backend to its durable state (§3 F1: guests die with the daemon, disks do
 * not) — and reconcile.
 *
 * A few scenarios reconcile against the *live* backend instead of restarting.
 * That is deliberate: §8.4 pass 3 branches on a machine that probes `running`,
 * which on the local backend can only happen when the daemon did not actually
 * die (F1), and those branches must still be covered.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { CancelCause, CommandReasonCode, CommandState } from "@sandboxd/protocol";
import {
  InjectedCrashError,
  OPERATION_CRASH_POINTS,
  crashLabel,
} from "@sandboxd/daemon";

import type { BackendFixture, LifecycleHarness } from "../../packages/daemon/test/lifecycle-harness.js";
import {
  CONTRACT_BACKENDS,
  OWNER,
  createLifecycleHarness,
  createRequest,
} from "../../packages/daemon/test/lifecycle-harness.js";

const CASES = CONTRACT_BACKENDS.map((fixture) => [fixture.name, fixture] as const);

describe.each(CASES)("recovery contract [%s]", (_name, fixture: BackendFixture) => {
  let h: LifecycleHarness;

  afterEach(() => {
    h.dispose();
  });

  function harness(options: Parameters<typeof createLifecycleHarness>[0] = {}): LifecycleHarness {
    h = createLifecycleHarness({ backendFixture: fixture, ...options });
    return h;
  }

  /** Model the daemon restart of §3 F1 and hand back the fresh harness. */
  function restart(): LifecycleHarness {
    h = h.restart();
    return h;
  }

  function sandboxState(sessionId: string): string | undefined {
    return h.journal.queryOne<{ state: string }>(
      `SELECT state FROM sandboxes WHERE session_id = ?`,
      sessionId,
    )?.state;
  }

  function machineNameOf(sessionId: string): string {
    return (
      h.journal.queryOne<{ machine_name: string }>(
        `SELECT machine_name FROM sandboxes WHERE session_id = ?`,
        sessionId,
      )?.machine_name ?? ""
    );
  }

  function operationState(operationId: string): string | undefined {
    return h.journal.queryOne<{ state: string }>(
      `SELECT state FROM operations WHERE owner_id = ? AND operation_id = ?`,
      OWNER,
      operationId,
    )?.state;
  }

  function onlySessionId(): string {
    return (
      h.journal.queryOne<{ session_id: string }>(`SELECT session_id FROM sandboxes LIMIT 1`)
        ?.session_id ?? ""
    );
  }

  async function crashDuring(work: Promise<unknown>): Promise<void> {
    await expect(work).rejects.toBeInstanceOf(InjectedCrashError);
  }

  // ----------------------------------------------------------------------
  // Pass 3 — creating
  // ----------------------------------------------------------------------

  it("pass 3 `creating` with no machine → failed, port released, nothing leaked", async () => {
    harness();
    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "create"));
    await crashDuring(
      h.service.create(OWNER, createRequest("op-create", { exposePorts: [{ guest: 8787 }] })),
    );

    const sessionId = onlySessionId();
    expect(sandboxState(sessionId)).toBe("creating");
    expect(operationState("op-create")).toBe("running");

    restart();
    const report = await h.reconcile();

    expect(report.transitional.createFailed).toBe(1);
    expect(sandboxState(sessionId)).toBe("failed");
    expect(operationState("op-create")).toBe("failed");
    expect(
      h.journal.queryOne<{ port: number | null }>(
        `SELECT preview_host_port AS port FROM sandboxes WHERE session_id = ?`,
        sessionId,
      )?.port,
    ).toBeNull();
    // "Never leak a machine."
    expect(await h.backend.listMachines()).toEqual([]);
    expect(await h.backend.listDisks()).toEqual([]);
  });

  it("pass 3 `creating` with a machine present → ready, then reconnected", async () => {
    harness();
    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterEffect, "create"));
    await crashDuring(h.service.create(OWNER, createRequest("op-create")));

    const sessionId = onlySessionId();
    expect(sandboxState(sessionId)).toBe("creating");

    restart();
    const machineName = machineNameOf(sessionId);
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");

    const report = await h.reconcile();

    expect(report.transitional.created).toBe(1);
    expect(sandboxState(sessionId)).toBe("ready");
    expect(operationState("op-create")).toBe("succeeded");
    // Pass 5 reconnected it.
    expect(report.reconnect.reconnected).toBe(1);
    expect(await h.backend.probeMachine(machineName)).toBe("running");
  });

  // ----------------------------------------------------------------------
  // Pass 3 — starting / stopping
  // ----------------------------------------------------------------------

  it("pass 3 `starting` that never started → remains stopped", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await h.service.stop({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });

    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "start"));
    await crashDuring(
      h.service.start({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-start",
        fencingGeneration: 1,
      }),
    );
    expect(sandboxState(created.sessionId)).toBe("starting");

    restart();
    const report = await h.reconcile();

    expect(report.transitional.startAbandoned).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("stopped");
    expect(operationState("op-start")).toBe("failed");
  });

  it("pass 3 `starting` whose machine is running → ready", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await h.service.stop({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });

    // Crash after the effect: connect already restarted the guest (F1), so the
    // machine really is running. Reconcile against the live backend.
    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterEffect, "start"));
    await crashDuring(
      h.service.start({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-start",
        fencingGeneration: 1,
      }),
    );

    const report = await h.reconcile();
    expect(report.transitional.started).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("ready");
    expect(operationState("op-start")).toBe("succeeded");
  });

  it("pass 3 `stopping` whose machine is still running → retry stop", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName = machineNameOf(created.sessionId);

    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "stop"));
    await crashDuring(
      h.service.stop({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-stop",
        fencingGeneration: 1,
      }),
    );
    expect(sandboxState(created.sessionId)).toBe("stopping");
    expect(await h.backend.probeMachine(machineName)).toBe("running");

    const report = await h.reconcile();

    expect(report.transitional.stopped).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("stopped");
    expect(operationState("op-stop")).toBe("succeeded");
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");
  });

  it("pass 3 `stopping` whose machine already stopped → stopped", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));

    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterEffect, "stop"));
    await crashDuring(
      h.service.stop({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-stop",
        fencingGeneration: 1,
      }),
    );

    restart();
    const report = await h.reconcile();
    expect(report.transitional.stopped).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("stopped");
    expect(operationState("op-stop")).toBe("succeeded");
  });

  // ----------------------------------------------------------------------
  // Pass 3 — importing / checkpointing
  // ----------------------------------------------------------------------

  const transferStates: ReadonlyArray<[state: string, kind: string, operationId: string]> = [
    ["importing", "put-workspace", "op-import"],
    ["checkpointing", "checkpoint-workspace", "op-checkpoint"],
  ];

  it.each(transferStates)(
    "pass 3 `%s` → operation outcome-unknown and the base state",
    async (state, kind, operationId) => {
      harness();
      const created = await h.service.create(OWNER, createRequest("op-create"));

      // No workspace/checkpoint operations exist before step 6, so the
      // transitional state and its held operation are fabricated directly.
      h.journal.withTx((db) => {
        db.prepare(`UPDATE sandboxes SET state = ? WHERE session_id = ?`).run(
          state,
          created.sessionId,
        );
        db.prepare(
          `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                                   fencing_generation, state, result_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 1, 'running', NULL, 0, 0)`,
        ).run(OWNER, operationId, kind, created.sessionId, "a".repeat(64));
      });

      // Reconcile against the live backend: the machine is running, so the
      // base state is `ready` (§8.4: "returns to its base state").
      const report = await h.reconcile();

      expect(report.transitional.transfersUnknown).toBe(1);
      expect(sandboxState(created.sessionId)).toBe("ready");
      expect(operationState(operationId)).toBe("outcome-unknown");
    },
  );

  it("pass 3 `importing` after a real restart falls back to stopped", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.journal.withTx((db) => {
      db.prepare(`UPDATE sandboxes SET state = 'importing' WHERE session_id = ?`).run(
        created.sessionId,
      );
      db.prepare(
        `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                                 fencing_generation, state, result_json, created_at, updated_at)
              VALUES (?, 'op-import', 'put-workspace', ?, ?, 1, 'running', NULL, 0, 0)`,
      ).run(OWNER, created.sessionId, "a".repeat(64));
    });

    restart();
    await h.reconcile();
    // F1/F2: nothing survives the restart, so the base state is `stopped`.
    expect(sandboxState(created.sessionId)).toBe("stopped");
    expect(operationState("op-import")).toBe("outcome-unknown");
  });

  // ----------------------------------------------------------------------
  // Pass 3 — destroying
  // ----------------------------------------------------------------------

  it("pass 3 `destroying` re-runs the destroy (idempotent)", async () => {
    harness();
    const created = await h.service.create(
      OWNER,
      createRequest("op-create", { exposePorts: [{ guest: 8787 }] }),
    );

    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "destroy"));
    await crashDuring(
      h.service.destroy({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-destroy",
        fencingGeneration: 1,
        discardWorkspace: true,
      }),
    );
    expect(sandboxState(created.sessionId)).toBe("destroying");

    restart();
    const report = await h.reconcile();

    expect(report.transitional.destroyed).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("destroyed");
    expect(operationState("op-destroy")).toBe("succeeded");
    expect(await h.backend.listMachines()).toEqual([]);
    expect(await h.backend.listDisks()).toEqual([]);
    expect(report.gc.portsReleased).toBeGreaterThanOrEqual(0);
  });

  // ----------------------------------------------------------------------
  // Pass 4 — expiry before reconnect
  // ----------------------------------------------------------------------

  it("pass 4 destroys an overdue sandbox without reconnecting it [R2-9]", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName = machineNameOf(created.sessionId);

    h.clock.advance((h.config.ttlSecondsDefault + 1) * 1000);
    restart();
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");

    const report = await h.reconcile();

    expect(report.expired).toBe(1);
    // Never reconnected: the row left `ready` before pass 5 ran.
    expect(report.reconnect.reconnected).toBe(0);
    expect(sandboxState(created.sessionId)).toBe("destroyed");
    expect(await h.backend.listMachines()).toEqual([]);
  });

  it("pass 4 leaves a sandbox inside its TTL alone", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    restart();
    const report = await h.reconcile();
    expect(report.expired).toBe(0);
    expect(sandboxState(created.sessionId)).toBe("ready");
  });

  // ----------------------------------------------------------------------
  // Pass 5 — reconnect
  // ----------------------------------------------------------------------

  it("pass 5 marks a sandbox failed when its machine cannot be reconnected", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const machineName = machineNameOf(created.sessionId);

    restart();
    // Delete the machine behind the daemon's back.
    await h.backend.machineHandle(machineName).deleteMachine();

    const report = await h.reconcile();

    expect(report.reconnect.failed).toBe(1);
    expect(sandboxState(created.sessionId)).toBe("failed");
    expect(
      h.journal.queryOne<{ code: string | null }>(
        `SELECT last_error_code AS code FROM sandboxes WHERE session_id = ?`,
        created.sessionId,
      )?.code,
    ).toBe("backend-failure");
  });

  it("pass 5 leaves stopped rows stopped", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await h.service.stop({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-stop",
      fencingGeneration: 1,
    });

    restart();
    const machineName = machineNameOf(created.sessionId);
    await h.reconcile();

    expect(sandboxState(created.sessionId)).toBe("stopped");
    expect(await h.backend.probeMachine(machineName)).toBe("stopped");
  });

  // ----------------------------------------------------------------------
  // Pass 2 — command terminalization
  // ----------------------------------------------------------------------

  interface CommandFixture {
    readonly label: string;
    readonly state: CommandState;
    readonly cancelCause: CancelCause | null;
    readonly startedAt: number | null;
    readonly expectedState: CommandState;
    readonly expectedReason: CommandReasonCode;
    readonly expectedOperation: "succeeded" | "outcome-unknown";
  }

  const commandFixtures: readonly CommandFixture[] = [
    {
      label: "running command after a restart",
      state: "running",
      cancelCause: null,
      startedAt: 5,
      expectedState: "interrupted",
      expectedReason: "daemon-restart",
      expectedOperation: "succeeded",
    },
    {
      label: "accepted command that never handshook",
      state: "accepted",
      cancelCause: null,
      startedAt: null,
      expectedState: "interrupted",
      expectedReason: "daemon-restart",
      expectedOperation: "outcome-unknown",
    },
    {
      label: "cancel_requested by the user",
      state: "cancel_requested",
      cancelCause: "user",
      startedAt: 5,
      expectedState: "canceled",
      expectedReason: "canceled",
      expectedOperation: "succeeded",
    },
    {
      label: "cancel_requested by a timeout",
      state: "cancel_requested",
      cancelCause: "timeout",
      startedAt: 5,
      expectedState: "timeout",
      expectedReason: "timeout",
      expectedOperation: "succeeded",
    },
    {
      label: "cancel_requested by a stop",
      state: "cancel_requested",
      cancelCause: "stop",
      startedAt: 5,
      // §9.4: "commands whose streams end without exit events become
      // `interrupted` (`guest-stop`)".
      expectedState: "interrupted",
      expectedReason: "guest-stop",
      expectedOperation: "succeeded",
    },
    {
      label: "cancel_requested by a destroy",
      state: "cancel_requested",
      cancelCause: "destroy",
      startedAt: 5,
      expectedState: "canceled",
      expectedReason: "canceled",
      expectedOperation: "succeeded",
    },
  ];

  it.each(commandFixtures.map((f) => [f.label, f] as const))(
    "pass 2 terminalizes a %s",
    async (_label, fixtureCase: CommandFixture) => {
      harness();
      const created = await h.service.create(OWNER, createRequest("op-create"));
      const commandId = "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa";

      h.journal.withTx((db) => {
        db.prepare(
          `INSERT INTO commands (command_id, session_id, operation_id, argv_json, cwd,
                                 env_names_json, timeout_seconds, state, cancel_cause,
                                 exit_code, reason_code, next_sequence, spool_bytes,
                                 earliest_retained_sequence, created_at, started_at, ended_at)
                VALUES (?, ?, 'op-exec', '["true"]', '/workspace', '[]', 60, ?, ?, NULL, NULL,
                        7, 0, 1, 1, ?, NULL)`,
        ).run(
          commandId,
          created.sessionId,
          fixtureCase.state,
          fixtureCase.cancelCause,
          fixtureCase.startedAt,
        );
        db.prepare(
          `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                                   fencing_generation, state, result_json, created_at, updated_at)
                VALUES (?, 'op-exec', 'exec', ?, ?, 1, 'running', NULL, 0, 0)`,
        ).run(OWNER, created.sessionId, "a".repeat(64));
      });

      restart();
      const report = await h.reconcile();

      expect(report.commands.terminalized).toBe(1);

      const command = h.journal.queryOne<{
        state: string;
        reason_code: string;
        ended_at: number;
        next_sequence: number;
      }>(`SELECT state, reason_code, ended_at, next_sequence FROM commands WHERE command_id = ?`, commandId);
      expect(command?.state).toBe(fixtureCase.expectedState);
      expect(command?.reason_code).toBe(fixtureCase.expectedReason);
      expect(command?.ended_at).not.toBeNull();
      // The terminal event consumed the sequence the command was holding.
      expect(command?.next_sequence).toBe(8);

      // §8.4 pass 2 / §9.3 [R2-8]: the terminal error event row lands in the
      // same transaction, at `next_sequence`.
      const event = h.journal.queryOne<{ kind: string; data: Uint8Array }>(
        `SELECT kind, data FROM command_output WHERE command_id = ? AND sequence = 7`,
        commandId,
      );
      expect(event?.kind).toBe("error");
      expect(JSON.parse(Buffer.from(event!.data).toString("utf8"))).toEqual({
        reasonCode: fixtureCase.expectedReason,
      });

      expect(operationState("op-exec")).toBe(fixtureCase.expectedOperation);
    },
  );

  // ----------------------------------------------------------------------
  // Pass 1 — checkpoint integrity
  // ----------------------------------------------------------------------

  it("pass 1 adopts a staging checkpoint whose file digest-verifies", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const { createHash } = await import("node:crypto");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const payload = Buffer.from("checkpoint contents");
    const digest = createHash("sha256").update(payload).digest("hex");
    const checkpointId = "chk_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const dir = join(h.stateRoot, "checkpoints", created.sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${checkpointId}.tar.gz`), payload);

    h.journal.run(
      `INSERT INTO checkpoints (checkpoint_id, session_id, operation_id, content_digest,
                                size_bytes, state, created_at, retained_until)
            VALUES (?, ?, 'op-chk', ?, ?, 'staging', 0, NULL)`,
      checkpointId,
      created.sessionId,
      digest,
      payload.byteLength,
    );

    restart();
    const report = await h.reconcile();

    expect(report.integrity.checkpointsAdopted).toBe(1);
    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM checkpoints WHERE checkpoint_id = ?`,
        checkpointId,
      )?.state,
    ).toBe("committed");
  });

  it("pass 1 abandons a staging checkpoint with a mismatched file and deletes its .tmp", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const checkpointId = "chk_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const dir = join(h.stateRoot, "checkpoints", created.sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${checkpointId}.tar.gz`), "wrong contents");
    const tempPath = join(dir, `${checkpointId}.tar.gz.tmp`);
    writeFileSync(tempPath, "partial");

    h.journal.run(
      `INSERT INTO checkpoints (checkpoint_id, session_id, operation_id, content_digest,
                                size_bytes, state, created_at, retained_until)
            VALUES (?, ?, 'op-chk', ?, NULL, 'staging', 0, NULL)`,
      checkpointId,
      created.sessionId,
      "f".repeat(64),
    );

    restart();
    const report = await h.reconcile();

    expect(report.integrity.checkpointsAbandoned).toBe(1);
    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM checkpoints WHERE checkpoint_id = ?`,
        checkpointId,
      )?.state,
    ).toBe("failed");
    expect(existsSync(tempPath)).toBe(false);
  });

  // ----------------------------------------------------------------------
  // Pass 6 — GC
  // ----------------------------------------------------------------------

  it("pass 6 deletes machines still present for failed rows, journaled mark → finalize", async () => {
    harness();
    const created = await h.service.create(
      OWNER,
      createRequest("op-create", { exposePorts: [{ guest: 8787 }] }),
    );
    const machineName = machineNameOf(created.sessionId);

    // A row that reached `failed` while its machine survived.
    h.journal.run(`UPDATE sandboxes SET state = 'failed' WHERE session_id = ?`, created.sessionId);

    restart();
    const report = await h.reconcile();

    expect(report.gc.machinesDeleted).toBe(1);
    expect(report.gc.portsReleased).toBe(1);
    expect(await h.backend.listMachines()).toEqual([]);
    expect(await h.backend.listDisks()).toEqual([]);

    const kinds = h.journal
      .queryAll<{ kind: string }>(
        `SELECT kind FROM events WHERE session_id = ? ORDER BY seq`,
        created.sessionId,
      )
      .map((row) => row.kind);
    expect(kinds).toContain("machine-delete-marked");
    expect(kinds).toContain("machine-delete-finalized");
  });

  it("pass 6 revokes expired sturdy refs (§8.6)", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const now = h.clock.now();
    h.journal.run(
      `INSERT INTO sturdy_refs (ref_hash, kind, session_id, command_id, owner_id, policy_json,
                                fencing_generation, created_at, expires_at, revoked_at)
            VALUES ('hash-expired', 'session', ?, NULL, ?, '["inspect"]', 1, 0, ?, NULL),
                   ('hash-live', 'session', ?, NULL, ?, '["inspect"]', 1, 0, ?, NULL)`,
      created.sessionId,
      OWNER,
      now - 1,
      created.sessionId,
      OWNER,
      now + 3_600_000,
    );

    const report = await h.reconcile();

    expect(report.gc.refsRevoked).toBe(1);
    expect(
      h.journal.queryOne<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM sturdy_refs WHERE ref_hash = 'hash-expired'`,
      )?.revoked_at,
    ).not.toBeNull();
    expect(
      h.journal.queryOne<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM sturdy_refs WHERE ref_hash = 'hash-live'`,
      )?.revoked_at,
    ).toBeNull();
  });

  it("pass 6 prunes a destroyed sandbox past retention and archives its operations (§13)", async () => {
    harness({ retentionDays: 7, ledgerRetentionDays: 90 });
    const created = await h.service.create(OWNER, createRequest("op-create"));
    await h.service.destroy({
      ownerId: OWNER,
      sessionId: created.sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
      discardWorkspace: true,
    });

    // Not yet due.
    let report = await h.reconcile();
    expect(report.gc.sandboxesPruned).toBe(0);
    expect(sandboxState(created.sessionId)).toBe("destroyed");

    h.clock.advance(8 * 86_400_000);
    report = await h.reconcile();

    expect(report.gc.sandboxesPruned).toBe(1);
    expect(sandboxState(created.sessionId)).toBeUndefined();
    // §8.2 [rev-6]: the compact ledger row outlives the artifacts.
    expect(report.gc.operationsArchived).toBeGreaterThanOrEqual(1);
    expect(
      h.journal.queryOne<{ terminal_outcome: string }>(
        `SELECT terminal_outcome FROM operation_ledger WHERE operation_id = 'op-destroy'`,
      )?.terminal_outcome,
    ).toBe("succeeded");
  });

  it("pass 6 deletes checkpoints past their retained_until, mark → unlink → finalize", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const checkpointId = "chk_cccccccccccccccccccccccccc";
    const dir = join(h.stateRoot, "checkpoints", created.sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${checkpointId}.tar.gz`);
    writeFileSync(file, "archive");

    h.journal.run(
      `INSERT INTO checkpoints (checkpoint_id, session_id, operation_id, content_digest,
                                size_bytes, state, created_at, retained_until)
            VALUES (?, ?, 'op-chk', ?, 7, 'committed', 0, ?)`,
      checkpointId,
      created.sessionId,
      "a".repeat(64),
      h.clock.now() - 1,
    );

    const report = await h.reconcile();

    expect(report.gc.checkpointsDeleted).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(
      h.journal.queryOne<{ state: string }>(
        `SELECT state FROM checkpoints WHERE checkpoint_id = ?`,
        checkpointId,
      )?.state,
    ).toBe("deleted");
  });

  // ----------------------------------------------------------------------
  // Whole-pass properties
  // ----------------------------------------------------------------------

  it("is idempotent: reconciling twice changes nothing the second time", async () => {
    harness();
    const created = await h.service.create(OWNER, createRequest("op-create"));
    h.faults.armCrash(crashLabel(OPERATION_CRASH_POINTS.afterAdmit, "destroy"));
    await crashDuring(
      h.service.destroy({
        ownerId: OWNER,
        sessionId: created.sessionId,
        operationId: "op-destroy",
        fencingGeneration: 1,
        discardWorkspace: true,
      }),
    );

    restart();
    const first = await h.reconcile();
    expect(first.transitional.destroyed).toBe(1);

    const second = await h.reconcile();
    expect(second.transitional.destroyed).toBe(0);
    expect(second.commands.terminalized).toBe(0);
    expect(sandboxState(created.sessionId)).toBe("destroyed");
  });

  it("journals the recovery run itself (§13.1)", async () => {
    harness();
    restart();
    await h.reconcile();
    const kinds = h.journal
      .queryAll<{ kind: string }>(`SELECT kind FROM events WHERE session_id IS NULL ORDER BY seq`)
      .map((row) => row.kind);
    expect(kinds).toContain("recovery-started");
    expect(kinds).toContain("recovery-completed");
  });
});

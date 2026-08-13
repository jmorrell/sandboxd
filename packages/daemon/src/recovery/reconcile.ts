
/**
 * Startup reconciliation and idempotent retention cleanup. Before RPC becomes
 * reachable it checks durable files, terminalizes interrupted commands,
 * repairs transitional resources, expires overdue sandboxes, reconnects live
 * machines and garbage-collects retained artifacts.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type { CommandReasonCode, CommandState, SandboxState } from "@sandboxd/protocol";

import type { SandboxBackend } from "../backend/types.js";
import { checkpointSessionDir, checkpointTempPath, checkpointsRoot } from "../checkpoints/paths.js";
import { repairWorkspaceGeneration } from "../workspaces/service.js";
import type { Clock } from "../clock.js";
import type { DaemonConfig } from "../config.js";
import { DeadlineExceededError, withDeadline } from "../deadline.js";
import { isSandboxdException } from "../errors.js";
import type { FaultInjector } from "../faults.js";
import { NoopFaultInjector } from "../faults.js";
import type { Journal } from "../journal/db.js";
import type { JsonObject } from "../json.js";
import { appendEvent } from "../journal/events.js";
import { DAY_MS, pruneOperations } from "../operations/ledger.js";
import { revokeExpiredRefs, revokeSessionRefs } from "../refs/sturdy-refs.js";
import type { SandboxRow } from "../sandboxes/rows.js";
import { TRANSITIONAL_SANDBOX_STATES } from "../sandboxes/state-machine.js";
import {
  SANDBOXD_ATTRIBUTES,
  recordRecovery,
  recordRetention,
  withWideSpan,
} from "../telemetry/index.js";

// --------------------------------------------------------------------------
// Report
// --------------------------------------------------------------------------

export interface ReconcileReport {
  integrity: {
    checkpointsAdopted: number;
    checkpointsAbandoned: number;
    tempFilesDeleted: number;
  };
  commands: {
    terminalized: number;
    operationsSucceeded: number;
    operationsUnknown: number;
  };
  transitional: {
    created: number;
    createFailed: number;
    started: number;
    startAbandoned: number;
    stopped: number;
    stopAbandoned: number;
    transfersUnknown: number;
    destroyed: number;
    destroyParked: number;
  };
  expired: number;
  reconnect: { reconnected: number; failed: number };
  gc: {
    portsReleased: number;
    machinesDeleted: number;
    machinesUndeletable: number;
    refsRevoked: number;
    checkpointsDeleted: number;
    sandboxesPruned: number;
    commandsPruned: number;
    operationsArchived: number;
    ledgerPruned: number;
    checkpointBytesDeleted: number;
    spoolBytesPruned: number;
    reclaimedBytes: number;
  };
}

function emptyReport(): ReconcileReport {
  return {
    integrity: { checkpointsAdopted: 0, checkpointsAbandoned: 0, tempFilesDeleted: 0 },
    commands: { terminalized: 0, operationsSucceeded: 0, operationsUnknown: 0 },
    transitional: {
      created: 0,
      createFailed: 0,
      started: 0,
      startAbandoned: 0,
      stopped: 0,
      stopAbandoned: 0,
      transfersUnknown: 0,
      destroyed: 0,
      destroyParked: 0,
    },
    expired: 0,
    reconnect: { reconnected: 0, failed: 0 },
    gc: {
      portsReleased: 0,
      machinesDeleted: 0,
      machinesUndeletable: 0,
      refsRevoked: 0,
      checkpointsDeleted: 0,
      sandboxesPruned: 0,
      commandsPruned: 0,
      operationsArchived: 0,
      ledgerPruned: 0,
      checkpointBytesDeleted: 0,
      spoolBytesPruned: 0,
      reclaimedBytes: 0,
    },
  };
}

// --------------------------------------------------------------------------
// Row shapes
// --------------------------------------------------------------------------

interface CheckpointRow {
  readonly checkpoint_id: string;
  readonly session_id: string;
  readonly operation_id: string;
  readonly content_digest: string | null;
  readonly size_bytes: number | null;
  readonly state: string;
  readonly created_at: number;
  readonly retained_until: number | null;
}

interface CommandRow {
  readonly command_id: string;
  readonly session_id: string;
  readonly operation_id: string;
  readonly state: CommandState;
  readonly cancel_cause: string | null;
  readonly next_sequence: number;
  readonly started_at: number | null;
}

const CANCEL_CAUSE_TERMINAL: Readonly<
  Record<string, { state: CommandState; reason: CommandReasonCode }>
> = Object.freeze({
  user: { state: "canceled", reason: "canceled" },
  destroy: { state: "canceled", reason: "canceled" },
  timeout: { state: "timeout", reason: "timeout" },
  stop: { state: "interrupted", reason: "guest-stop" },
});

function terminalEventPayload(reasonCode: CommandReasonCode): Uint8Array {
  return Buffer.from(JSON.stringify({ reasonCode }), "utf8");
}

/** Which operation kinds a transitional sandbox state can be holding. */
const HOLDING_KINDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  creating: ["create"],
  starting: ["start"],
  stopping: ["stop"],
  importing: ["put-workspace", "restore-checkpoint"],
  checkpointing: ["checkpoint-workspace"],
  destroying: ["destroy"],
});

// --------------------------------------------------------------------------
// Reconciler
// --------------------------------------------------------------------------

export interface ReconcileDeps {
  readonly journal: Journal;
  readonly backend: SandboxBackend;
  readonly clock: Clock;
  readonly config: DaemonConfig;
  readonly faults?: FaultInjector;
}

export const RECOVERY_CRASH_POINTS = {
  pass1: "recovery.pass-1-integrity",
  pass2: "recovery.pass-2-commands",
  pass3: "recovery.pass-3-transitional",
  pass4: "recovery.pass-4-expiry",
  pass5: "recovery.pass-5-reconnect",
  pass6: "recovery.pass-6-gc",
} as const;

export class Reconciler {
  readonly #journal: Journal;
  readonly #backend: SandboxBackend;
  readonly #clock: Clock;
  readonly #config: DaemonConfig;
  readonly #faults: FaultInjector;

  constructor(deps: ReconcileDeps) {
    this.#journal = deps.journal;
    this.#backend = deps.backend;
    this.#clock = deps.clock;
    this.#config = deps.config;
    this.#faults = deps.faults ?? NoopFaultInjector;
  }

  async run(): Promise<ReconcileReport> {
    const startedAt = performance.now();
    return withWideSpan("sandboxd.recovery", {
      attributes: {
        [SANDBOXD_ATTRIBUTES.backendName]: this.#backend.id,
        [SANDBOXD_ATTRIBUTES.backendVersion]: this.#backend.version,
      },
    }, async (span) => {
      const report = emptyReport();
      let phase = "integrity";
      this.#journal.withTx((db) => {
        appendEvent(db, { sessionId: null, kind: "recovery-started", now: this.#clock.now() });
      });

      try {
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass1);
        this.#passIntegrity(report);

        phase = "commands";
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass2);
        this.#passCommands(report);

        phase = "transitional";
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass3);
        await this.#passTransitional(report);

        phase = "expiry";
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass4);
        await this.#passExpiry(report);

        phase = "reconnect";
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass5);
        await this.#passReconnect(report);

        phase = "gc";
        this.#faults.crashPoint(RECOVERY_CRASH_POINTS.pass6);
        await this.#passGc(report);

        this.#journal.withTx((db) => {
          appendEvent(db, {
            sessionId: null,
            kind: "recovery-completed",
            detail: {
              checkpointsAdopted: report.integrity.checkpointsAdopted,
              commandsTerminalized: report.commands.terminalized,
              expired: report.expired,
              machinesDeleted: report.gc.machinesDeleted,
            },
            now: this.#clock.now(),
          });
        });

        span.setAttributes({
          ...recoveryAttributes(report),
          [SANDBOXD_ATTRIBUTES.recoveryOutcome]: "succeeded",
        });
        recordRecovery("succeeded", performance.now() - startedAt);
        return report;
      } catch (error) {
        span.setAttributes({
          ...recoveryAttributes(report),
          [SANDBOXD_ATTRIBUTES.recoveryFailurePhase]: phase,
          [SANDBOXD_ATTRIBUTES.recoveryOutcome]: "failed",
        });
        if (isSandboxdException(error)) {
          span.setAttributes({
            [SANDBOXD_ATTRIBUTES.errorCode]: error.wire.code,
            [SANDBOXD_ATTRIBUTES.errorRetryable]: error.wire.retryable,
          });
          if (error.internalReason !== undefined) {
            span.setAttribute(SANDBOXD_ATTRIBUTES.errorReason, error.internalReason);
          }
        }
        recordRecovery("failed", performance.now() - startedAt, phase);
        throw error;
      }
    });
  }

  async garbageCollect(): Promise<ReconcileReport["gc"]> {
    const report = emptyReport();
    await this.#passGc(report);
    return report.gc;
  }


  #passIntegrity(report: ReconcileReport): void {
    // "journal readable"
    const check = this.#journal.pragma("quick_check");
    if (String(check).toLowerCase() !== "ok") {
      throw new Error("journal failed quick_check");
    }

    const stateRoot = this.#journal.stateRoot;
    const staging = this.#journal.queryAll<CheckpointRow>(
      `SELECT * FROM checkpoints WHERE state = 'staging' ORDER BY created_at`,
    );

    for (const row of staging) {
      const verdict = stateRoot === null ? false : this.#verifyCheckpointFile(stateRoot, row);
      const now = this.#clock.now();
      this.#journal.withTx((db) => {
        if (verdict) {
          db.prepare(`UPDATE checkpoints SET state = 'committed' WHERE checkpoint_id = ?`).run(
            row.checkpoint_id,
          );
          appendEvent(db, {
            sessionId: row.session_id,
            kind: "checkpoint-adopted",
            detail: { checkpointId: row.checkpoint_id },
            now,
          });
        } else {
          db.prepare(`UPDATE checkpoints SET state = 'failed' WHERE checkpoint_id = ?`).run(
            row.checkpoint_id,
          );
          appendEvent(db, {
            sessionId: row.session_id,
            kind: "checkpoint-abandoned",
            detail: { checkpointId: row.checkpoint_id },
            now,
          });
        }
      });
      if (verdict) report.integrity.checkpointsAdopted += 1;
      else {
        report.integrity.checkpointsAbandoned += 1;
        if (stateRoot !== null) {
          // "their `.tmp` files deleted"
          const temp = checkpointTempPath(stateRoot, row.session_id, row.checkpoint_id);
          if (existsSync(temp)) {
            rmSync(temp, { force: true });
            report.integrity.tempFilesDeleted += 1;
          }
        }
      }
    }

    if (stateRoot !== null) {
      report.integrity.tempFilesDeleted += this.#sweepOrphanTempFiles(stateRoot);
    }
  }

  #verifyCheckpointFile(stateRoot: string, row: CheckpointRow): boolean {
    if (row.content_digest === null) return false;
    const file = join(
      checkpointSessionDir(stateRoot, row.session_id),
      `${row.checkpoint_id}.tar.gz`,
    );
    if (!existsSync(file)) return false;
    const stats = statSync(file);
    if (row.size_bytes !== null && stats.size !== row.size_bytes) return false;
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    return digest === row.content_digest;
  }

  #sweepOrphanTempFiles(stateRoot: string): number {
    const root = checkpointsRoot(stateRoot);
    if (!existsSync(root)) return 0;
    let deleted = 0;
    for (const sessionDir of readdirSync(root, { withFileTypes: true })) {
      if (!sessionDir.isDirectory()) continue;
      const dir = join(root, sessionDir.name);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
        const checkpointId = entry.name.slice(0, entry.name.indexOf("."));
        const stillStaging = this.#journal.queryOne(
          `SELECT 1 AS hit FROM checkpoints WHERE checkpoint_id = ? AND state = 'staging'`,
          checkpointId,
        );
        if (stillStaging !== undefined) continue;
        rmSync(join(dir, entry.name), { force: true });
        deleted += 1;
      }
    }
    return deleted;
  }


  #passCommands(report: ReconcileReport): void {
    const rows = this.#journal.queryAll<CommandRow>(
      `SELECT * FROM commands
        WHERE state IN ('accepted', 'running', 'cancel_requested')
        ORDER BY created_at`,
    );

    for (const row of rows) {
      const mapped =
        row.state === "cancel_requested" && row.cancel_cause !== null
          ? CANCEL_CAUSE_TERMINAL[row.cancel_cause]
          : undefined;
      const terminal: { state: CommandState; reason: CommandReasonCode } = mapped ?? {
        state: "interrupted",
        reason: "daemon-restart",
      };
      const launchWasDurable = row.started_at !== null;
      const now = this.#clock.now();

      this.#journal.withTx((db) => {
        db.prepare(
          `UPDATE commands
              SET state = ?, reason_code = ?, ended_at = ?, next_sequence = next_sequence + 1
            WHERE command_id = ?`,
        ).run(terminal.state, terminal.reason, now, row.command_id);

        db.prepare(
          `INSERT INTO command_output (command_id, sequence, kind, data, created_at)
                VALUES (?, ?, 'error', ?, ?)`,
        ).run(row.command_id, row.next_sequence, terminalEventPayload(terminal.reason), now);

        // "the held operation → `succeeded` if launch was durable, else
        // `outcome-unknown`".
        const owner = db
          .prepare(`SELECT owner_id FROM sandboxes WHERE session_id = ?`)
          .get(row.session_id) as { owner_id: string } | undefined;
        if (owner !== undefined) {
          const operation = db
            .prepare(
              `SELECT state FROM operations WHERE owner_id = ? AND operation_id = ?`,
            )
            .get(owner.owner_id, row.operation_id) as { state: string } | undefined;
          if (operation !== undefined && (operation.state === "accepted" || operation.state === "running")) {
            db.prepare(
              `UPDATE operations SET state = ?, result_json = ?, updated_at = ?
                WHERE owner_id = ? AND operation_id = ?`,
            ).run(
              launchWasDurable ? "succeeded" : "outcome-unknown",
              launchWasDurable
                ? JSON.stringify({ commandId: row.command_id })
                : JSON.stringify({
                    code: "outcome-unknown",
                    internalReason: "launch-not-durable",
                  }),
              now,
              owner.owner_id,
              row.operation_id,
            );
            if (launchWasDurable) report.commands.operationsSucceeded += 1;
            else report.commands.operationsUnknown += 1;
          }
        }

        appendEvent(db, {
          sessionId: row.session_id,
          kind: "command-terminalized",
          detail: {
            commandId: row.command_id,
            state: terminal.state,
            reasonCode: terminal.reason,
          },
          now,
        });
      });

      report.commands.terminalized += 1;
    }
  }


  async #passTransitional(report: ReconcileReport): Promise<void> {
    const placeholders = TRANSITIONAL_SANDBOX_STATES.map(() => "?").join(", ");
    const rows = this.#journal.queryAll<SandboxRow>(
      `SELECT * FROM sandboxes WHERE state IN (${placeholders}) ORDER BY created_at`,
      ...TRANSITIONAL_SANDBOX_STATES,
    );

    for (const row of rows) {
      switch (row.state) {
        case "creating":
          await this.#repairCreating(row, report);
          break;
        case "starting":
          await this.#repairStarting(row, report);
          break;
        case "stopping":
          await this.#repairStopping(row, report);
          break;
        case "importing":
        case "checkpointing":
          await this.#repairTransfer(row, report);
          break;
        case "destroying":
          await this.#repairDestroying(row, report);
          break;
        default:
          break;
      }
    }
  }

  async #repairCreating(row: SandboxRow, report: ReconcileReport): Promise<void> {
    const probe = await this.#safeProbe(row.machine_name);
    const complete =
      row.machine_name.length > 0 && row.cpus > 0 && row.memory_mb > 0 && row.storage_gb > 0;

    if (probe !== "missing" && complete) {
      this.#repairTx(row, "ready", "succeeded", { probe });
      report.transitional.created += 1;
      return;
    }

    if (probe !== "missing") {
      // Discovered but unusable: delete it rather than leak it.
      await this.#safeDelete(row.machine_name);
    }
    this.#repairTx(row, "failed", "failed", { probe, complete }, {
      releasePort: true,
      lastErrorCode: "backend-failure",
    });
    report.transitional.createFailed += 1;
  }

  async #repairStarting(row: SandboxRow, report: ReconcileReport): Promise<void> {
    const probe = await this.#safeProbe(row.machine_name);
    if (probe === "running") {
      this.#repairTx(row, "ready", "succeeded", { probe });
      report.transitional.started += 1;
      return;
    }
    this.#repairTx(row, "stopped", "failed", { probe });
    report.transitional.startAbandoned += 1;
  }

  async #repairStopping(row: SandboxRow, report: ReconcileReport): Promise<void> {
    let probe = await this.#safeProbe(row.machine_name);
    if (probe === "running") {
      try {
        await this.#backend.machineHandle(row.machine_name).stop();
      } catch {
        /* fall through to the re-probe */
      }
      probe = await this.#safeProbe(row.machine_name);
    }

    if (probe !== "running") {
      this.#repairTx(row, "stopped", "succeeded", { probe });
      report.transitional.stopped += 1;
      return;
    }
    this.#repairTx(row, "ready", "failed", { probe });
    report.transitional.stopAbandoned += 1;
  }

  async #repairTransfer(row: SandboxRow, report: ReconcileReport): Promise<void> {
    const probe = await this.#safeProbe(row.machine_name);
    let repairFailed = false;
    if (probe !== "missing") {
      try {
        const handle = probe === "running"
          ? this.#backend.machineHandle(row.machine_name)
          : await this.#backend.connectMachine(row.machine_name);
        if (handle === null) {
          repairFailed = true;
        } else {
          await repairWorkspaceGeneration(this.#backend, handle, row.workspace_generation);
          if (probe === "stopped") await handle.stop();
        }
      } catch {
        repairFailed = true;
      }
    }
    const base: SandboxState = probe === "running" ? "ready" : "stopped";
    this.#repairTx(row, base, "outcome-unknown", {
      probe,
      workspaceGeneration: row.workspace_generation,
      repairFailed,
    });
    report.transitional.transfersUnknown += 1;
  }

  async #repairDestroying(row: SandboxRow, report: ReconcileReport): Promise<void> {
    const deleted = await this.#deleteMachineBounded(row.machine_name);
    if (!deleted) {
      report.transitional.destroyParked += 1;
      return;
    }
    const now = this.#clock.now();
    this.#journal.withTx((db) => {
      db.prepare(
        `UPDATE sandboxes
            SET state = 'destroyed', destroyed_at = ?, preview_host_port = NULL
          WHERE session_id = ?`,
      ).run(now, row.session_id);
      revokeSessionRefs(db, row.session_id, now);
      this.#resolveHoldingOperations(db, row, "succeeded", now);
      appendEvent(db, {
        sessionId: row.session_id,
        kind: "sandbox-destroyed",
        detail: { reason: "recovery", previousState: row.state },
        now,
      });
    });
    report.transitional.destroyed += 1;
  }

  /** One transaction: resource row + held operation rows + a journaled event. */
  #repairTx(
    row: SandboxRow,
    nextState: SandboxState,
    operationOutcome: "succeeded" | "failed" | "outcome-unknown",
    detail: JsonObject,
    options: { releasePort?: boolean; lastErrorCode?: string } = {},
  ): void {
    const now = this.#clock.now();
    this.#journal.withTx((db) => {
      if (options.releasePort === true) {
        db.prepare(
          `UPDATE sandboxes SET state = ?, last_error_code = ?, preview_host_port = NULL
            WHERE session_id = ?`,
        ).run(nextState, options.lastErrorCode ?? null, row.session_id);
      } else {
        db.prepare(`UPDATE sandboxes SET state = ? WHERE session_id = ?`).run(
          nextState,
          row.session_id,
        );
      }
      this.#resolveHoldingOperations(db, row, operationOutcome, now);
      appendEvent(db, {
        sessionId: row.session_id,
        kind: "sandbox-repaired",
        detail: {
          from: row.state,
          to: nextState,
          operationOutcome,
          ...detail,
        },
        now,
      });
    });
  }

  #resolveHoldingOperations(
    db: Journal["db"],
    row: SandboxRow,
    outcome: "succeeded" | "failed" | "outcome-unknown",
    now: number,
  ): void {
    const kinds = HOLDING_KINDS[row.state] ?? [];
    if (kinds.length === 0) return;
    const placeholders = kinds.map(() => "?").join(", ");
    const resultJson =
      outcome === "succeeded"
        ? JSON.stringify({ sessionId: row.session_id })
        : JSON.stringify({
            code: outcome === "outcome-unknown" ? "outcome-unknown" : "backend-failure",
            internalReason: "recovered",
          });
    db.prepare(
      `UPDATE operations
          SET state = ?, result_json = ?, updated_at = ?
        WHERE session_id = ?
          AND state IN ('accepted', 'running')
          AND kind IN (${placeholders})`,
    ).run(outcome, resultJson, now, row.session_id, ...kinds);
  }


  /**
   * "overdue `ready`/`stopped` rows go to `expired → destroying` without
   * restarting the VM." Nothing here calls `connectMachine`, so no guest boots
   * only to be deleted.
   */
  async #passExpiry(report: ReconcileReport): Promise<void> {
    const now = this.#clock.now();
    const rows = this.#journal.queryAll<SandboxRow>(
      `SELECT * FROM sandboxes
        WHERE state IN ('ready', 'stopped') AND expires_at <= ?
        ORDER BY expires_at`,
      now,
    );

    for (const row of rows) {
      this.#journal.withTx((db) => {
        db.prepare(`UPDATE sandboxes SET state = 'expired' WHERE session_id = ?`).run(
          row.session_id,
        );
        appendEvent(db, {
          sessionId: row.session_id,
          kind: "sandbox-expired",
          detail: { expiresAt: row.expires_at, previousState: row.state },
          now,
        });
        db.prepare(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`).run(
          row.session_id,
        );
      });

      const deleted = await this.#deleteMachineBounded(row.machine_name);
      const finished = this.#clock.now();
      this.#journal.withTx((db) => {
        if (deleted) {
          db.prepare(
            `UPDATE sandboxes
                SET state = 'destroyed', destroyed_at = ?, preview_host_port = NULL
              WHERE session_id = ?`,
          ).run(finished, row.session_id);
          revokeSessionRefs(db, row.session_id, finished);
          appendEvent(db, {
            sessionId: row.session_id,
            kind: "sandbox-destroyed",
            detail: { reason: "expiry" },
            now: finished,
          });
        } else {
          appendEvent(db, {
            sessionId: row.session_id,
            kind: "final-checkpoint-failed",
            detail: { reason: "machine-delete-unbounded" },
            now: finished,
          });
        }
      });
      if (deleted) report.expired += 1;
    }
  }


  /**
   * "Reconnect remaining `ready` rows via `Machine.connect`; failure →
   * `failed` + `last_error_code` (machine record retained for GC). `stopped`
   * rows stay stopped."
   */
  async #passReconnect(report: ReconcileReport): Promise<void> {
    const rows = this.#journal.queryAll<SandboxRow>(
      `SELECT * FROM sandboxes WHERE state = 'ready' ORDER BY created_at`,
    );

    for (const row of rows) {
      let connected = false;
      try {
        connected = (await this.#backend.connectMachine(row.machine_name)) !== null;
      } catch {
        connected = false;
      }
      if (connected) {
        report.reconnect.reconnected += 1;
        continue;
      }
      const now = this.#clock.now();
      this.#journal.withTx((db) => {
        db.prepare(
          `UPDATE sandboxes SET state = 'failed', last_error_code = 'backend-failure'
            WHERE session_id = ?`,
        ).run(row.session_id);
        appendEvent(db, {
          sessionId: row.session_id,
          kind: "reconnect-failed",
          now,
        });
      });
      report.reconnect.failed += 1;
    }
  }


  async #passGc(report: ReconcileReport): Promise<void> {
    // "release ports of terminal rows"
    const now = this.#clock.now();
    const released = this.#journal.withTx((db) => {
      const changes = Number(
        db
          .prepare(
            `UPDATE sandboxes SET preview_host_port = NULL
              WHERE state IN ('destroyed', 'failed', 'expired') AND preview_host_port IS NOT NULL`,
          )
          .run().changes,
      );
      if (changes > 0) {
        appendEvent(db, {
          sessionId: null,
          kind: "preview-port-released",
          detail: { count: changes },
          now,
        });
      }
      return changes;
    });
    report.gc.portsReleased = released;

    // "delete machines/disks still present for `failed` or terminal rows
    // (mark → delete → finalize, journaled)"
    const reclaimable = this.#journal.queryAll<SandboxRow>(
      `SELECT * FROM sandboxes WHERE state IN ('destroyed', 'failed', 'expired')`,
    );
    for (const row of reclaimable) {
      const probe = await this.#safeProbe(row.machine_name);
      if (probe === "missing") continue;
      const marked = this.#clock.now();
      this.#journal.withTx((db) => {
        appendEvent(db, {
          sessionId: row.session_id,
          kind: "machine-delete-marked",
          detail: { machineState: probe },
          now: marked,
        });
      });
      const deleted = await this.#deleteMachineBounded(row.machine_name);
      const finalized = this.#clock.now();
      this.#journal.withTx((db) => {
        if (deleted) {
          appendEvent(db, {
            sessionId: row.session_id,
            kind: "machine-delete-finalized",
            now: finalized,
          });
          if (row.state === "destroyed" && row.destroyed_at === null) {
            db.prepare(`UPDATE sandboxes SET destroyed_at = ? WHERE session_id = ?`).run(
              finalized,
              row.session_id,
            );
          }
        }
      });
      if (deleted) report.gc.machinesDeleted += 1;
      else report.gc.machinesUndeletable += 1;
    }

    // "revoke expired refs"
    const revokedAt = this.#clock.now();
    report.gc.refsRevoked = this.#journal.withTx((db) => {
      const changes = revokeExpiredRefs(db, revokedAt);
      if (changes > 0) {
        appendEvent(db, {
          sessionId: null,
          kind: "refs-revoked",
          detail: { count: changes },
          now: revokedAt,
        });
      }
      return changes;
    });

    await this.#pruneCheckpoints(report);
    this.#pruneDestroyedSandboxes(report);

    const pruned = pruneOperations(this.#journal, this.#clock, {
      retentionDays: this.#config.retentionDays,
      ledgerRetentionDays: this.#config.ledgerRetentionDays,
    });
    report.gc.operationsArchived = pruned.archived;
    report.gc.ledgerPruned = pruned.ledgerPruned;
    report.gc.reclaimedBytes += pruned.freedBytes;
    recordRetention("operation-ledger", pruned.archived + pruned.ledgerPruned, pruned.freedBytes);
    recordRetention("checkpoint", report.gc.checkpointsDeleted, report.gc.checkpointBytesDeleted);
    recordRetention("command-output", report.gc.commandsPruned, report.gc.spoolBytesPruned);
  }

  async #pruneCheckpoints(report: ReconcileReport): Promise<void> {
    const now = this.#clock.now();
    const stateRoot = this.#journal.stateRoot;
    const rows = this.#journal.queryAll<CheckpointRow>(
      `SELECT * FROM checkpoints
        WHERE state IN ('committed', 'failed')
          AND retained_until IS NOT NULL AND retained_until <= ?`,
      now,
    );

    for (const row of rows) {
      this.#journal.withTx((db) => {
        appendEvent(db, {
          sessionId: row.session_id,
          kind: "checkpoint-delete-marked",
          detail: { checkpointId: row.checkpoint_id },
          now,
        });
      });
      if (stateRoot !== null) {
        const file = join(
          checkpointSessionDir(stateRoot, row.session_id),
          `${row.checkpoint_id}.tar.gz`,
        );
        rmSync(file, { force: true });
        rmSync(checkpointTempPath(stateRoot, row.session_id, row.checkpoint_id), { force: true });
      }
      const finalized = this.#clock.now();
      this.#journal.withTx((db) => {
        db.prepare(`UPDATE checkpoints SET state = 'deleted' WHERE checkpoint_id = ?`).run(
          row.checkpoint_id,
        );
        appendEvent(db, {
          sessionId: row.session_id,
          kind: "checkpoint-delete-finalized",
          detail: { checkpointId: row.checkpoint_id },
          now: finalized,
        });
      });
      this.#journal.prune.notePrunedBytes(row.size_bytes ?? 0);
      report.gc.checkpointBytesDeleted += row.size_bytes ?? 0;
      report.gc.reclaimedBytes += row.size_bytes ?? 0;
      report.gc.checkpointsDeleted += 1;
    }
  }

  #pruneDestroyedSandboxes(report: ReconcileReport): void {
    const cutoff = this.#clock.now() - this.#config.retentionDays * DAY_MS;
    const rows = this.#journal.queryAll<{ session_id: string }>(
      `SELECT session_id FROM sandboxes
        WHERE state = 'destroyed' AND destroyed_at IS NOT NULL AND destroyed_at <= ?`,
      cutoff,
    );
    if (rows.length === 0) return;

    const now = this.#clock.now();
    let spoolBytes = 0;
    let commandsPruned = 0;

    this.#journal.withTx((db) => {
      for (const row of rows) {
        const totals = db
          .prepare(
            `SELECT count(*) AS n, COALESCE(sum(spool_bytes), 0) AS bytes
               FROM commands WHERE session_id = ?`,
          )
          .get(row.session_id) as { n: number; bytes: number };
        commandsPruned += totals.n;
        spoolBytes += totals.bytes;

        db.prepare(`DELETE FROM commands WHERE session_id = ?`).run(row.session_id);
        db.prepare(`DELETE FROM checkpoints WHERE session_id = ?`).run(row.session_id);
        db.prepare(`DELETE FROM sturdy_refs WHERE session_id = ?`).run(row.session_id);
        db.prepare(`DELETE FROM events WHERE session_id = ?`).run(row.session_id);
        db.prepare(`DELETE FROM sandboxes WHERE session_id = ?`).run(row.session_id);
      }
      appendEvent(db, {
        sessionId: null,
        kind: "retention-pruned",
        detail: { sandboxes: rows.length, commands: commandsPruned, spoolBytes },
        now,
      });
    });

    this.#journal.prune.notePrunedBytes(spoolBytes);
    report.gc.spoolBytesPruned += spoolBytes;
    report.gc.reclaimedBytes += spoolBytes;
    report.gc.sandboxesPruned = rows.length;
    report.gc.commandsPruned = commandsPruned;
  }

  // ----------------------------------------------------------------------
  // Backend helpers — a misbehaving backend must not fail a startup
  // ----------------------------------------------------------------------

  async #safeProbe(machineName: string): Promise<"running" | "stopped" | "missing"> {
    try {
      return await withDeadline(
        this.#clock,
        this.#config.deleteMachineTimeoutMs,
        "machine-probe",
        this.#backend.probeMachine(machineName),
      );
    } catch {
      // An unreachable backend is indistinguishable from a missing machine for
      // repair purposes, but treating it as `missing` would delete a live
      // machine's journal row. Report `stopped` conservatively so reconnect
      // and garbage collection can retry later in this run.
      return "stopped";
    }
  }

  async #safeDelete(machineName: string): Promise<boolean> {
    return this.#deleteMachineBounded(machineName);
  }

  async #deleteMachineBounded(machineName: string): Promise<boolean> {
    try {
      await withDeadline(
        this.#clock,
        this.#config.deleteMachineTimeoutMs,
        "machine-delete",
        this.#backend.machineHandle(machineName).deleteMachine(),
      );
      return true;
    } catch (error) {
      if (error instanceof DeadlineExceededError) return false;
      return false;
    }
  }
}

function recoveryAttributes(report: ReconcileReport) {
  return {
    "sandboxd.recovery.checkpoints_adopted": report.integrity.checkpointsAdopted,
    "sandboxd.recovery.checkpoints_abandoned": report.integrity.checkpointsAbandoned,
    "sandboxd.recovery.temp_files_deleted": report.integrity.tempFilesDeleted,
    "sandboxd.recovery.commands_terminalized": report.commands.terminalized,
    "sandboxd.recovery.operations_succeeded": report.commands.operationsSucceeded,
    "sandboxd.recovery.operations_unknown": report.commands.operationsUnknown,
    "sandboxd.recovery.created": report.transitional.created,
    "sandboxd.recovery.create_failed": report.transitional.createFailed,
    "sandboxd.recovery.started": report.transitional.started,
    "sandboxd.recovery.start_abandoned": report.transitional.startAbandoned,
    "sandboxd.recovery.stopped": report.transitional.stopped,
    "sandboxd.recovery.stop_abandoned": report.transitional.stopAbandoned,
    "sandboxd.recovery.transfers_unknown": report.transitional.transfersUnknown,
    "sandboxd.recovery.destroyed": report.transitional.destroyed,
    "sandboxd.recovery.destroy_parked": report.transitional.destroyParked,
    "sandboxd.recovery.expired": report.expired,
    "sandboxd.recovery.reconnected": report.reconnect.reconnected,
    "sandboxd.recovery.reconnect_failed": report.reconnect.failed,
    "sandboxd.recovery.machines_deleted": report.gc.machinesDeleted,
    "sandboxd.recovery.machines_undeletable": report.gc.machinesUndeletable,
    "sandboxd.recovery.checkpoints_deleted": report.gc.checkpointsDeleted,
    "sandboxd.recovery.sandboxes_pruned": report.gc.sandboxesPruned,
    "sandboxd.recovery.commands_pruned": report.gc.commandsPruned,
    "sandboxd.recovery.operations_archived": report.gc.operationsArchived,
    "sandboxd.recovery.ports_released": report.gc.portsReleased,
    "sandboxd.recovery.checkpoint_bytes_deleted": report.gc.checkpointBytesDeleted,
    "sandboxd.recovery.spool_bytes_pruned": report.gc.spoolBytesPruned,
    [SANDBOXD_ATTRIBUTES.recoveryReclaimedBytes]: report.gc.reclaimedBytes,
  };
}

export function reconcile(deps: ReconcileDeps): Promise<ReconcileReport> {
  return new Reconciler(deps).run();
}

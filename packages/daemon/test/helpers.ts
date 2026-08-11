/**
 * Shared fixtures for the durability-core tests.
 *
 * Every journal is created in a real temporary directory rather than
 * `:memory:` by default, because a large part of SPEC.md §8.1 (WAL mode, 0700
 * / 0600 modes, the `-wal` sidecar, statfs) is only observable on disk.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TestClock } from "../src/clock.js";
import { TestFaultInjector } from "../src/faults.js";
import { Journal, JOURNAL_FILENAME } from "../src/journal/db.js";
import { OperationRunner } from "../src/operations/envelope.js";
import { SessionMutex } from "../src/sessions/mutex.js";

export interface Harness {
  readonly stateRoot: string;
  readonly journal: Journal;
  readonly clock: TestClock;
  readonly faults: TestFaultInjector;
  readonly mutex: SessionMutex;
  readonly runner: OperationRunner;
  /** A second connection to the same file, used to prove a commit happened. */
  reader(): DatabaseSync;
  dispose(): void;
}

const OPEN_READERS: DatabaseSync[] = [];

export function createHarness(): Harness {
  const stateRoot = mkdtempSync(join(tmpdir(), "sandboxd-test-"));
  const journal = Journal.open({ stateRoot });
  const clock = new TestClock();
  const faults = new TestFaultInjector();
  const mutex = new SessionMutex();
  const runner = new OperationRunner({ journal, clock, faults, mutex });

  const readers: DatabaseSync[] = [];

  return {
    stateRoot,
    journal,
    clock,
    faults,
    mutex,
    runner,
    reader(): DatabaseSync {
      const db = new DatabaseSync(join(stateRoot, JOURNAL_FILENAME), {
        open: true,
        readOnly: true,
      });
      readers.push(db);
      OPEN_READERS.push(db);
      return db;
    },
    dispose(): void {
      for (const db of readers) {
        try {
          db.close();
        } catch {
          /* already closed */
        }
      }
      readers.length = 0;
      journal.close();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

export interface SandboxRowInit {
  readonly sessionId: string;
  readonly ownerId?: string;
  readonly state?: string;
  readonly fencingGeneration?: number;
  readonly createdAt?: number;
  readonly expiresAt?: number;
}

let sandboxCounter = 0;

/** Insert a minimally valid `sandboxes` row (§8.1) for envelope tests. */
export function insertSandbox(journal: Journal, init: SandboxRowInit): void {
  sandboxCounter += 1;
  const suffix = `${sandboxCounter}`;
  journal.run(
    `INSERT INTO sandboxes (session_id, display_name, machine_name, owner_id, state,
                            fencing_generation, workspace_generation, cpus, memory_mb,
                            storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
                            created_at, expires_at, destroyed_at, last_error_code)
          VALUES (?, ?, ?, ?, ?, ?, 0, 2, 2048, 10, NULL, NULL, 14400, ?, ?, NULL, NULL)`,
    init.sessionId,
    `brave-otter-${suffix.padStart(4, "a")}`,
    `sbx-brave-otter-${suffix.padStart(4, "a")}`,
    init.ownerId ?? OWNER,
    init.state ?? "ready",
    init.fencingGeneration ?? 1,
    init.createdAt ?? 0,
    init.expiresAt ?? 14_400_000,
  );
}

export const OWNER = "owner-dev";

export interface OperationRowShape {
  owner_id: string;
  operation_id: string;
  kind: string;
  session_id: string | null;
  params_hash: string;
  fencing_generation: number | null;
  state: string;
  result_json: string | null;
  created_at: number;
  updated_at: number;
}

export function readOperation(
  journal: Journal,
  ownerId: string,
  operationId: string,
): OperationRowShape | undefined {
  return journal.queryOne<OperationRowShape>(
    `SELECT * FROM operations WHERE owner_id = ? AND operation_id = ?`,
    ownerId,
    operationId,
  );
}

export function readOperationFrom(
  db: DatabaseSync,
  ownerId: string,
  operationId: string,
): OperationRowShape | undefined {
  return db
    .prepare(`SELECT * FROM operations WHERE owner_id = ? AND operation_id = ?`)
    .get(ownerId, operationId) as OperationRowShape | undefined;
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let queued microtasks and one macrotask turn run. */
export async function tick(times = 2): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

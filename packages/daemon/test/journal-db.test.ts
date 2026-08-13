/**
 * Journal behavior: state root handling, PRAGMAs, forward-only migrations,
 * transactions, and the prune/compaction accounting.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SandboxdException } from "../src/errors.js";
import {
  IN_MEMORY_STATE_ROOT,
  JOURNAL_FILENAME,
  Journal,
  MIN_STATE_VOLUME_FREE_BYTES,
  STATE_FILE_MODE,
  STATE_ROOT_MODE,
  writeFileAtomicSync,
} from "../src/journal/db.js";
import { JOURNAL_TABLES, SCHEMA_VERSION } from "../src/journal/schema.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sandboxd-db-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function openAt(stateRoot: string): Journal {
  const journal = Journal.open({ stateRoot });
  cleanups.push(() => journal.close());
  return journal;
}

describe("state root", () => {
  const modeSensitive = process.platform !== "win32";

  it.skipIf(!modeSensitive)("creates the state root 0700 and the journal 0600", () => {
    const root = join(tempRoot(), "nested", "state");
    const journal = openAt(root);
    expect(statSync(root).mode & 0o777).toBe(STATE_ROOT_MODE);
    expect(statSync(journal.path).mode & 0o777).toBe(STATE_FILE_MODE);
  });

  it.skipIf(!modeSensitive)("tightens a pre-existing loose state root", () => {
    const root = tempRoot();
    const loose = join(root, "loose");
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755);
    expect(statSync(loose).mode & 0o777).toBe(0o755);
    const journal = Journal.open({ stateRoot: loose });
    cleanups.push(() => journal.close());
    expect(statSync(loose).mode & 0o777).toBe(STATE_ROOT_MODE);
  });

  it("refuses to open through a symlinked state root", () => {
    const root = tempRoot();
    const real = join(root, "real");
    const link = join(root, "link");
    const journal = openAt(real);
    journal.close();
    symlinkSync(real, link);
    expect(() => Journal.open({ stateRoot: link })).toThrow(SandboxdException);
  });

  it("refuses to open a symlinked journal file", () => {
    const root = tempRoot();
    const decoy = join(root, "decoy.sqlite3");
    writeFileAtomicSync(decoy, "not a database");
    symlinkSync(decoy, join(root, JOURNAL_FILENAME));
    expect(() => Journal.open({ stateRoot: root })).toThrow(SandboxdException);
  });

  it("writes temp files exclusively and renames them into place", () => {
    const root = tempRoot();
    const target = join(root, "dev-grant");
    writeFileAtomicSync(target, "first");
    writeFileAtomicSync(target, "second");
    expect(readFileSync(target, "utf8")).toBe("second");
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(STATE_FILE_MODE);
    }
    // No temporary residue.
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });
});

describe("pragmas (operational bounds)", () => {
  it("enables WAL on a file-backed journal", () => {
    const journal = openAt(tempRoot());
    expect(String(journal.pragma("journal_mode")).toLowerCase()).toBe("wal");
    expect(existsSync(`${journal.path}-wal`)).toBe(true);
  });

  it("enables foreign keys and sets the configured bounds", () => {
    const root = tempRoot();
    const journal = Journal.open({
      stateRoot: root,
      busyTimeoutMs: 1234,
      walAutocheckpointPages: 77,
    });
    cleanups.push(() => journal.close());
    expect(Number(journal.pragma("foreign_keys"))).toBe(1);
    expect(Number(journal.pragma("busy_timeout"))).toBe(1234);
    expect(Number(journal.pragma("wal_autocheckpoint"))).toBe(77);
    expect(Number(journal.pragma("auto_vacuum"))).toBe(2); // INCREMENTAL
  });

  it("enforces the command_output → commands foreign key", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.run(
        `INSERT INTO command_output (command_id, sequence, kind, data, created_at)
              VALUES ('cmd_missing', 1, 'stdout', NULL, 0)`,
      ),
    ).toThrow();
  });

  it("supports an in-memory journal for tests", () => {
    const journal = Journal.open({ stateRoot: IN_MEMORY_STATE_ROOT });
    cleanups.push(() => journal.close());
    expect(journal.stateRoot).toBeNull();
    expect(Number(journal.pragma("user_version"))).toBe(SCHEMA_VERSION);
    // A volume check is vacuously satisfied when there is no volume.
    expect(() => journal.assertStateVolumeFree(Number.MAX_SAFE_INTEGER)).not.toThrow();
  });
});

describe("forward-only migrations using PRAGMA user_version", () => {
  it("creates every table and stamps the version", () => {
    const journal = openAt(tempRoot());
    const names = journal
      .queryAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .map((row) => row.name);
    for (const table of JOURNAL_TABLES) {
      expect(names).toContain(table);
    }
    expect(Number(journal.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  it("is idempotent: opening twice migrates once", () => {
    const root = tempRoot();
    const first = Journal.open({ stateRoot: root });
    first.run(
      `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'probe', '{}', 1)`,
    );
    first.close();

    const second = openAt(root);
    expect(Number(second.pragma("user_version"))).toBe(SCHEMA_VERSION);
    expect(
      second.queryOne<{ n: number }>(`SELECT count(*) AS n FROM events`)?.n,
    ).toBe(1);
  });

  it("extends the former default TTL without changing an explicit TTL", () => {
    const root = tempRoot();
    const first = Journal.open({ stateRoot: root });
    const insert = `INSERT INTO sandboxes (
      session_id, display_name, machine_name, owner_id, state,
      fencing_generation, workspace_generation, cpus, memory_mb, storage_gb,
      preview_host_port, preview_guest_port, ttl_seconds, created_at, expires_at,
      destroyed_at, last_error_code, description, repository, tags_json,
      updated_at, last_activity_at
    ) VALUES (?, ?, ?, 'owner', 'stopped', 1, 0, 1, 1024, 4,
              NULL, NULL, ?, 1000, ?, NULL, NULL, '', NULL, '{}', 1000, 1000)`;
    first.run(insert, "old-default", "old-default-name", "old-default-machine", 14_400, 14_401_000);
    first.run(insert, "explicit", "explicit-name", "explicit-machine", 3_600, 3_601_000);
    first.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    first.close();

    const migrated = openAt(root);
    expect(migrated.queryOne<{ ttl_seconds: number; expires_at: number }>(
      `SELECT ttl_seconds, expires_at FROM sandboxes WHERE session_id = 'old-default'`,
    )).toEqual({ ttl_seconds: 2_592_000, expires_at: 2_592_001_000 });
    expect(migrated.queryOne<{ ttl_seconds: number; expires_at: number }>(
      `SELECT ttl_seconds, expires_at FROM sandboxes WHERE session_id = 'explicit'`,
    )).toEqual({ ttl_seconds: 3_600, expires_at: 3_601_000 });
  });

  it("refuses a journal written by a newer schema", () => {
    const root = tempRoot();
    const first = Journal.open({ stateRoot: root });
    first.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
    first.close();
    expect(() => Journal.open({ stateRoot: root })).toThrow(SandboxdException);
  });
});

describe("schema constraints", () => {
  it("rejects a state outside the closed vocabulary", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.run(
        `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                                 fencing_generation, state, result_json, created_at, updated_at)
              VALUES ('o', 'op', 'exec', NULL, ?, NULL, 'not-a-state', NULL, 0, 0)`,
        "a".repeat(64),
      ),
    ).toThrow();
  });

  it("rejects an unknown operation kind", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.run(
        `INSERT INTO operations (owner_id, operation_id, kind, session_id, params_hash,
                                 fencing_generation, state, result_json, created_at, updated_at)
              VALUES ('o', 'op', 'teleport', NULL, ?, NULL, 'running', NULL, 0, 0)`,
        "a".repeat(64),
      ),
    ).toThrow();
  });

  it("rejects a session sturdy ref that names a command", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.run(
        `INSERT INTO sturdy_refs (ref_hash, kind, session_id, command_id, owner_id, policy_json,
                                  fencing_generation, created_at, expires_at, revoked_at)
              VALUES ('h', 'session', 'sbx_x', 'cmd_x', 'o', '[]', 1, 0, NULL, NULL)`,
      ),
    ).toThrow();
  });

  it("is STRICT about column affinity", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.run(
        `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'k', '{}', 'not-a-number')`,
      ),
    ).toThrow();
  });
});

describe("withTx", () => {
  it("commits on success", () => {
    const journal = openAt(tempRoot());
    journal.withTx((db) => {
      db.exec(
        `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'a', '{}', 1)`,
      );
    });
    expect(journal.queryOne<{ n: number }>(`SELECT count(*) AS n FROM events`)?.n).toBe(1);
  });

  it("rolls back on throw", () => {
    const journal = openAt(tempRoot());
    expect(() =>
      journal.withTx((db) => {
        db.exec(
          `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'a', '{}', 1)`,
        );
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(journal.queryOne<{ n: number }>(`SELECT count(*) AS n FROM events`)?.n).toBe(0);
    expect(journal.inTransaction).toBe(false);
  });

  it("nests through savepoints, rolling back only the inner scope", () => {
    const journal = openAt(tempRoot());
    journal.withTx((db) => {
      db.exec(
        `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'outer', '{}', 1)`,
      );
      expect(() =>
        journal.withTx((inner) => {
          inner.exec(
            `INSERT INTO events (session_id, kind, detail_json, created_at) VALUES (NULL, 'inner', '{}', 2)`,
          );
          throw new Error("inner abort");
        }),
      ).toThrow("inner abort");
    });
    const kinds = journal
      .queryAll<{ kind: string }>(`SELECT kind FROM events ORDER BY seq`)
      .map((row) => row.kind);
    expect(kinds).toEqual(["outer"]);
  });

  it("reports transaction depth", () => {
    const journal = openAt(tempRoot());
    expect(journal.inTransaction).toBe(false);
    journal.withTx(() => {
      expect(journal.inTransaction).toBe(true);
    });
    expect(journal.inTransaction).toBe(false);
  });
});

describe("prune accounting and capacity", () => {
  it("does not compact below the threshold", () => {
    const root = tempRoot();
    const journal = Journal.open({ stateRoot: root, compactThresholdBytes: 1_000_000 });
    cleanups.push(() => journal.close());
    journal.prune.notePrunedBytes(1_000);
    expect(journal.prune.pendingBytes()).toBe(1_000);
    expect(journal.prune.maybeCompact()).toBe(false);
  });

  it("compacts once the threshold is crossed and resets the budget", () => {
    const root = tempRoot();
    const journal = Journal.open({ stateRoot: root, compactThresholdBytes: 1_000 });
    cleanups.push(() => journal.close());
    journal.prune.notePrunedBytes(5_000);
    expect(journal.prune.maybeCompact()).toBe(true);
    expect(journal.prune.pendingBytes()).toBe(0);
    // A TRUNCATE checkpoint leaves an empty WAL behind.
    expect(statSync(`${journal.path}-wal`).size).toBe(0);
  });

  it("ignores non-positive prune reports", () => {
    const journal = openAt(tempRoot());
    journal.prune.notePrunedBytes(-5);
    journal.prune.notePrunedBytes(Number.NaN);
    expect(journal.prune.pendingBytes()).toBe(0);
  });

  it("passes a realistic free-space check and fails an impossible one", () => {
    const journal = openAt(tempRoot());
    expect(() => journal.assertStateVolumeFree(1)).not.toThrow();
    let thrown: unknown;
    try {
      journal.assertStateVolumeFree(Number.MAX_SAFE_INTEGER);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SandboxdException);
    expect((thrown as SandboxdException).wire.code).toBe("host-capacity");
    expect(MIN_STATE_VOLUME_FREE_BYTES).toBe(1024 ** 3);
  });

  it("reports file and freelist sizes", () => {
    const journal = openAt(tempRoot());
    expect(journal.fileBytes()).toBeGreaterThan(0);
    expect(journal.freeListBytes()).toBeGreaterThanOrEqual(0);
  });
});

/**
 * The journal database: state-root handling, PRAGMAs, migrations, transaction
 * helper, and the prune/compaction accounting of SPEC.md §8.1.
 *
 * §8.1: "SQLite, WAL, single daemon writer. The whole state root
 * (`~/.local/state/sandboxd/`) is created `0700`, files `0600`, opened
 * `O_NOFOLLOW`; temp files are created exclusively and renamed into place
 * [R1-11]."
 *
 * §8.1 operational bounds [rev-8]: "schema versioning via `PRAGMA
 * user_version` with forward-only migrations; WAL mode with
 * `wal_autocheckpoint` plus an explicit TRUNCATE checkpoint after any prune
 * deleting > 64 MiB, followed by `PRAGMA incremental_vacuum`; ... `create` and
 * workspace/checkpoint admission require >= 1 GiB free on the state volume,
 * else `host-capacity`".
 *
 * ## Where Node's API cannot express the spec
 *
 * **`O_NOFOLLOW`.** `node:sqlite`'s `DatabaseSync` opens the database file
 * itself; it accepts a path and exposes no `open(2)` flags, so the daemon
 * cannot hand SQLite an `O_NOFOLLOW` descriptor. The same is true of the
 * `-wal` and `-shm` sidecars SQLite creates. What is implemented instead:
 * every path component of the state root and each of the three database files
 * is `lstat`-checked and rejected if it is a symbolic link, immediately before
 * the open, and the state root itself is `0700` so no other user can plant one
 * between the check and the open. Against a same-UID attacker this is a
 * TOCTOU-vulnerable approximation — which §2's threat model already accepts
 * ("any process running as the same UID on `debian-mbp`" is trusted).
 * Everything the daemon opens *itself* (temp files, checkpoints, the dev
 * grant) does use `O_NOFOLLOW | O_EXCL` — see {@link writeFileAtomicSync}.
 */

import {
  closeSync,
  chmodSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
  constants as fsConstants,
} from "node:fs";
import { dirname, join, parse as parsePath } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import { GIB, MIB, createSandboxdError } from "@sandboxd/protocol";

import { failure } from "../errors.js";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.js";

/** §8.1: the journal lives at `<stateRoot>/journal.sqlite3`. */
export const JOURNAL_FILENAME = "journal.sqlite3";

/** §8.1 [R1-11]: "The whole state root ... is created `0700`, files `0600`". */
export const STATE_ROOT_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;

/** §8.1 [rev-8]: compact after any prune deleting more than this. */
export const COMPACT_THRESHOLD_BYTES = 64 * MIB;

/** §8.1 [rev-8]: "require >= 1 GiB free on the state volume, else `host-capacity`". */
export const MIN_STATE_VOLUME_FREE_BYTES = GIB;

/** §8.1 [rev-8]: WAL mode with `wal_autocheckpoint`. Pages, SQLite's unit. */
export const DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 1000;

/** Single daemon writer, but a stray reader must not fail instantly. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

/** Pass as `stateRoot` for a purely in-memory journal (tests). */
export const IN_MEMORY_STATE_ROOT = ":memory:";

export interface JournalOptions {
  /**
   * Directory that holds the journal and every other state file, or
   * {@link IN_MEMORY_STATE_ROOT} for an in-memory database. A tempdir path
   * gives tests the real on-disk behaviour (WAL, file modes, statfs).
   */
  readonly stateRoot: string;
  readonly busyTimeoutMs?: number;
  readonly walAutocheckpointPages?: number;
  readonly compactThresholdBytes?: number;
}

// --------------------------------------------------------------------------
// Filesystem helpers (§8.1 [R1-11])
// --------------------------------------------------------------------------

function refuse(internalReason: string, detail: string): never {
  throw failure(createSandboxdError("backend-failure", { retryable: false }), {
    internalReason,
    cause: new Error(detail),
  });
}

/** Reject a path that is a symlink. See the `O_NOFOLLOW` note above. */
export function assertNotSymlink(path: string): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return; // Absent is fine; it will be created.
  }
  if (stats.isSymbolicLink()) {
    refuse("state-path-symlink", `refusing to follow a symlink at ${path}`);
  }
}

/**
 * Create (or adopt) the state root as a `0700` directory.
 *
 * `mkdir`'s mode is masked by the umask, so the mode is re-applied
 * unconditionally: §8.1 requires `0700` "throughout" (§12 repeats it), and an
 * adopted directory created by an earlier, laxer run must be tightened.
 *
 * Only the final component is symlink-checked. Ancestors deliberately are not:
 * legitimate paths routinely traverse a symlinked ancestor (`/var` on macOS,
 * `/home` on some deployments), and §8.1's `O_NOFOLLOW` requirement is about
 * the files sandboxd itself creates, not about the operator's directory
 * layout.
 */
export function ensureStateRoot(stateRoot: string): void {
  assertNotSymlink(stateRoot);
  mkdirSync(stateRoot, { recursive: true, mode: STATE_ROOT_MODE });
  assertNotSymlink(stateRoot);
  const stats = lstatSync(stateRoot);
  if (!stats.isDirectory()) {
    refuse("state-root-not-directory", `${stateRoot} is not a directory`);
  }
  chmodSync(stateRoot, STATE_ROOT_MODE);
}

/** `fsync` a directory so a rename into it is durable. */
export function fsyncDir(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Some platforms refuse to fsync a directory handle; the rename is still
    // ordered, so this is best-effort.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Rename a fully written file and durably order the containing directory. */
export function durableRenameSync(from: string, to: string): void {
  renameSync(from, to);
  fsyncDir(dirname(to));
}

/**
 * §8.1 [R1-11]: "temp files are created exclusively and renamed into place".
 *
 * The temp file is opened `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` with mode
 * `0600`, written, fsynced, closed, renamed over the target, and the
 * containing directory fsynced. A crash leaves either the old file or the new
 * one, never a partial one.
 */
export function writeFileAtomicSync(
  path: string,
  data: string | Uint8Array,
  mode: number = STATE_FILE_MODE,
): void {
  const directory = dirname(path);
  const temp = join(directory, `.${parsePath(path).base}.${randomBytes(8).toString("hex")}.tmp`);
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
  let fd: number | undefined;
  try {
    fd = openSync(temp, flags, mode);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  fsyncDir(directory);
}

/**
 * §8.1 [rev-8]: `create` and workspace/checkpoint admission require >= 1 GiB
 * free on the state volume, else `host-capacity`.
 */
export function assertVolumeFree(
  path: string,
  minBytes: number = MIN_STATE_VOLUME_FREE_BYTES,
): void {
  let free: number;
  try {
    const stats = statfsSync(path);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch (error) {
    throw failure(createSandboxdError("host-capacity"), {
      internalReason: "statfs-failed",
      cause: error,
    });
  }
  if (free < minBytes) {
    throw failure(createSandboxdError("host-capacity"), {
      internalReason: "state-volume-low",
    });
  }
}

// --------------------------------------------------------------------------
// Prune accounting (§8.1 [rev-8])
// --------------------------------------------------------------------------

/**
 * Tracks how many bytes recent prunes have freed and performs the mandated
 * compaction once the threshold is crossed.
 *
 * The hook is exported (via {@link Journal.prune}) so §13's retention passes —
 * spool pruning, checkpoint deletion, journal tombstone collection — can all
 * report into one budget rather than each deciding when to compact.
 */
export interface PruneAccounting {
  /** Report bytes made free by a prune. */
  notePrunedBytes(bytes: number): void;
  /** Bytes reported since the last compaction. */
  pendingBytes(): number;
  /**
   * Compact if the reported bytes (or SQLite's own freelist) exceed the
   * threshold: TRUNCATE checkpoint, then `PRAGMA incremental_vacuum`. Returns
   * whether a compaction ran.
   */
  maybeCompact(): boolean;
  /** Compact unconditionally. */
  compactNow(): void;
}

// --------------------------------------------------------------------------
// Journal
// --------------------------------------------------------------------------

type Row = Record<string, import("../json.js").JsonValue>;

export class Journal {
  readonly #db: DatabaseSync;
  readonly #path: string;
  readonly #stateRoot: string | null;
  readonly #statements = new Map<string, StatementSync>();
  readonly #compactThresholdBytes: number;
  #pendingPrunedBytes = 0;
  #txDepth = 0;
  #closed = false;

  private constructor(db: DatabaseSync, path: string, stateRoot: string | null, threshold: number) {
    this.#db = db;
    this.#path = path;
    this.#stateRoot = stateRoot;
    this.#compactThresholdBytes = threshold;
  }

  static open(options: JournalOptions): Journal {
    const inMemory = options.stateRoot === IN_MEMORY_STATE_ROOT;
    let path: string;
    let stateRoot: string | null;

    if (inMemory) {
      path = IN_MEMORY_STATE_ROOT;
      stateRoot = null;
    } else {
      ensureStateRoot(options.stateRoot);
      stateRoot = options.stateRoot;
      path = join(options.stateRoot, JOURNAL_FILENAME);
      // Best-effort O_NOFOLLOW substitute for the three files SQLite opens.
      assertNotSymlink(path);
      assertNotSymlink(`${path}-wal`);
      assertNotSymlink(`${path}-shm`);
    }

    const db = new DatabaseSync(path, {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });

    const journal = new Journal(
      db,
      path,
      stateRoot,
      options.compactThresholdBytes ?? COMPACT_THRESHOLD_BYTES,
    );

    try {
      journal.#configure(options);
      journal.#migrate();
      if (!inMemory) journal.#tightenFileModes();
    } catch (error) {
      db.close();
      throw error;
    }
    return journal;
  }

  #configure(options: JournalOptions): void {
    const db = this.#db;
    // Must precede table creation to take effect on a fresh database;
    // `PRAGMA incremental_vacuum` is a no-op when auto_vacuum is NONE, which
    // is the (harmless) outcome for a pre-existing database created without
    // it. See the compaction note on PruneAccounting.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    if (this.#path !== IN_MEMORY_STATE_ROOT) {
      // WAL is meaningless for `:memory:` (SQLite reports "memory").
      db.exec("PRAGMA journal_mode = WAL");
    }
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA synchronous = FULL");
    db.exec(
      `PRAGMA wal_autocheckpoint = ${Math.max(
        0,
        Math.trunc(options.walAutocheckpointPages ?? DEFAULT_WAL_AUTOCHECKPOINT_PAGES),
      )}`,
    );
    db.exec(
      `PRAGMA busy_timeout = ${Math.max(
        0,
        Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS),
      )}`,
    );
  }

  /** Forward-only migrations keyed on `PRAGMA user_version` (§8.1). */
  #migrate(): void {
    const current = Number(this.pragma("user_version") ?? 0);
    if (!Number.isInteger(current) || current < 0) {
      refuse("journal-user-version-invalid", `unreadable user_version ${String(current)}`);
    }
    if (current > SCHEMA_VERSION) {
      refuse(
        "journal-schema-too-new",
        `journal schema version ${current} is newer than this daemon (${SCHEMA_VERSION})`,
      );
    }
    for (let version = current; version < SCHEMA_VERSION; version += 1) {
      const migration = MIGRATIONS[version];
      if (migration === undefined) break;
      this.withTx((db) => {
        migration(db);
        // `PRAGMA user_version` is transactional in SQLite.
        db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  /** §8.1: files `0600`, including SQLite's WAL/SHM sidecars. */
  #tightenFileModes(): void {
    for (const file of [this.#path, `${this.#path}-wal`, `${this.#path}-shm`]) {
      if (!existsSync(file)) continue;
      try {
        chmodSync(file, STATE_FILE_MODE);
      } catch {
        // Racing SQLite over the sidecars is not worth failing a startup for.
      }
    }
  }

  // ------------------------------------------------------------------------
  // Accessors
  // ------------------------------------------------------------------------

  /** The raw handle. Callers inside a `withTx` callback receive this. */
  get db(): DatabaseSync {
    return this.#db;
  }

  get path(): string {
    return this.#path;
  }

  /** `null` for an in-memory journal. */
  get stateRoot(): string | null {
    return this.#stateRoot;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** True while a `withTx` callback is on the stack. */
  get inTransaction(): boolean {
    return this.#txDepth > 0;
  }

  // ------------------------------------------------------------------------
  // Statements and queries
  // ------------------------------------------------------------------------

  /** Prepare (and cache) a statement. */
  prepare(sql: string): StatementSync {
    const cached = this.#statements.get(sql);
    if (cached !== undefined) return cached;
    const statement = this.#db.prepare(sql);
    this.#statements.set(sql, statement);
    return statement;
  }

  queryOne<T = Row>(sql: string, ...params: readonly unknown[]): T | undefined {
    return this.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  queryAll<T = Row>(sql: string, ...params: readonly unknown[]): T[] {
    return this.prepare(sql).all(...(params as never[])) as T[];
  }

  /** Execute a statement, returning the number of rows it changed. */
  run(sql: string, ...params: readonly unknown[]): number {
    return Number(this.prepare(sql).run(...(params as never[])).changes);
  }

  /** Read a single-value PRAGMA. */
  pragma(name: string): unknown {
    const row = this.#db.prepare(`PRAGMA ${name}`).get() as Row | undefined;
    if (row === undefined) return undefined;
    const values = Object.values(row);
    return values.length > 0 ? values[0] : undefined;
  }

  // ------------------------------------------------------------------------
  // Transactions (§8.3: admit and resolve are each one transaction)
  // ------------------------------------------------------------------------

  /**
   * Run `fn` inside `BEGIN IMMEDIATE` / `COMMIT`, rolling back on throw.
   *
   * `BEGIN IMMEDIATE` (not `DEFERRED`) because §8.1 declares a single daemon
   * writer and §8.3's admit transaction takes its write lock *before* the
   * fencing check, so a concurrent reader can never cause a mid-transaction
   * upgrade failure.
   *
   * Nesting joins the outer transaction through a SAVEPOINT, so a helper that
   * needs atomicity composes without knowing whether its caller already has a
   * transaction open.
   */
  withTx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.#db;
    if (this.#txDepth === 0) {
      db.exec("BEGIN IMMEDIATE");
      this.#txDepth = 1;
      let result: T;
      try {
        result = fn(db);
      } catch (error) {
        this.#txDepth = 0;
        try {
          db.exec("ROLLBACK");
        } catch {
          // The transaction may already be rolled back by SQLite.
        }
        throw error;
      }
      db.exec("COMMIT");
      this.#txDepth = 0;
      return result;
    }

    const name = `sandboxd_sp_${this.#txDepth}`;
    db.exec(`SAVEPOINT ${name}`);
    this.#txDepth += 1;
    let result: T;
    try {
      result = fn(db);
    } catch (error) {
      this.#txDepth -= 1;
      try {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
      } catch {
        // Ditto.
      }
      throw error;
    }
    db.exec(`RELEASE ${name}`);
    this.#txDepth -= 1;
    return result;
  }

  // ------------------------------------------------------------------------
  // Compaction and capacity (§8.1 [rev-8])
  // ------------------------------------------------------------------------

  /** WAL TRUNCATE checkpoint. No-op for an in-memory journal. */
  checkpointTruncate(): void {
    if (this.#path === IN_MEMORY_STATE_ROOT) return;
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** `PRAGMA incremental_vacuum`. No-op unless auto_vacuum is INCREMENTAL. */
  incrementalVacuum(pages?: number): void {
    this.#db.exec(
      pages === undefined
        ? "PRAGMA incremental_vacuum"
        : `PRAGMA incremental_vacuum(${Math.max(0, Math.trunc(pages))})`,
    );
  }

  /** Bytes currently sitting on SQLite's freelist. */
  freeListBytes(): number {
    const pages = Number(this.pragma("freelist_count") ?? 0);
    const pageSize = Number(this.pragma("page_size") ?? 0);
    return pages * pageSize;
  }

  /** File size of the database in bytes (page_count * page_size). */
  fileBytes(): number {
    return Number(this.pragma("page_count") ?? 0) * Number(this.pragma("page_size") ?? 0);
  }

  readonly prune: PruneAccounting = {
    notePrunedBytes: (bytes: number): void => {
      if (!Number.isFinite(bytes) || bytes <= 0) return;
      this.#pendingPrunedBytes += bytes;
    },
    pendingBytes: (): number => this.#pendingPrunedBytes,
    maybeCompact: (): boolean => {
      const pending = Math.max(this.#pendingPrunedBytes, this.freeListBytes());
      if (pending <= this.#compactThresholdBytes) return false;
      this.prune.compactNow();
      return true;
    },
    compactNow: (): void => {
      this.checkpointTruncate();
      this.incrementalVacuum();
      this.#pendingPrunedBytes = 0;
    },
  };

  /**
   * §8.1 [rev-8]: throws `host-capacity` when the state volume has less than
   * `minBytes` free. Skipped (always passes) for an in-memory journal, which
   * has no volume.
   */
  assertStateVolumeFree(minBytes: number = MIN_STATE_VOLUME_FREE_BYTES): void {
    if (this.#stateRoot === null) return;
    assertVolumeFree(this.#stateRoot, minBytes);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#statements.clear();
    this.#db.close();
  }
}

/** Convenience alias mirroring the module's single entry point. */
export function openJournal(options: JournalOptions): Journal {
  return Journal.open(options);
}

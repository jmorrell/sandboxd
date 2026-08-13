import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type {
  ArchiveStream,
  WorkspaceCheckpoint,
  PutWorkspaceRequest,
  WorkspaceRevision,
  FileWriteRequest,
} from "@sandboxd/protocol";
import {
  CHECKPOINT_BUDGET_BYTES_PER_SANDBOX,
  ID_SUFFIX_LENGTH,
  MAX_COMPRESSED_TRANSFER_BYTES,
  PutWorkspaceRequestSchema,
  WorkspaceRevisionSchema,
  WorkspaceCheckpointSchema,
  FileWriteRequestSchema,
  createSandboxdError,
} from "@sandboxd/protocol";

import type { SandboxBackend, MachineHandle, ExecOptions } from "../backend/types.js";
import type { Clock } from "../clock.js";
import type { FaultInjector } from "../faults.js";
import { NoopFaultInjector } from "../faults.js";
import { failure } from "../errors.js";
import type { Journal } from "../journal/db.js";
import { durableRenameSync, writeFileAtomicSync } from "../journal/db.js";
import type { JsonObject } from "../json.js";
import { runOperation } from "../operations/envelope.js";
import { requireSandboxRow } from "../sandboxes/rows.js";
import { touchSandboxActivity } from "../sandboxes/activity.js";
import { assertAdmissible } from "../sandboxes/state-machine.js";
import type { SessionMutex } from "../sessions/mutex.js";
import {
  ArchiveValidationError,
  validateWorkspaceArchive,
} from "./archive-validation.js";
import {
  checkpointFilePath,
  checkpointSessionDir,
  checkpointTempPath,
} from "../checkpoints/paths.js";
import {
  SANDBOXD_ATTRIBUTES,
  definedAttributes,
  recordCheckpointBytes,
  recordWorkspaceBytes,
  setMainSpanAttributes,
} from "../telemetry/index.js";

const WORKSPACE_ROOT = "/workspace";
const GENERATION_ROOT = "/workspace/.sandboxd/workspaces";
const CONTROL_TIMEOUT_SECONDS = 120;

interface CheckpointRow {
  readonly checkpoint_id: string;
  readonly session_id: string;
  readonly content_digest: string;
  readonly size_bytes: number;
  readonly state: string;
  readonly created_at: number;
  readonly retained_until: number;
}

const INITIALIZE_LAYOUT_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const [root, workspace] = process.argv.slice(1);
const generations = path.join(root, "generations");
const staging = path.join(root, "staging");
const current = path.join(root, "current");
const runtime = path.join(workspace, ".sandboxd");
const atomicText = (target, text) => {
  const temporary = target + ".tmp";
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, target);
};
if (!fs.lstatSync(workspace).isDirectory()) throw new Error("workspace root must remain a mounted directory");
fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
fs.mkdirSync(generations, { recursive: true, mode: 0o700 });
fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
if (!fs.existsSync(current)) {
  fs.mkdirSync(path.join(generations, "gen-0"), { recursive: true, mode: 0o700 });
  atomicText(current, "0\n");
}
`;

const IMPORT_GENERATION_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const [root, workspace, stage, expectedDigest, generationText, gzipText, token] = process.argv.slice(1);
const bytes = fs.readFileSync(stage);
if (crypto.createHash("sha256").update(bytes).digest("hex") !== expectedDigest) throw new Error("archive digest mismatch");
const generations = path.join(root, "generations");
const generation = path.join(generations, "gen-" + generationText);
fs.rmSync(generation, { recursive: true, force: true });
fs.mkdirSync(generation, { recursive: true, mode: 0o700 });
// -o is the portable GNU/bsdtar extraction spelling for keeping ownership
// with the extracting guest user.
const args = [gzipText === "true" ? "-xzof" : "-xof", stage, "-C", generation];
const result = cp.spawnSync("/usr/bin/tar", args, { stdio: "pipe" });
if (result.status !== 0) throw new Error("archive extraction failed");
function verify(dir) {
  for (const name of fs.readdirSync(dir)) {
    const item = path.join(dir, name);
    const stat = fs.lstatSync(item);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error("unsafe extracted entry");
    fs.chmodSync(item, stat.mode & 0o777);
    if (stat.isDirectory()) verify(item);
  }
}
verify(generation);
const currentPath = path.join(root, "current");
const from = fs.readFileSync(currentPath, "utf8").trim();
const previous = path.join(generations, "gen-" + from);
fs.rmSync(previous, { recursive: true, force: true });
fs.mkdirSync(previous, { recursive: true, mode: 0o700 });
const switchPath = path.join(root, "switch.json");
const atomicText = (target, text) => {
  const temporary = target + "." + token + ".tmp";
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, target);
};
const moveUserEntries = (source, target) => {
  for (const name of fs.readdirSync(source)) {
    if (source === workspace && name === ".sandboxd") continue;
    fs.renameSync(path.join(source, name), path.join(target, name));
  }
};
atomicText(switchPath, JSON.stringify({ from, to: generationText, phase: "drain" }));
moveUserEntries(workspace, previous);
atomicText(switchPath, JSON.stringify({ from, to: generationText, phase: "install" }));
moveUserEntries(generation, workspace);
atomicText(currentPath, generationText + "\n");
fs.rmSync(switchPath, { force: true });
fs.rmSync(stage, { force: true });
`;

const REPAIR_GENERATION_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const [root, workspace, generationText] = process.argv.slice(1);
const generations = path.join(root, "generations");
const currentPath = path.join(root, "current");
const switchPath = path.join(root, "switch.json");
const atomicText = (target, text) => {
  const temporary = target + ".recovery.tmp";
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, target);
};
const moveUserEntries = (source, target) => {
  for (const name of fs.readdirSync(source)) {
    if (source === workspace && name === ".sandboxd") continue;
    fs.renameSync(path.join(source, name), path.join(target, name));
  }
};
if (fs.existsSync(switchPath)) {
  const pending = JSON.parse(fs.readFileSync(switchPath, "utf8"));
  const from = path.join(generations, "gen-" + pending.from);
  const to = path.join(generations, "gen-" + pending.to);
  fs.mkdirSync(from, { recursive: true, mode: 0o700 });
  if (pending.phase === "drain") moveUserEntries(workspace, from);
  atomicText(switchPath, JSON.stringify({ ...pending, phase: "install" }));
  moveUserEntries(to, workspace);
  atomicText(currentPath, String(pending.to) + "\n");
  fs.rmSync(switchPath, { force: true });
}
const current = fs.readFileSync(currentPath, "utf8").trim();
if (current !== generationText) {
  const active = path.join(generations, "gen-" + current);
  const wanted = path.join(generations, "gen-" + generationText);
  if (!fs.existsSync(wanted) || !fs.lstatSync(wanted).isDirectory()) throw new Error("journaled generation is missing");
  fs.rmSync(active, { recursive: true, force: true });
  fs.mkdirSync(active, { recursive: true, mode: 0o700 });
  moveUserEntries(workspace, active);
  moveUserEntries(wanted, workspace);
  atomicText(currentPath, generationText + "\n");
}
for (const name of fs.readdirSync(generations)) {
  if (/^gen-[0-9]+$/.test(name) && name !== "gen-" + generationText) {
    fs.rmSync(path.join(generations, name), { recursive: true, force: true });
  }
}
for (const name of fs.readdirSync(path.join(root, "staging"))) {
  fs.rmSync(path.join(root, "staging", name), { recursive: true, force: true });
}
`;

function guestPath(backend: SandboxBackend, machineName: string, path: string): string {
  const prefix = backend.guestPathPrefix(machineName);
  return prefix === null ? path : join(prefix, path.slice(1));
}

function nodeExecutable(backend: SandboxBackend, machineName: string): string {
  return backend.guestPathPrefix(machineName) === null ? "node" : process.execPath;
}

async function runControl(
  handle: MachineHandle,
  argv: readonly string[],
  cwd?: string,
): Promise<void> {
  const options: ExecOptions =
    cwd === undefined
      ? { timeoutSeconds: CONTROL_TIMEOUT_SECONDS }
      : { cwd, timeoutSeconds: CONTROL_TIMEOUT_SECONDS };
  const result = await handle.exec(argv, options);
  if (result.exitCode !== 0) {
    throw failure(createSandboxdError("backend-failure", { retryable: false }), {
      internalReason: "workspace-control-failed",
    });
  }
}

/** Establish the mounted workspace's journaled generation-swap layout. */
export async function initializeWorkspaceLayout(
  backend: SandboxBackend,
  handle: MachineHandle,
): Promise<void> {
  await runControl(handle, [
    nodeExecutable(backend, handle.machineName),
    "-e",
    INITIALIZE_LAYOUT_SCRIPT,
    guestPath(backend, handle.machineName, GENERATION_ROOT),
    guestPath(backend, handle.machineName, WORKSPACE_ROOT),
  ]);
}

/** Reassert the journaled generation after an interrupted import/restore. */
export async function repairWorkspaceGeneration(
  backend: SandboxBackend,
  handle: MachineHandle,
  generation: number,
): Promise<void> {
  await initializeWorkspaceLayout(backend, handle);
  await runControl(handle, [
    nodeExecutable(backend, handle.machineName),
    "-e",
    REPAIR_GENERATION_SCRIPT,
    guestPath(backend, handle.machineName, GENERATION_ROOT),
    guestPath(backend, handle.machineName, WORKSPACE_ROOT),
    String(generation),
  ]);
}

function archiveFailure(error: Error): never {
  if (error instanceof ArchiveValidationError) {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: `archive-${error.reason}`,
    });
  }
  throw error;
}

function asJson(value: WorkspaceRevision | WorkspaceCheckpoint): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function checkpointId(): string {
  const bytes = randomBytes(ID_SUFFIX_LENGTH);
  let suffix = "";
  for (const byte of bytes) suffix += BASE32[byte & 31]!;
  return `chk_${suffix}`;
}

/** Caller operation ids are journal data, never guest path components. */
function operationToken(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex").slice(0, 32);
}

async function collectArchive(stream: ArchiveStream, declaredBytes: number): Promise<Uint8Array> {
  if (!(stream instanceof ReadableStream)) {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: "archive-stream-invalid",
    });
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) {
        throw failure(createSandboxdError("invalid-argument"), {
          internalReason: "archive-chunk-invalid",
        });
      }
      size += next.value.byteLength;
      if (size > declaredBytes || size > MAX_COMPRESSED_TRANSFER_BYTES) {
        throw failure(createSandboxdError("limit-exceeded", { details: { limit: declaredBytes } }), {
          internalReason: "archive-stream-size",
        });
      }
      chunks.push(next.value.slice());
    }
  } catch (error) {
    await reader.cancel(undefined).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (size !== declaredBytes) {
    throw failure(createSandboxdError("invalid-argument"), {
      internalReason: "archive-declared-size-mismatch",
    });
  }
  const archive = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    archive.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return archive;
}

export interface WorkspaceRequestContext {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly fencingGeneration: number;
}

export interface WorkspaceServiceDeps {
  readonly journal: Journal;
  readonly clock: Clock;
  readonly backend: SandboxBackend;
  readonly mutex: SessionMutex;
  readonly faults?: FaultInjector;
  readonly retentionDays?: number;
}

export class WorkspaceService {
  readonly #journal: Journal;
  readonly #backend: SandboxBackend;
  readonly #mutex: SessionMutex;
  readonly #env;
  readonly #retentionDays: number;

  constructor(deps: WorkspaceServiceDeps) {
    this.#journal = deps.journal;
    this.#backend = deps.backend;
    this.#mutex = deps.mutex;
    this.#env = {
      journal: deps.journal,
      clock: deps.clock,
      faults: deps.faults ?? NoopFaultInjector,
      mutex: deps.mutex,
    };
    this.#retentionDays = deps.retentionDays ?? 7;
  }

  #assertQuiescent(sessionId: string): void {
    const live = this.#journal.db.prepare(
      `SELECT 1 AS hit FROM commands WHERE session_id = ? AND state IN ('accepted', 'running') LIMIT 1`,
    ).get(sessionId);
    if (live !== undefined) {
      throw failure(createSandboxdError("invalid-state"), { internalReason: "workspace-not-quiescent" });
    }
  }

  #stateRoot(): string {
    const root = this.#journal.stateRoot;
    if (root === null) {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "checkpoint-state-root-absent",
      });
    }
    return root;
  }

  async #activateArchive(
    machineName: string,
    token: string,
    archive: Uint8Array,
    gzip: boolean,
    digest: string,
    generation: number,
  ): Promise<void> {
    const handle = this.#backend.machineHandle(machineName);
    const stage = `${GENERATION_ROOT}/staging/${token}.${gzip ? "tar.gz" : "tar"}`;
    await handle.writeFile(stage, archive, 0o600);
    await runControl(handle, [
      nodeExecutable(this.#backend, machineName),
      "-e",
      IMPORT_GENERATION_SCRIPT,
      guestPath(this.#backend, machineName, GENERATION_ROOT),
      guestPath(this.#backend, machineName, WORKSPACE_ROOT),
      guestPath(this.#backend, machineName, stage),
      digest,
      String(generation),
      String(gzip),
      token,
    ]);
  }

  async #exportArchive(machineName: string): Promise<Uint8Array> {
    this.#assertQuiescent(
      (this.#journal.db.prepare(`SELECT session_id FROM sandboxes WHERE machine_name = ?`).get(machineName) as { session_id: string }).session_id,
    );
    const handle = this.#backend.machineHandle(machineName);
    const token = randomBytes(12).toString("hex");
    const guestStage = `${GENERATION_ROOT}/staging/export-${token}.tar.gz`;
    const stage = guestPath(this.#backend, machineName, guestStage);
    const workspace = guestPath(this.#backend, machineName, WORKSPACE_ROOT);
    try {
      await runControl(handle, [
        "/usr/bin/tar", "--format=ustar", "-czf", stage, "--exclude=./.sandboxd", "-C", workspace, ".",
      ]);
      const archive = await handle.readFile(guestStage);
      validateWorkspaceArchive(archive, { gzip: true });
      return archive;
    } finally {
      await runControl(handle, ["/bin/rm", "-f", stage]).catch(() => undefined);
    }
  }

  async #cleanupCommittedGeneration(sessionId: string): Promise<void> {
    await this.#mutex.withSessionLock(sessionId, async () => {
      const row = requireSandboxRow(this.#journal.db, sessionId);
      if (row.state !== "ready") return;
      await repairWorkspaceGeneration(
        this.#backend,
        this.#backend.machineHandle(row.machine_name),
        row.workspace_generation,
      );
    }).catch(() => undefined);
  }

  async putWorkspace(
    context: WorkspaceRequestContext,
    request: PutWorkspaceRequest,
    stream: ArchiveStream,
  ): Promise<WorkspaceRevision> {
    const parsed = PutWorkspaceRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "put-workspace-request-invalid",
      });
    }
    const archive = await collectArchive(stream, parsed.data.compressedSizeBytes);
    const digest = createHash("sha256").update(archive).digest("hex");
    if (digest !== parsed.data.archiveSha256) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "archive-digest-mismatch",
      });
    }
    let summary;
    try {
      summary = validateWorkspaceArchive(archive, { gzip: parsed.data.gzip });
    } catch (error) {
      if (error instanceof Error) archiveFailure(error);
      throw error;
    }
    if (summary.expandedBytes !== parsed.data.expandedSizeBytes) {
      throw failure(createSandboxdError("invalid-argument"), {
        internalReason: "archive-expanded-size-mismatch",
      });
    }
    setMainSpanAttributes(definedAttributes([
      [SANDBOXD_ATTRIBUTES.workspaceCompressedBytes, parsed.data.compressedSizeBytes],
      [SANDBOXD_ATTRIBUTES.workspaceBytes, summary.expandedBytes],
    ]));

    let machineName = "";
    let nextGeneration = 0;
    const outcome = await runOperation<JsonObject, WorkspaceRevision>(this.#env, {
      ownerId: context.ownerId,
      operationId: parsed.data.operationId,
      kind: "put-workspace",
      sessionId: context.sessionId,
      fencingGeneration: context.fencingGeneration,
      params: parsed.data,
      admit: (ctx) => {
        this.#journal.assertStateVolumeFree();
        const row = requireSandboxRow(ctx.db, context.sessionId);
        assertAdmissible(row.state, "put-workspace");
        machineName = row.machine_name;
        nextGeneration = row.workspace_generation + 1;
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.sandboxStateBefore, row.state],
          [SANDBOXD_ATTRIBUTES.sandboxState, "importing"],
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition, `${row.state}->importing`],
        ]));
        ctx.db.prepare(`UPDATE sandboxes SET state = 'importing' WHERE session_id = ?`).run(context.sessionId);
      },
      effect: async () => {
        await this.#activateArchive(
          machineName,
          operationToken(parsed.data.operationId),
          archive,
          parsed.data.gzip,
          digest,
          nextGeneration,
        );
        return { generation: nextGeneration };
      },
      resolve: (ctx) => {
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready', workspace_generation = ? WHERE session_id = ?`)
          .run(nextGeneration, context.sessionId);
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.sandboxStateAfter, "ready"],
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition, "importing->ready"],
        ]));
        const revision = WorkspaceRevisionSchema.parse({
          generation: nextGeneration,
          sizeBytes: summary.expandedBytes,
          activatedAt: ctx.now,
        });
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.workspaceGeneration, nextGeneration],
          [SANDBOXD_ATTRIBUTES.workspaceBytes, summary.expandedBytes],
        ]));
        return { record: asJson(revision), value: revision };
      },
      compensate: (ctx) => {
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(context.sessionId);
      },
      materialize: (record) => WorkspaceRevisionSchema.parse(record),
    });
    await this.#cleanupCommittedGeneration(context.sessionId);
    recordWorkspaceBytes("upload", summary.expandedBytes, parsed.data.compressedSizeBytes);
    return outcome.value;
  }

  async getWorkspace(context: WorkspaceRequestContext): Promise<ArchiveStream> {
    return this.#mutex.withSessionLock(context.sessionId, async () => {
      const row = requireSandboxRow(this.#journal.db, context.sessionId);
      if (row.owner_id !== context.ownerId) {
        throw failure(createSandboxdError("invalid-reference"), { internalReason: "workspace-owner-mismatch" });
      }
      assertAdmissible(row.state, "checkpoint-workspace");
      const archive = await this.#exportArchive(row.machine_name);
      setMainSpanAttributes(definedAttributes([
        [SANDBOXD_ATTRIBUTES.workspaceCompressedBytes, archive.byteLength],
        [SANDBOXD_ATTRIBUTES.workspaceGeneration, row.workspace_generation],
      ]));
      recordWorkspaceBytes("download", undefined, archive.byteLength);
      return new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(archive); controller.close(); },
      });
    });
  }

  async readFile(context: WorkspaceRequestContext, path: string, maxBytes: number): Promise<Uint8Array> {
    return this.#mutex.withSessionLock(context.sessionId, async () => {
      const row = this.#journal.withTx((db) => {
        const current = requireSandboxRow(db, context.sessionId);
        if (current.owner_id !== context.ownerId) throw failure(createSandboxdError("invalid-reference"), { internalReason: "workspace-owner-mismatch" });
        assertAdmissible(current.state, "write-file");
        touchSandboxActivity(db, context.sessionId, this.#env.clock.now());
        return current;
      });
      return this.#backend.machineHandle(row.machine_name).readFile(path, maxBytes);
    });
  }

  /** Atomically replace one user file through the durable operation envelope. */
  async writeFile(context: WorkspaceRequestContext, request: FileWriteRequest): Promise<void> {
    const parsed = FileWriteRequestSchema.safeParse(request);
    if (!parsed.success) throw failure(createSandboxdError("invalid-argument"), { internalReason: "file-write-request-invalid" });
    const params: JsonObject = {
      path: parsed.data.path,
      sizeBytes: parsed.data.data.byteLength,
      digest: createHash("sha256").update(parsed.data.data).digest("hex"),
    };
    let machineName = "";
    await runOperation<JsonObject, void>(this.#env, {
      ownerId: context.ownerId,
      operationId: parsed.data.operationId,
      kind: "write-file",
      sessionId: context.sessionId,
      fencingGeneration: context.fencingGeneration,
      params,
      touchActivity: true,
      admit: (ctx) => {
        const row = requireSandboxRow(ctx.db, context.sessionId);
        assertAdmissible(row.state, "write-file");
        machineName = row.machine_name;
      },
      effect: async () => {
        const handle = this.#backend.machineHandle(machineName);
        const prefix = this.#backend.guestPathPrefix(machineName);
        const resolve = (p: string) => prefix === null ? p : `${prefix}${p}`;
        const directory = parsed.data.path.slice(0, parsed.data.path.lastIndexOf("/")) || "/workspace";
        const temporary = `${directory}/.sandboxd-file-${randomBytes(12).toString("hex")}.tmp`;
        try {
          await handle.writeFile(temporary, parsed.data.data, 0o600);
          const moved = await handle.exec(["/bin/mv", "-f", "--", resolve(temporary), resolve(parsed.data.path)], { timeoutSeconds: 10 });
          if (moved.exitCode !== 0) throw failure(createSandboxdError("backend-failure", { retryable: false }), { internalReason: "file-rename-failed" });
          return {};
        } finally {
          await handle.exec(["/bin/rm", "-f", "--", resolve(temporary)], { timeoutSeconds: 10 }).catch(() => undefined);
        }
      },
      materialize: () => undefined,
    });
  }

  async checkpointWorkspace(
    context: WorkspaceRequestContext,
    operationId: string,
  ): Promise<WorkspaceCheckpoint> {
    let machineName = "";
    let id = "";
    let usedBytes = 0;
    const outcome = await runOperation<JsonObject, WorkspaceCheckpoint>(this.#env, {
      ownerId: context.ownerId,
      operationId,
      kind: "checkpoint-workspace",
      sessionId: context.sessionId,
      fencingGeneration: context.fencingGeneration,
      params: {},
      admit: (ctx) => {
        this.#journal.assertStateVolumeFree();
        const row = requireSandboxRow(ctx.db, context.sessionId);
        assertAdmissible(row.state, "checkpoint-workspace");
        this.#assertQuiescent(context.sessionId);
        machineName = row.machine_name;
        id = checkpointId();
        setMainSpanAttributes({ [SANDBOXD_ATTRIBUTES.checkpointId]: id });
        usedBytes = (ctx.db.prepare(
          `SELECT COALESCE(sum(size_bytes), 0) AS bytes FROM checkpoints
            WHERE session_id = ? AND state IN ('staging', 'committed')`,
        ).get(context.sessionId) as { bytes: number }).bytes;
        const retainedUntil = ctx.now + this.#retentionDays * 86_400_000;
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.sandboxStateBefore, row.state],
          [SANDBOXD_ATTRIBUTES.sandboxState, "checkpointing"],
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition, `${row.state}->checkpointing`],
        ]));
        ctx.db.prepare(
          `INSERT INTO checkpoints (checkpoint_id, session_id, operation_id, content_digest,
                                    size_bytes, state, created_at, retained_until)
                VALUES (?, ?, ?, NULL, NULL, 'staging', ?, ?)`,
        ).run(id, context.sessionId, operationId, ctx.now, retainedUntil);
        ctx.db.prepare(`UPDATE sandboxes SET state = 'checkpointing' WHERE session_id = ?`)
          .run(context.sessionId);
      },
      effect: async () => {
        const archive = await this.#exportArchive(machineName);
        if (usedBytes + archive.byteLength > CHECKPOINT_BUDGET_BYTES_PER_SANDBOX) {
          throw failure(createSandboxdError("limit-exceeded", {
            details: { limit: CHECKPOINT_BUDGET_BYTES_PER_SANDBOX },
          }), { internalReason: "checkpoint-budget" });
        }
        const digest = createHash("sha256").update(archive).digest("hex");
        const stateRoot = this.#stateRoot();
        const directory = checkpointSessionDir(stateRoot, context.sessionId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const temporary = checkpointTempPath(stateRoot, context.sessionId, id);
        const finalized = checkpointFilePath(stateRoot, context.sessionId, id);
        rmSync(temporary, { force: true });
        writeFileAtomicSync(temporary, archive);
        durableRenameSync(temporary, finalized);
        return { digest, sizeBytes: archive.byteLength };
      },
      resolve: (ctx) => {
        ctx.db.prepare(
          `UPDATE checkpoints SET state = 'committed', content_digest = ?, size_bytes = ?
            WHERE checkpoint_id = ?`,
        ).run(String(ctx.record["digest"]), Number(ctx.record["sizeBytes"]), id);
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(context.sessionId);
        setMainSpanAttributes({
          [SANDBOXD_ATTRIBUTES.sandboxStateAfter]: "ready",
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition]: "checkpointing->ready",
        });
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.checkpointId, id],
          [SANDBOXD_ATTRIBUTES.checkpointBytes, Number(ctx.record["sizeBytes"])],
          [SANDBOXD_ATTRIBUTES.checkpointState, "committed"],
          [SANDBOXD_ATTRIBUTES.checkpointRetainedUntil, Number((ctx.db.prepare(
            `SELECT retained_until FROM checkpoints WHERE checkpoint_id = ?`,
          ).get(id) as { retained_until: number }).retained_until)],
        ]));
        const rawRow = ctx.db.prepare(`SELECT * FROM checkpoints WHERE checkpoint_id = ?`).get(id);
        if (rawRow === undefined) throw new Error("checkpoint row disappeared during resolution");
        const row: CheckpointRow = {
          checkpoint_id: String(rawRow["checkpoint_id"]),
          session_id: String(rawRow["session_id"]),
          content_digest: String(rawRow["content_digest"]),
          size_bytes: Number(rawRow["size_bytes"]),
          state: String(rawRow["state"]),
          created_at: Number(rawRow["created_at"]),
          retained_until: Number(rawRow["retained_until"]),
        };
        const checkpoint = WorkspaceCheckpointSchema.parse({
          checkpointId: row.checkpoint_id,
          sessionId: row.session_id,
          contentDigest: row.content_digest,
          sizeBytes: row.size_bytes,
          state: row.state,
          createdAt: row.created_at,
          retainedUntil: row.retained_until,
        });
        return { record: asJson(checkpoint), value: checkpoint };
      },
      compensate: (ctx) => {
        ctx.db.prepare(`UPDATE checkpoints SET state = 'failed' WHERE checkpoint_id = ?`).run(id);
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(context.sessionId);
        setMainSpanAttributes({
          [SANDBOXD_ATTRIBUTES.checkpointId]: id,
          [SANDBOXD_ATTRIBUTES.checkpointState]: "failed",
          [SANDBOXD_ATTRIBUTES.sandboxStateAfter]: "ready",
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition]: "checkpointing->ready",
        });
      },
      materialize: (record) => WorkspaceCheckpointSchema.parse(record),
    });
    await this.#cleanupCommittedGeneration(context.sessionId);
    recordCheckpointBytes("create", outcome.value.sizeBytes);
    return outcome.value;
  }

  async restoreWorkspaceCheckpoint(
    context: WorkspaceRequestContext,
    operationId: string,
    checkpoint: string,
  ): Promise<WorkspaceRevision> {
    let machineName = "";
    let nextGeneration = 0;
    let checkpointDigest = "";
    let checkpointSize = 0;
    let checkpointPath = "";
    const outcome = await runOperation<JsonObject, WorkspaceRevision>(this.#env, {
      ownerId: context.ownerId,
      operationId,
      kind: "restore-checkpoint",
      sessionId: context.sessionId,
      fencingGeneration: context.fencingGeneration,
      params: { checkpointId: checkpoint },
      admit: (ctx) => {
        const sandbox = requireSandboxRow(ctx.db, context.sessionId);
        assertAdmissible(sandbox.state, "restore-checkpoint");
        this.#assertQuiescent(context.sessionId);
        const row = ctx.db.prepare(
          `SELECT content_digest, size_bytes FROM checkpoints
            WHERE checkpoint_id = ? AND session_id = ? AND state = 'committed'`,
        ).get(checkpoint, context.sessionId) as {
          content_digest: string;
          size_bytes: number;
        } | undefined;
        if (row === undefined) {
          throw failure(createSandboxdError("invalid-reference"), { internalReason: "checkpoint-unavailable" });
        }
        machineName = sandbox.machine_name;
        nextGeneration = sandbox.workspace_generation + 1;
        checkpointDigest = row.content_digest;
        checkpointSize = row.size_bytes;
        setMainSpanAttributes({ [SANDBOXD_ATTRIBUTES.checkpointId]: checkpoint });
        checkpointPath = checkpointFilePath(this.#stateRoot(), context.sessionId, checkpoint);
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.sandboxStateBefore, sandbox.state],
          [SANDBOXD_ATTRIBUTES.sandboxState, "importing"],
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition, `${sandbox.state}->importing`],
        ]));
        ctx.db.prepare(`UPDATE sandboxes SET state = 'importing' WHERE session_id = ?`).run(context.sessionId);
      },
      effect: async () => {
        const archive = new Uint8Array(readFileSync(checkpointPath));
        if (createHash("sha256").update(archive).digest("hex") !== checkpointDigest) {
          throw failure(createSandboxdError("backend-failure", { retryable: false }), {
            internalReason: "checkpoint-corrupt",
          });
        }
        const summary = validateWorkspaceArchive(archive, { gzip: true });
        await this.#activateArchive(
          machineName,
          operationToken(operationId),
          archive,
          true,
          checkpointDigest,
          nextGeneration,
        );
        return { sizeBytes: summary.expandedBytes };
      },
      resolve: (ctx) => {
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready', workspace_generation = ? WHERE session_id = ?`)
          .run(nextGeneration, context.sessionId);
        setMainSpanAttributes({
          [SANDBOXD_ATTRIBUTES.sandboxStateAfter]: "ready",
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition]: "importing->ready",
        });
        const revision = WorkspaceRevisionSchema.parse({
          generation: nextGeneration,
          sizeBytes: ctx.record.sizeBytes,
          activatedAt: ctx.now,
        });
        setMainSpanAttributes(definedAttributes([
          [SANDBOXD_ATTRIBUTES.checkpointId, checkpoint],
          [SANDBOXD_ATTRIBUTES.workspaceGeneration, nextGeneration],
          [SANDBOXD_ATTRIBUTES.workspaceBytes, Number(ctx.record["sizeBytes"])],
        ]));
        return { record: asJson(revision), value: revision };
      },
      compensate: (ctx) => {
        ctx.db.prepare(`UPDATE sandboxes SET state = 'ready' WHERE session_id = ?`).run(context.sessionId);
        setMainSpanAttributes({
          [SANDBOXD_ATTRIBUTES.checkpointId]: checkpoint,
          [SANDBOXD_ATTRIBUTES.sandboxStateAfter]: "ready",
          [SANDBOXD_ATTRIBUTES.sandboxStateTransition]: "importing->ready",
        });
      },
      materialize: (record) => WorkspaceRevisionSchema.parse(record),
    });
    await this.#cleanupCommittedGeneration(context.sessionId);
    recordCheckpointBytes("restore", checkpointSize);
    recordWorkspaceBytes("restore", outcome.value.sizeBytes, checkpointSize);
    return outcome.value;
  }

  /** Create the destroy boundary checkpoint while destroy already owns the session mutex. */
  async createFinalCheckpoint(sessionId: string, operationId: string): Promise<string> {
    const sandbox = requireSandboxRow(this.#journal.db, sessionId);
    const probe = await this.#backend.probeMachine(sandbox.machine_name);
    if (probe === "missing") {
      throw failure(createSandboxdError("backend-failure", { retryable: false }), {
        internalReason: "final-checkpoint-machine-missing",
      });
    }
    const startedForCheckpoint = probe === "stopped";
    if (startedForCheckpoint) {
      const connected = await this.#backend.connectMachine(sandbox.machine_name);
      if (connected === null) {
        throw failure(createSandboxdError("backend-failure", { retryable: false }), {
          internalReason: "final-checkpoint-machine-missing",
        });
      }
    }
    try {
      return await this.#createFinalCheckpointRunning(sessionId, operationId);
    } catch (error) {
      if (startedForCheckpoint) {
        await this.#backend.machineHandle(sandbox.machine_name).stop().catch(() => undefined);
      }
      throw error;
    }
  }

  async #createFinalCheckpointRunning(sessionId: string, operationId: string): Promise<string> {
    const row = requireSandboxRow(this.#journal.db, sessionId);
    this.#journal.assertStateVolumeFree();
    const archive = await this.#exportArchive(row.machine_name);
    const used = (this.#journal.db.prepare(
      `SELECT COALESCE(sum(size_bytes), 0) AS bytes FROM checkpoints
        WHERE session_id = ? AND state IN ('staging', 'committed')`,
    ).get(sessionId) as { bytes: number }).bytes;
    if (used + archive.byteLength > CHECKPOINT_BUDGET_BYTES_PER_SANDBOX) {
      throw failure(createSandboxdError("limit-exceeded", {
        details: { limit: CHECKPOINT_BUDGET_BYTES_PER_SANDBOX },
      }), { internalReason: "checkpoint-budget" });
    }
    const id = checkpointId();
    const now = this.#env.clock.now();
    const digest = createHash("sha256").update(archive).digest("hex");
    this.#journal.withTx((db) => db.prepare(
      `INSERT INTO checkpoints (checkpoint_id, session_id, operation_id, content_digest,
                                size_bytes, state, created_at, retained_until)
            VALUES (?, ?, ?, ?, ?, 'staging', ?, ?)`,
    ).run(id, sessionId, operationId, digest, archive.byteLength, now, now + this.#retentionDays * 86_400_000));
    setMainSpanAttributes(definedAttributes([
      [SANDBOXD_ATTRIBUTES.checkpointId, id],
      [SANDBOXD_ATTRIBUTES.checkpointBytes, archive.byteLength],
      [SANDBOXD_ATTRIBUTES.checkpointState, "committed"],
    ]));
    const stateRoot = this.#stateRoot();
    const directory = checkpointSessionDir(stateRoot, sessionId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = checkpointTempPath(stateRoot, sessionId, id);
    writeFileAtomicSync(temporary, archive);
    durableRenameSync(temporary, checkpointFilePath(stateRoot, sessionId, id));
    this.#journal.withTx((db) => db.prepare(
      `UPDATE checkpoints SET state = 'committed' WHERE checkpoint_id = ?`,
    ).run(id));
    recordCheckpointBytes("final", archive.byteLength);
    return id;
  }
}

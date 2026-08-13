import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";

import type {
  ClientControl,
  ClientOpenedSandbox,
  ClientSession,
} from "@sandboxd/client";
import type {
  SandboxInfo,
  SandboxState,
  SandboxSummary,
  SandboxTags,
} from "@sandboxd/protocol";

import type {
  SandboxdPluginConnection,
  SandboxdPluginDependencies,
} from "./plugin.js";
import { buildWorkspaceArchive } from "./workspace-archive.js";

const ARCHIVE_CHUNK_BYTES = 256 * 1024;

export const SANDBOXD_MANAGED_BY_TAG = "managed-by";
export const SANDBOXD_PROJECT_TAG = "opencode.project-id";
export const SANDBOXD_SESSION_TAG = "opencode.session-id";
export const SANDBOXD_MANAGED_BY = "opencode";

export interface ManagedSandbox {
  readonly session: ClientSession;
  readonly info: SandboxInfo;
  readonly summary?: SandboxSummary;
  readonly tags: SandboxTags;
}

export interface SandboxSessionContext {
  readonly projectId: string;
  readonly sessionId: string;
  readonly worktree?: string;
}

/**
 * Resolves one durable sandbox for an OpenCode session.
 *
 * The daemon's tags are the only durable association. The in-flight map is
 * deliberately ephemeral: it prevents two simultaneous tool calls from
 * provisioning twice, but it is never used to discover a sandbox after the
 * plugin is reloaded.
 */
export class SandboxdSessionManager {
  readonly #dependencies: SandboxdPluginDependencies;
  readonly #connection: SandboxdPluginConnection;
  readonly #inflight = new Map<string, Promise<ManagedSandbox>>();
  #controlPromise: Promise<ClientControl> | undefined;
  #closed = false;

  constructor(
    dependencies: SandboxdPluginDependencies,
    connection: SandboxdPluginConnection,
  ) {
    this.#dependencies = dependencies;
    this.#connection = connection;
  }

  get connection(): SandboxdPluginConnection {
    return this.#connection;
  }

  async get(context: SandboxSessionContext): Promise<ManagedSandbox> {
    if (this.#closed) throw new Error("sandboxd OpenCode plugin is disposed");
    const key = `${context.projectId}\u0000${context.sessionId}`;
    const pending = this.#inflight.get(key);
    if (pending !== undefined) return pending;

    const promise = this.#get(context).finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, promise);
    return promise;
  }

  async destroy(context: SandboxSessionContext): Promise<boolean> {
    if (this.#closed) return false;
    const control = await this.control();
    const tags = tagsFor(context);
    const matches = await control.listSandboxes({ tags });
    if (matches.length > 1) {
      throw new Error(`sandboxd found multiple sandboxes for OpenCode session ${context.sessionId}`);
    }
    const summary = matches[0];
    if (summary === undefined || summary.state === "destroyed") return false;

    const opened = await control.open(summary.sessionId);
    await opened.session.destroy({
      operationId: operationId("destroy", context),
      // Session deletion is an explicit lifecycle action and therefore keeps
      // the normal final-checkpoint behavior.
      discardWorkspace: false,
    });
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#connection.close();
  }

  async #get(context: SandboxSessionContext): Promise<ManagedSandbox> {
    const control = await this.control();
    const tags = tagsFor(context);
    const matches = await control.listSandboxes({ tags });
    if (matches.length > 1) {
      throw new Error(`sandboxd found multiple sandboxes for OpenCode session ${context.sessionId}`);
    }

    const summary = matches[0];
    if (summary !== undefined && summary.state !== "destroyed") {
      const opened = await control.open(summary.sessionId);
      const info = await this.#startIfStopped(opened, context);
      if (info.workspaceGeneration === 0) {
        await this.#materialize(opened.session, context);
        return { session: opened.session, info: { ...info, workspaceGeneration: 1 }, summary, tags };
      }
      return { session: opened.session, info, summary, tags };
    }
    if (summary !== undefined) {
      throw new Error(`sandboxd sandbox ${summary.sessionId} has already been destroyed`);
    }

    // Build before admission so an unreadable/non-directory worktree does not
    // consume a sandbox. Existing generation-0 sandboxes are retried below.
    const archive = this.#buildArchive(context);
    const created = await control.create({
      operationId: operationId("create", context),
      description: descriptionFor(context),
      tags,
      ttlSeconds: 30 * 24 * 60 * 60,
    });
    await this.#materialize(created.session, context, archive);
    return { session: created.session, info: { ...created.info, workspaceGeneration: 1 }, tags };
  }

  #buildArchive(context: SandboxSessionContext) {
    if (context.worktree === undefined || context.worktree.length === 0 || !statSync(context.worktree).isDirectory()) {
      throw new Error("OpenCode project worktree is unavailable for sandbox materialization");
    }
    return buildWorkspaceArchive(context.worktree);
  }

  async #materialize(session: ClientSession, context: SandboxSessionContext, archive = this.#buildArchive(context)): Promise<void> {
    await session.putWorkspace({
      operationId: operationId("workspace", context),
      archiveSha256: archive.archiveSha256,
      compressedSizeBytes: archive.compressedSizeBytes,
      expandedSizeBytes: archive.expandedSizeBytes,
      gzip: true,
    }, archiveStream(archive.archive));
  }

  async #startIfStopped(
    opened: ClientOpenedSandbox,
    context: SandboxSessionContext,
  ): Promise<SandboxInfo> {
    if (opened.info.state === "stopped") {
      // A sandbox can be stopped and started repeatedly. Each start is a new
      // lifecycle operation; replaying the first start operation would return
      // its old result instead of waking the machine again.
      return opened.session.start(startOperationId(context));
    }
    if (isReadyForCommands(opened.info.state)) return opened.info;
    throw new Error(
      `sandboxd sandbox ${opened.info.sessionId} is not ready for commands (state: ${opened.info.state})`,
    );
  }

  async control(): Promise<ClientControl> {
    if (this.#closed) throw new Error("sandboxd OpenCode plugin is disposed");
    if (this.#controlPromise !== undefined) return this.#controlPromise;
    const promise = (async () => {
      const grant = this.#dependencies.readGrant(this.#dependencies.env);
      return this.#connection.authenticate(grant);
    })();
    this.#controlPromise = promise.catch((error) => {
      this.#controlPromise = undefined;
      throw error;
    });
    return this.#controlPromise;
  }
}

export function archiveStream(archive: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= archive.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + ARCHIVE_CHUNK_BYTES, archive.byteLength);
      controller.enqueue(archive.subarray(offset, end));
      offset = end;
    },
  });
}

export function tagsFor(context: SandboxSessionContext): SandboxTags {
  return {
    [SANDBOXD_MANAGED_BY_TAG]: SANDBOXD_MANAGED_BY,
    [SANDBOXD_PROJECT_TAG]: boundedTagValue(context.projectId),
    [SANDBOXD_SESSION_TAG]: boundedTagValue(context.sessionId),
  };
}

export function descriptionFor(context: SandboxSessionContext): string {
  return `OpenCode sandbox for session ${context.sessionId} (project ${context.projectId})`;
}

export function operationId(
  kind: "create" | "start" | "destroy" | "command" | "workspace",
  context: SandboxSessionContext,
): string {
  const digest = createHash("sha256")
    .update(`${context.projectId}\u0000${context.sessionId}`)
    .digest("hex");
  return `opencode.${kind}.${digest}`;
}

export function commandOperationId(context: SandboxSessionContext): string {
  return `opencode.command.${contextDigest(context).slice(0, 16)}.${randomUUID()}`;
}

export function startOperationId(context: SandboxSessionContext): string {
  return `opencode.start.${contextDigest(context).slice(0, 16)}.${randomUUID()}`;
}

function boundedTagValue(value: string): string {
  if (Buffer.byteLength(value, "utf8") <= 256) return value;
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function contextDigest(context: SandboxSessionContext): string {
  return createHash("sha256")
    .update(`${context.projectId}\u0000${context.sessionId}`)
    .digest("hex");
}

function isReadyForCommands(state: SandboxState): boolean {
  return state === "ready";
}

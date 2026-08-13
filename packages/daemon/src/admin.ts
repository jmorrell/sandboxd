/**
 * Daemon-side operator CLI.
 *
 * Fence advance is the operator's tool for
 * revoking write authority from *every* outstanding ref, including refs the
 * caller is holding. It intentionally runs directly against the journal and is
 * authorized by filesystem access to the 0700 state root rather than an RPC
 * capability.
 *
 * **Dev-only.** This tool assumes no daemon is concurrently writing: it opens
 * the journal itself and takes its own session mutex, which cannot coordinate
 * with a running daemon's mutex. Run it with
 * the daemon stopped, or accept that a concurrent operation may have been
 * admitted under the old generation moments earlier. Already-admitted
 * operations are allowed to finish.
 */

import { parseArgs } from "node:util";

import { SystemClock } from "./clock.js";
import { Journal } from "./journal/db.js";
import {
  prepareRepositoryImage,
  type ImagePlatform,
  type PreparedRepositoryImage,
} from "./images/prepare.js";
import { advanceFence } from "./refs/permissions.js";
import { SessionMutex } from "./sessions/mutex.js";
import { SandboxdException } from "./errors.js";

interface PrepareImageOptions {
  imageRepository?: string;
  platform?: ImagePlatform;
}

export interface AdminResult {
  readonly ok: boolean;
  readonly output: unknown;
}

export interface AdminDependencies {
  readonly prepareImage?: typeof prepareRepositoryImage;
}

export const ADMIN_USAGE = `sandboxd-admin <command> [options]

Commands:
  fence-advance --session <sessionId>   Increment a sandbox's fencing generation
  prepare-image --repository <path>     Build .sandbox/Dockerfile or root Dockerfile and return its pinned OCI image

Options:
  --state-root <path>         Defaults to $SANDBOXD_STATE_ROOT or ~/.local/state/sandboxd
  --default-image <digest>    Pinned fallback used when the repository has no supported Dockerfile
  --image-repository <name>   Registry repository to push a Dockerfile build (no tag/digest)
  --platform <platform>       linux/amd64 or linux/arm64; defaults to the host architecture
`;

export function defaultStateRoot(): string {
  return (
    process.env["SANDBOXD_STATE_ROOT"] ??
    `${process.env["HOME"] ?? "."}/.local/state/sandboxd`
  );
}

/**
 * Run one admin command. Returns a result rather than exiting, so it is
 * testable; {@link main} is the thin process wrapper.
 */
export async function runAdmin(
  argv: readonly string[],
  dependencies: AdminDependencies = {},
): Promise<AdminResult> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      session: { type: "string" },
      "state-root": { type: "string" },
      repository: { type: "string" },
      "default-image": { type: "string" },
      "image-repository": { type: "string" },
      platform: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    return { ok: true, output: ADMIN_USAGE };
  }

  if (command === "prepare-image") {
    const repositoryRoot = values.repository;
    const defaultImage = values["default-image"] ?? process.env["SANDBOXD_MACHINE_IMAGE"];
    if (repositoryRoot === undefined || repositoryRoot.length === 0) {
      return { ok: false, output: { error: "prepare-image requires --repository <path>" } };
    }
    if (defaultImage === undefined || defaultImage.length === 0) {
      return {
        ok: false,
        output: { error: "prepare-image requires --default-image or SANDBOXD_MACHINE_IMAGE" },
      };
    }
    try {
      const imageOptions: PrepareImageOptions = {};
      if (values["image-repository"] !== undefined) imageOptions.imageRepository = values["image-repository"];
      if (values.platform !== undefined) imageOptions.platform = values.platform as ImagePlatform;
      const prepared: PreparedRepositoryImage = await (
        dependencies.prepareImage ?? prepareRepositoryImage
      )({
        repositoryRoot,
        defaultImage,
        ...imageOptions,
      });
      return { ok: true, output: prepared };
    } catch (error) {
      return {
        ok: false,
        output: { error: error instanceof Error ? error.message : "image preparation failed" },
      };
    }
  }

  if (command !== "fence-advance") {
    return { ok: false, output: { error: `unknown command: ${command}` } };
  }

  const sessionId = values.session;
  if (sessionId === undefined || sessionId.length === 0) {
    return { ok: false, output: { error: "fence-advance requires --session <sessionId>" } };
  }

  const stateRoot = values["state-root"] ?? defaultStateRoot();
  const journal = Journal.open({ stateRoot });
  try {
    const generation = await advanceFence(
      { journal, clock: new SystemClock(), mutex: new SessionMutex() },
      sessionId,
    );
    return { ok: true, output: { sessionId, fencingGeneration: generation } };
  } catch (error) {
    // This local operator tool does not cross the protocol boundary, but still
    // reports only the stable error code.
    const code = error instanceof SandboxdException ? error.wire.code : "backend-failure";
    return { ok: false, output: { error: code } };
  } finally {
    journal.close();
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const result = await runAdmin(argv);
  const text = result.output instanceof Object ? JSON.stringify(result.output, null, 2) : String(result.output);
  if (result.ok) process.stdout.write(`${text}\n`);
  else process.stderr.write(`${text}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

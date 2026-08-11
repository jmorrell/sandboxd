#!/usr/bin/env node
/**
 * `sbx` — the milestone-one test CLI. SPEC.md §5 ("a small test CLI"), §1.
 *
 * Deliberately minimal: `node:util`'s `parseArgs`, no dependencies, JSON on
 * stdout, protocol errors as JSON on stderr with a non-zero exit. It exists to
 * drive the daemon by hand during development and to make the acceptance suite
 * reproducible from a shell — not to be a product surface.
 *
 * Refs are printed and accepted verbatim. That is a deliberate exception to
 * §6.1's "grants and refs appear only as 6-char hash prefixes", which governs
 * *logs*: a CLI that hid the ref it just minted would be useless, and the
 * value is already in the operator's terminal on the same trusted host (§2).
 */

import { parseArgs } from "node:util";

import type { CreateSandboxRequest } from "@sandboxd/protocol";

import type { ClientControl, ClientSession } from "./client.js";
import { asSandboxdError, connect, defaultSocketPath, readGrant } from "./client.js";

export const USAGE = `sbx <command> [options]

Commands:
  create [--cpus n] [--memory-mb n] [--storage-gb n] [--ttl-seconds n] [--preview]
  inspect <ref>
  stop <ref> [--operation-id id]
  start <ref> [--operation-id id]
  destroy <ref> [--operation-id id] [--discard-workspace]
  restore <ref>
  capabilities
  fence <sessionId>          (refused; see SPEC.md §8.7)

Options:
  --socket <path>        Defaults to <stateRoot>/rpc.sock
  --url <ws url>         Explicit URL, e.g. ws://127.0.0.1:7411 (§6.2 TCP mode)
  --operation-id <id>    Defaults to a generated id (§7: caller-supplied)

Environment:
  SANDBOXD_STATE_ROOT    Where the grant and socket live
  SANDBOXD_GRANT         Overrides the grant file
`;

export interface CliResult {
  readonly ok: boolean;
  readonly output: unknown;
}

/** §7: `operationId` is caller-supplied; the CLI generates one when omitted. */
function generateOperationId(command: string): string {
  return `sbx-${command}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

function requireRef(positionals: readonly string[], command: string): string {
  const ref = positionals[1];
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error(`${command} requires a ref argument`);
  }
  return ref;
}

async function sessionFor(control: ClientControl, ref: string): Promise<ClientSession> {
  const restored = await control.restore(ref);
  if (restored.kind !== "session") {
    throw new Error("that ref names a command, not a session");
  }
  return restored.session;
}

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliResult> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      socket: { type: "string" },
      url: { type: "string" },
      "operation-id": { type: "string" },
      cpus: { type: "string" },
      "memory-mb": { type: "string" },
      "storage-gb": { type: "string" },
      "ttl-seconds": { type: "string" },
      preview: { type: "boolean" },
      "discard-workspace": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    return { ok: true, output: USAGE };
  }

  // §8.7: fence advance is an operator action on the daemon's own state, not a
  // capability. Exposing it over RPC would be ambient authority to revoke all
  // authority, which §6 designs out.
  if (command === "fence") {
    return {
      ok: false,
      output: {
        error: "fence advance is not an RPC operation (SPEC.md §8.7)",
        hint: "run `sandboxd-admin fence-advance --session <sessionId>` on the daemon host",
      },
    };
  }

  const connection = connect({
    ...(values.url === undefined ? {} : { url: values.url }),
    ...(values.url === undefined
      ? { socketPath: values.socket ?? defaultSocketPath(env) }
      : {}),
  });

  try {
    const control = await connection.authenticate(readGrant(env));

    switch (command) {
      case "capabilities":
        return { ok: true, output: await connection.capabilities(control) };

      case "create": {
        const request: CreateSandboxRequest = {
          operationId: values["operation-id"] ?? generateOperationId("create"),
          resources: {
            cpus: toInt(values.cpus, 2),
            memoryMb: toInt(values["memory-mb"], 2048),
            storageGb: toInt(values["storage-gb"], 10),
          },
          ...(values["ttl-seconds"] === undefined
            ? {}
            : { ttlSeconds: toInt(values["ttl-seconds"], 14_400) }),
          ...(values.preview === true ? { ports: [{ guest: 8787 as const }] } : {}),
        };
        const created = await control.create(request);
        return {
          ok: true,
          output: { sessionRef: created.sessionRef, info: created.info },
        };
      }

      case "inspect": {
        const session = await sessionFor(control, requireRef(positionals, "inspect"));
        return { ok: true, output: await session.inspect() };
      }

      case "restore": {
        const restored = await control.restore(requireRef(positionals, "restore"));
        return { ok: true, output: { kind: restored.kind, info: restored.info } };
      }

      case "stop": {
        const session = await sessionFor(control, requireRef(positionals, "stop"));
        const operationId = values["operation-id"] ?? generateOperationId("stop");
        return { ok: true, output: await session.stop(operationId) };
      }

      case "start": {
        const session = await sessionFor(control, requireRef(positionals, "start"));
        const operationId = values["operation-id"] ?? generateOperationId("start");
        return { ok: true, output: await session.start(operationId) };
      }

      case "destroy": {
        const session = await sessionFor(control, requireRef(positionals, "destroy"));
        const result = await session.destroy({
          operationId: values["operation-id"] ?? generateOperationId("destroy"),
          ...(values["discard-workspace"] === true ? { discardWorkspace: true } : {}),
        });
        return { ok: true, output: result };
      }

      default:
        return { ok: false, output: { error: `unknown command: ${command}` } };
    }
  } catch (thrown) {
    // Any protocol error — however it arrived, wrapped or raw off a stub —
    // is printed as the structured payload; anything else is a client or
    // transport fault and keeps its own message.
    const wire = asSandboxdError(thrown);
    if (wire !== null) return { ok: false, output: wire };
    return {
      ok: false,
      output: { error: thrown instanceof Error ? thrown.message : "request failed" },
    };
  } finally {
    connection.close();
  }
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const result = await runCli(argv);
  const text =
    typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2);
  if (result.ok) process.stdout.write(`${text}\n`);
  else process.stderr.write(`${text}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

// Run when invoked directly (`sbx …`), stay inert when imported by a test.
if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  await main();
}

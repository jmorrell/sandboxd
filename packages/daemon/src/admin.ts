/**
 * `sandboxd-admin` — the daemon-side dev CLI. SPEC.md §8.7.
 *
 * §8.7: "`fence advance` (dev CLI) runs under the session mutex and increments
 * the generation."
 *
 * **Why this is not an RPC method.** Fence advance is the operator's tool for
 * revoking write authority from *every* outstanding ref, including refs the
 * caller is holding. Exposing it over the protocol would make it a capability
 * — and a capability that can revoke all capabilities is exactly the ambient
 * authority §6 designs out ("The ONLY ambient methods" is `authenticate`). So
 * it runs against the journal directly, as a process the operator starts,
 * authorized by filesystem access to the 0700 state root (§12) rather than by
 * a grant.
 *
 * **Dev-only.** This tool assumes no daemon is concurrently writing: it opens
 * the journal itself and takes its own session mutex, which cannot coordinate
 * with a running daemon's mutex (§8.1 declares a single writer). Run it with
 * the daemon stopped, or accept that a concurrent operation may have been
 * admitted under the old generation moments earlier — which §8.3 permits in
 * any case ("admitted operations finish").
 */

import { parseArgs } from "node:util";

import { SystemClock } from "./clock.js";
import { Journal } from "./journal/db.js";
import { advanceFence } from "./refs/permissions.js";
import { SessionMutex } from "./sessions/mutex.js";

export interface AdminResult {
  readonly ok: boolean;
  readonly output: unknown;
}

export const ADMIN_USAGE = `sandboxd-admin <command> [options]

Commands:
  fence-advance --session <sessionId>   Increment a sandbox's fencing generation (SPEC.md §8.7)

Options:
  --state-root <path>   Defaults to $SANDBOXD_STATE_ROOT or ~/.local/state/sandboxd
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
export async function runAdmin(argv: readonly string[]): Promise<AdminResult> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      session: { type: "string" },
      "state-root": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    return { ok: true, output: ADMIN_USAGE };
  }

  if (command !== "fence-advance") {
    return { ok: false, output: { error: `unknown command: ${command}` } };
  }

  const sessionId = values.session;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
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
    // Local operator tooling: the daemon's sanitization rules (§6.1) govern
    // what crosses the *wire*, and nothing here does.
    const code =
      typeof error === "object" && error !== null && "wire" in error
        ? (error as { wire: { code: string } }).wire.code
        : "backend-failure";
    return { ok: false, output: { error: code } };
  } finally {
    journal.close();
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const result = await runAdmin(argv);
  const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2);
  if (result.ok) process.stdout.write(`${text}\n`);
  else process.stderr.write(`${text}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

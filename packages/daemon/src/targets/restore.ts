/**
 * `SandboxControl.restore` semantics without the RPC wrapper.
 *
 * `restore` lives behind authentication.
 * A sturdy ref alone is necessary but not sufficient: the restored target's
 * stored `owner_id` must equal the authenticated principal. Every restore
 * failure — unknown, malformed, wrong owner, expired, revoked — returns the
 * single error `invalid-reference`. A stale fencing generation is not a
 * restore failure: the target restores with read-only attenuation.
 *
 * "Fresh" is literal: nothing is cached across restores, and the returned
 * target carries the ref's *stored* policy and generation. Attenuation stays
 * dynamic — the target compares against the live generation on every call — so
 * a fence bump between restore and use is honoured without re-restoring.
 */

import type { CommandInfo, SandboxInfo } from "@sandboxd/protocol";
import { createSandboxdError } from "@sandboxd/protocol";

import { requireCommandRow, toCommandInfo } from "../commands/rows.js";
import { failure } from "../errors.js";
import { resolveRef } from "../refs/sturdy-refs.js";
import { requireSandboxRow, toSandboxInfo } from "../sandboxes/rows.js";
import { CommandTarget } from "./command-target.js";
import type { TargetContext } from "./session-target.js";
import { SessionTarget } from "./session-target.js";

/**
 * The daemon-side shape of `RestoredTarget`. The RPC layer swaps these domain
 * targets for `RpcTarget` wrappers.
 */
export type RestoredTargetRecord =
  | { readonly kind: "session"; readonly session: SessionTarget; readonly info: SandboxInfo }
  | { readonly kind: "command"; readonly command: CommandTarget; readonly info: CommandInfo };

export interface RestoreDeps extends TargetContext {
  /** Epoch milliseconds, from the injected `Clock`. */
  readonly now: number;
}

export function restoreTarget(
  deps: RestoreDeps,
  refString: string,
  ownerId: string,
): RestoredTargetRecord {
  const db = deps.journal.db;
  // hash → owner → revocation → expiry, all failures identical.
  const ref = resolveRef(db, refString, ownerId, deps.now);

  if (ref.kind === "session") {
    const row = requireSandboxRow(db, ref.sessionId);
    const session = new SessionTarget(deps, {
      ownerId: ref.ownerId,
      sessionId: ref.sessionId,
      policy: ref.policy,
      refGeneration: ref.fencingGeneration,
    });
    return { kind: "session", session, info: toSandboxInfo(row) };
  }

  if (ref.commandId === null) {
    // A command ref without a command id cannot exist, so this is
    // corruption — still just an unusable reference to the caller.
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "command-ref-incomplete",
    });
  }

  const row = requireCommandRow(db, ref.commandId);
  if (row.session_id !== ref.sessionId) {
    throw failure(createSandboxdError("invalid-reference"), {
      internalReason: "command-session-mismatch",
    });
  }
  const command = new CommandTarget(deps, {
    ownerId: ref.ownerId,
    sessionId: ref.sessionId,
    commandId: ref.commandId,
    policy: ref.policy,
    refGeneration: ref.fencingGeneration,
  });
  return { kind: "command", command, info: toCommandInfo(row) };
}

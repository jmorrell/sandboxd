/**
 * Session and command targets, and `restore`. SPEC.md §6 key rules, §8.6,
 * §8.7.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Permission } from "@sandboxd/protocol";
import { CommandInfoSchema, PERMISSIONS, SandboxInfoSchema } from "@sandboxd/protocol";

import { SandboxdException } from "../src/errors.js";
import { advanceFence } from "../src/refs/permissions.js";
import { generateRefSecret, mintRef } from "../src/refs/sturdy-refs.js";
import { CommandTarget } from "../src/targets/command-target.js";
import { restoreTarget } from "../src/targets/restore.js";
import { SessionTarget, derivedCommandPolicy } from "../src/targets/session-target.js";
import type { LifecycleHarness } from "./lifecycle-harness.js";
import { OWNER, createLifecycleHarness, createRequest } from "./lifecycle-harness.js";

const COMMAND_ID = "cmd_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_COMMAND_ID = "cmd_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const ALL: Permission[] = [...PERMISSIONS];

let h: LifecycleHarness;
let sessionId: string;
let sessionRef: string;

beforeEach(async () => {
  h = createLifecycleHarness();
  const created = await h.service.create(OWNER, createRequest("op-create"));
  sessionId = created.sessionId;
  sessionRef = created.sessionRef;
});

afterEach(() => {
  h.dispose();
});

function ctx() {
  return { journal: h.journal, service: h.service };
}

function restore(ref: unknown = sessionRef, ownerId = OWNER) {
  return restoreTarget({ ...ctx(), now: h.clock.now() }, ref, ownerId);
}

function target(policy: readonly Permission[] = ALL, refGeneration = 1): SessionTarget {
  return new SessionTarget(ctx(), { ownerId: OWNER, sessionId, policy, refGeneration });
}

/** Insert a command row (the runtime arrives at step 5). */
function insertCommand(commandId: string, owningSession: string): void {
  h.journal.run(
    `INSERT INTO commands (command_id, session_id, operation_id, argv_json, cwd,
                           env_names_json, timeout_seconds, state, cancel_cause, exit_code,
                           reason_code, next_sequence, spool_bytes, earliest_retained_sequence,
                           created_at, started_at, ended_at)
          VALUES (?, ?, 'op-exec', '["true"]', '/workspace', '[]', 60, 'running', NULL, NULL,
                  NULL, 1, 0, 1, 10, 11, NULL)`,
    commandId,
    owningSession,
  );
}

async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    if (error instanceof SandboxdException) return error.wire.code;
    throw error;
  }
  return "ok";
}

// --------------------------------------------------------------------------
// create issues a usable ref
// --------------------------------------------------------------------------

describe("create issues a session ref (§8.2, §6)", () => {
  it("returns a ref that restores to a working session target", async () => {
    const restored = restore();
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");

    expect(SandboxInfoSchema.safeParse(restored.info).success).toBe(true);
    expect(restored.info.sessionId).toBe(sessionId);
    expect(await restored.session.inspect()).toEqual(restored.info);
    // §6: "milestone one issues full-permission session refs".
    expect([...restored.session.policy].sort()).toEqual([...ALL].sort());
  });

  it("mints a fresh equivalent ref on replay, not the same one (§8.2 [R2-12])", async () => {
    const replay = await h.service.create(OWNER, createRequest("op-create"));
    expect(replay.sessionId).toBe(sessionId);
    expect(replay.sessionRef).not.toBe(sessionRef);
    // Both work, and both name the same sandbox.
    for (const ref of [sessionRef, replay.sessionRef]) {
      const restored = restore(ref);
      expect(restored.kind).toBe("session");
      if (restored.kind === "session") {
        expect(restored.session.sessionId).toBe(sessionId);
      }
    }
  });

  it("a replay before any fence yields a fully usable ref", async () => {
    const replay = await h.service.create(OWNER, createRequest("op-create"));
    const restored = restore(replay.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");

    expect(restored.session.refGeneration).toBe(1);
    expect(await codeOf(restored.session.inspect())).toBe("ok");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("ok");
  });

  it("a replay after a fence advance must NOT resurrect write authority (§8.7)", async () => {
    // §8.7: write authority of *all* older refs "ends atomically with the
    // generation bump", and §7: an id is "never authority" — so replaying a
    // caller-supplied operationId cannot act as a re-grant.
    await advanceFence(h, sessionId);
    const replay = await h.service.create(OWNER, createRequest("op-create"));

    // The replay ref is equivalent to the ref the operation *originally*
    // returned: same policy, same generation — which is now stale.
    expect(replay.sessionRef).not.toBe(sessionRef);
    const restored = restore(replay.sessionRef);
    if (restored.kind !== "session") throw new Error("unreachable");
    expect(restored.session.refGeneration).toBe(1);

    // It restores, and reads work (§8.6: stale refs restore read-only)...
    expect(await codeOf(restored.session.inspect())).toBe("ok");
    // ...but every write is fenced, exactly like the pre-bump ref.
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");
    expect(await codeOf(restored.session.destroy({ operationId: "op-destroy" }))).toBe("fenced");

    const original = restore(sessionRef);
    if (original.kind !== "session") throw new Error("unreachable");
    expect(original.session.refGeneration).toBe(restored.session.refGeneration);
    expect([...restored.session.policy].sort()).toEqual([...original.session.policy].sort());
  });

  it("records the ref's authority in the descriptor, but never the ref itself", async () => {
    const descriptor = JSON.parse(
      h.journal.queryOne<{ result_json: string }>(
        `SELECT result_json FROM operations WHERE owner_id = ? AND operation_id = 'op-create'`,
        OWNER,
      )?.result_json ?? "{}",
    ) as Record<string, unknown>;

    expect(descriptor["sessionId"]).toBe(sessionId);
    expect(descriptor["refGeneration"]).toBe(1);
    expect([...(descriptor["refPolicy"] as string[])].sort()).toEqual([...ALL].sort());
    // §8.2 [R2-12]: the descriptor must not carry the secret.
    expect(JSON.stringify(descriptor)).not.toContain(sessionRef.slice(3));
  });
});

// --------------------------------------------------------------------------
// restore (§8.6)
// --------------------------------------------------------------------------

describe("restore (§8.6, §6 [R1-1])", () => {
  it("rejects a wrong-owner ref with the same error as an unknown one", async () => {
    const wrongOwner = JSON.stringify(
      ((): unknown => {
        try {
          restore(sessionRef, "someone-else");
        } catch (error) {
          return (error as SandboxdException).wire;
        }
        return null;
      })(),
    );
    const unknown = JSON.stringify(
      ((): unknown => {
        try {
          restore(generateRefSecret());
        } catch (error) {
          return (error as SandboxdException).wire;
        }
        return null;
      })(),
    );
    expect(wrongOwner).toBe(unknown);
    expect(wrongOwner).toContain("invalid-reference");
  });

  it("fails after destroy revokes the session's refs (§8.6 [rev-1])", async () => {
    expect(restore().kind).toBe("session");
    await h.service.destroy({
      ownerId: OWNER,
      sessionId,
      operationId: "op-destroy",
      fencingGeneration: 1,
      discardWorkspace: true,
    });
    expect(await codeOf(() => restore())).toBe("invalid-reference");
  });

  it("still resolves while the sandbox is only `destroying` (§8.5 [R1-4])", async () => {
    h.journal.run(`UPDATE sandboxes SET state = 'destroying' WHERE session_id = ?`, sessionId);
    // The destroying window is closed by admissibility, not by revocation.
    expect(restore().kind).toBe("session");
    expect(await codeOf((restore() as { session: SessionTarget }).session.inspect())).toBe("ok");
  });

  it("restores a command ref to a command target", () => {
    insertCommand(COMMAND_ID, sessionId);
    const minted = h.journal.withTx((db) =>
      mintRef(db, {
        kind: "command",
        sessionId,
        commandId: COMMAND_ID,
        ownerId: OWNER,
        policy: ["command.read", "command.cancel"],
        fencingGeneration: 1,
        now: h.clock.now(),
      }),
    );

    const restored = restore(minted.ref);
    expect(restored.kind).toBe("command");
    if (restored.kind !== "command") throw new Error("unreachable");
    expect(CommandInfoSchema.safeParse(restored.info).success).toBe(true);
    expect(restored.command.commandId).toBe(COMMAND_ID);
    expect(restored.info.sessionId).toBe(sessionId);
  });

  it("rejects a command ref whose command belongs to another session", () => {
    const otherSession = "sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    h.journal.run(
      `INSERT INTO sandboxes (session_id, display_name, machine_name, owner_id, state,
                              fencing_generation, workspace_generation, cpus, memory_mb,
                              storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
                              created_at, expires_at, destroyed_at, last_error_code)
            VALUES (?, 'other-otter-aaaa', 'sbx-other-otter-aaaa', ?, 'ready', 1, 0, 1, 512, 1,
                    NULL, NULL, 3600, 0, 99999999, NULL, NULL)`,
      otherSession,
      OWNER,
    );
    insertCommand(OTHER_COMMAND_ID, otherSession);

    const minted = h.journal.withTx((db) =>
      mintRef(db, {
        kind: "command",
        sessionId,
        commandId: OTHER_COMMAND_ID,
        ownerId: OWNER,
        policy: ["command.read"],
        fencingGeneration: 1,
        now: h.clock.now(),
      }),
    );
    expect(JSON.stringify(((): unknown => {
      try {
        restore(minted.ref);
      } catch (error) {
        return (error as SandboxdException).wire;
      }
      return null;
    })())).toContain("invalid-reference");
  });
});

// --------------------------------------------------------------------------
// §6: checked at every public method
// --------------------------------------------------------------------------

describe("permission enforcement at every method (§6 [R1-2])", () => {
  const lifecycleMethods: ReadonlyArray<[label: string, run: (t: SessionTarget) => Promise<unknown>]> = [
    ["stop", (t) => t.stop("op-stop")],
    ["start", (t) => t.start("op-start")],
    ["destroy", (t) => t.destroy({ operationId: "op-destroy" })],
  ];

  it.each(lifecycleMethods)("%s requires `lifecycle`", async (_label, run) => {
    // Never granted → invalid-reference (the flagged decision).
    expect(await codeOf(run(target(["inspect"])))).toBe("invalid-reference");
  });

  it("inspect requires `inspect`", async () => {
    expect(await codeOf(target(["lifecycle"]).inspect())).toBe("invalid-reference");
    expect(await codeOf(target(["inspect"]).inspect())).toBe("ok");
  });

  it("command() requires `command.read`", async () => {
    insertCommand(COMMAND_ID, sessionId);
    expect(await codeOf(target(["inspect"]).command(COMMAND_ID))).toBe("invalid-reference");
    await expect(target(["command.read"]).command(COMMAND_ID)).resolves.toBeInstanceOf(
      CommandTarget,
    );
  });

  it("rejects a malformed operationId with invalid-argument", async () => {
    expect(await codeOf(target().stop("a".repeat(200)))).toBe("invalid-argument");
  });

  it("reports the effective policy after attenuation", async () => {
    const full = target();
    expect([...full.effectivePolicy()].sort()).toEqual([...ALL].sort());
    await advanceFence(h, sessionId);
    expect([...full.effectivePolicy()].sort()).toEqual(
      ["command.read", "inspect", "workspace.read"].sort(),
    );
  });

  it("becomes unusable once the session row is pruned (§13)", async () => {
    const live = target();
    h.journal.run(`DELETE FROM sandboxes WHERE session_id = ?`, sessionId);
    expect(await codeOf(live.inspect())).toBe("invalid-reference");
    expect(() => live.liveGeneration()).toThrow(SandboxdException);
  });
});

// --------------------------------------------------------------------------
// §6: derived targets never exceed their parent
// --------------------------------------------------------------------------

describe("derived command targets (§6 [R1-2])", () => {
  beforeEach(() => {
    insertCommand(COMMAND_ID, sessionId);
  });

  it("narrows to the command permissions its parent actually holds", () => {
    expect(derivedCommandPolicy(ALL).sort()).toEqual(["command.cancel", "command.read"]);
    expect(derivedCommandPolicy(["command.read", "exec"])).toEqual(["command.read"]);
    expect(derivedCommandPolicy(["inspect"])).toEqual([]);
  });

  it("never grants a permission the session ref lacks", async () => {
    const parent = target(["inspect", "command.read"]);
    const command = await parent.command(COMMAND_ID);
    expect([...command.policy]).toEqual(["command.read"]);
    // The parent had no `command.cancel`, so the child cannot have gained it.
    expect(command.policy).not.toContain("command.cancel");
  });

  it("refuses a command belonging to another session (R1-2)", async () => {
    const otherSession = "sbx_cccccccccccccccccccccccccc";
    h.journal.run(
      `INSERT INTO sandboxes (session_id, display_name, machine_name, owner_id, state,
                              fencing_generation, workspace_generation, cpus, memory_mb,
                              storage_gb, preview_host_port, preview_guest_port, ttl_seconds,
                              created_at, expires_at, destroyed_at, last_error_code)
            VALUES (?, 'third-otter-aaaa', 'sbx-third-otter-aaaa', ?, 'ready', 1, 0, 1, 512, 1,
                    NULL, NULL, 3600, 0, 99999999, NULL, NULL)`,
      otherSession,
      OWNER,
    );
    insertCommand(OTHER_COMMAND_ID, otherSession);

    expect(await codeOf(target().command(OTHER_COMMAND_ID))).toBe("invalid-reference");
    // Same opaque answer as a command that does not exist at all.
    expect(await codeOf(target().command("cmd_zzzzzzzzzzzzzzzzzzzzzzzzzz"))).toBe(
      "invalid-reference",
    );
  });

  it("inspects the command it names", async () => {
    const command = await target().command(COMMAND_ID);
    const info = await command.inspect();
    expect(info.commandId).toBe(COMMAND_ID);
    expect(info.sessionId).toBe(sessionId);
    expect(info.state).toBe("running");
    expect(info.startedAt).toBe(11);
    expect(CommandInfoSchema.safeParse(info).success).toBe(true);
  });
});

// --------------------------------------------------------------------------
// §8.7 fencing, end to end
// --------------------------------------------------------------------------

describe("fencing attenuates live and restored targets (§8.7)", () => {
  it("a stale target keeps reads and loses writes without re-restoring", async () => {
    const live = target();
    await advanceFence(h, sessionId);

    // §8.7: "Restored targets re-read the generation at every admit, so a
    // stale in-memory target cannot mutate after a transfer."
    expect(await codeOf(live.inspect())).toBe("ok");
    expect(await codeOf(live.stop("op-stop"))).toBe("fenced");
    expect(await codeOf(live.start("op-start"))).toBe("fenced");
    expect(await codeOf(live.destroy({ operationId: "op-destroy" }))).toBe("fenced");
  });

  it("a stale ref still restores, read-only (§8.6)", async () => {
    await advanceFence(h, sessionId);
    const restored = restore();
    expect(restored.kind).toBe("session");
    if (restored.kind !== "session") throw new Error("unreachable");

    expect(restored.session.refGeneration).toBe(1);
    expect(await codeOf(restored.session.inspect())).toBe("ok");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("fenced");
  });

  it("de-authorizes session AND command refs atomically (§8.7)", async () => {
    insertCommand(COMMAND_ID, sessionId);
    const sessionTarget = target();
    const commandTarget = await sessionTarget.command(COMMAND_ID);
    const commandRef = h.journal.withTx((db) =>
      mintRef(db, {
        kind: "command",
        sessionId,
        commandId: COMMAND_ID,
        ownerId: OWNER,
        policy: ["command.read", "command.cancel"],
        fencingGeneration: 1,
        now: h.clock.now(),
      }),
    );

    expect(commandTarget.effectivePolicy().sort()).toEqual(["command.cancel", "command.read"]);

    await advanceFence(h, sessionId);

    // The live command target lost `command.cancel` — "`cancel` is a write".
    expect(commandTarget.effectivePolicy()).toEqual(["command.read"]);
    expect(await codeOf(commandTarget.inspect())).toBe("ok");
    // And so did a freshly restored command target from the old ref.
    const restored = restore(commandRef.ref);
    if (restored.kind !== "command") throw new Error("unreachable");
    expect(restored.command.effectivePolicy()).toEqual(["command.read"]);
    // The session ref lost its writes in the same instant.
    expect(await codeOf(sessionTarget.stop("op-stop"))).toBe("fenced");
  });

  it("a ref minted after the bump is current again", async () => {
    await advanceFence(h, sessionId);
    const fresh = h.journal.withTx((db) =>
      mintRef(db, {
        kind: "session",
        sessionId,
        ownerId: OWNER,
        policy: ALL,
        fencingGeneration: 2,
        now: h.clock.now(),
      }),
    );
    const restored = restore(fresh.ref);
    if (restored.kind !== "session") throw new Error("unreachable");
    expect(await codeOf(restored.session.stop("op-stop"))).toBe("ok");
  });
});

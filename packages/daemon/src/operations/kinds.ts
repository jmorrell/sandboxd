/**
 * The closed vocabulary for `operations.kind` / `operation_ledger.kind`
 * (SPEC.md §8.1).
 *
 * **Judgment call (flagged):** SPEC.md never enumerates the operation kinds.
 * This list is derived mechanically from §6's mutating protocol methods — the
 * ones that "carry `operationId`" per §8.2 — plus §8.7's `fence advance`,
 * which "runs under the session mutex" and is therefore an operation in the
 * §8.3 sense. Read-only methods (`inspect`, `command`, `events`, `preview`,
 * `getWorkspace`, `capabilities`) are absent because they take no
 * `operationId`.
 *
 * The vocabulary lives in the daemon, not in `@sandboxd/protocol`, because it
 * names *journal rows*, not wire values: no client ever sends or receives an
 * operation kind.
 */

import { z } from "zod";

export const OPERATION_KINDS = [
  /** `SandboxControl.create` (§6). Capability-producing (§8.2). */
  "create",
  /** `SandboxSession.exec` (§6). Capability-producing (§8.2). */
  "exec",
  /** `Command.cancel` (§6, §9.4). A write per §8.7. */
  "cancel",
  /** `SandboxSession.putWorkspace` (§6, §10.2). */
  "put-workspace",
  /** `SandboxSession.checkpointWorkspace` (§6, §10.3). */
  "checkpoint-workspace",
  /** `SandboxSession.restoreWorkspaceCheckpoint` (§6, §10.3). */
  "restore-checkpoint",
  /** `SandboxSession.stop` (§6, §9.4). */
  "stop",
  /** `SandboxSession.start` (§6). */
  "start",
  /** `SandboxSession.destroy` (§6, §8.5). */
  "destroy",
  /** The dev CLI's `fence advance` (§8.7). */
  "fence-advance",
  /**
   * Reserved for tests and the contract suite so they can exercise the §8.3
   * envelope without pretending to be a real protocol method.
   */
  "test-effect",
] as const;

export type OperationKind = (typeof OPERATION_KINDS)[number];

const OperationKindSchema = z.enum(OPERATION_KINDS);

export function isOperationKind<T>(value: T): value is T & OperationKind {
  return OperationKindSchema.safeParse(value).success;
}

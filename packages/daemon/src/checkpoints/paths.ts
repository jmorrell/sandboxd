/**
 * Where workspace checkpoints live on the host. SPEC.md §10.3, §8.4 pass 1.
 *
 * §10.3: "Flow: admit (`staging` row) → `getWorkspace` into
 * `checkpoints/<sessionId>/<checkpointId>.tar.gz.tmp` → hash → `fsync` file →
 * rename → `fsync` dir → resolve tx (`committed` + digest + size)."
 *
 * §8.4 pass 1 reads the same paths: "`staging` checkpoint rows whose finalized
 * file (named by `checkpoint_id`) exists and digest-verifies are adopted
 * `committed`; `staging` rows with missing, partial, or mismatched files are
 * `failed` and their `.tmp` files deleted".
 *
 * The convention lives in its own module so recovery (step 2b) and the
 * checkpoint writer (step 6) cannot disagree about it.
 */

import { join } from "node:path";

export const CHECKPOINTS_DIRNAME = "checkpoints";
export const CHECKPOINT_SUFFIX = ".tar.gz";
export const CHECKPOINT_TEMP_SUFFIX = ".tar.gz.tmp";

/** `<stateRoot>/checkpoints`. */
export function checkpointsRoot(stateRoot: string): string {
  return join(stateRoot, CHECKPOINTS_DIRNAME);
}

/** `<stateRoot>/checkpoints/<sessionId>`. */
export function checkpointSessionDir(stateRoot: string, sessionId: string): string {
  return join(checkpointsRoot(stateRoot), sessionId);
}

/** The finalized archive: `<...>/<checkpointId>.tar.gz`. */
export function checkpointFilePath(
  stateRoot: string,
  sessionId: string,
  checkpointId: string,
): string {
  return join(checkpointSessionDir(stateRoot, sessionId), `${checkpointId}${CHECKPOINT_SUFFIX}`);
}

/** The staging temporary: `<...>/<checkpointId>.tar.gz.tmp`. */
export function checkpointTempPath(
  stateRoot: string,
  sessionId: string,
  checkpointId: string,
): string {
  return join(
    checkpointSessionDir(stateRoot, sessionId),
    `${checkpointId}${CHECKPOINT_TEMP_SUFFIX}`,
  );
}

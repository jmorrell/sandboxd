/**
 * Host paths shared by checkpoint writing and startup recovery. Checkpoints
 * are written to `.tmp`, verified and fsynced, then renamed to the finalized
 * archive. Recovery uses the same names to adopt valid completed files and
 * remove partial staging files.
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

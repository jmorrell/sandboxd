/**
 * The two closed *reason* vocabularies from SPEC.md §6.1.
 *
 * "All vocabularies live in `packages/protocol` and are exhaustive."
 */

import { z } from "zod";

// --------------------------------------------------------------------------
// Command reason codes (SPEC.md §6.1)
// --------------------------------------------------------------------------

/**
 * Appears in `CommandInfo.reasonCode` and in terminal `error` events
 * (SPEC.md §6 key rules: "Error events carry closed `reasonCode`s, not free
 * text").
 */
export const COMMAND_REASON_CODES = [
  /** Stream ended before the `SBX-LAUNCHED` handshake (§9.2). */
  "launch-failed",
  /** `started_at + timeoutSeconds` elapsed (§9.4). */
  "timeout",
  /** Explicit `cancel` settled (§9.4). */
  "canceled",
  /** Recovery pass 2 terminalized a command the daemon restart killed (§8.4). */
  "daemon-restart",
  /** The command died with a sandbox `stop` (§9.4). */
  "guest-stop",
  /** The held `execStream` closed without a durably observed exit (§9.3). */
  "stream-lost",
] as const;

export type CommandReasonCode = (typeof COMMAND_REASON_CODES)[number];

export const CommandReasonCodeSchema = z.enum(COMMAND_REASON_CODES);

// --------------------------------------------------------------------------
// Sandbox reason codes (SPEC.md §6.1 [TL-10])
// --------------------------------------------------------------------------

/**
 * Appears as `SandboxInfo.stateReasonCode?` "so callers (OpenCode especially)
 * can branch on structured conditions instead of a generic backend failure".
 */
export const SANDBOX_REASON_CODES = [
  "backend-starting",
  "image-unavailable",
  "image-pull-failed",
  "host-capacity",
  "guest-boot-failed",
  "guest-agent-unavailable",
  "process-launch-failed",
  "process-interrupted",
  "preview-not-ready",
  "preview-unreachable",
  "workspace-corrupt",
  "backend-unavailable",
] as const;

export type SandboxReasonCode = (typeof SANDBOX_REASON_CODES)[number];

export const SandboxReasonCodeSchema = z.enum(SANDBOX_REASON_CODES);

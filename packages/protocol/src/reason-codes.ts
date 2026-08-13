import { z } from "zod";

// --------------------------------------------------------------------------
// Command reason codes
// --------------------------------------------------------------------------

export const COMMAND_REASON_CODES = [
  /** Stream ended before the `SBX-LAUNCHED` handshake. */
  "launch-failed",
  /** `started_at + timeoutSeconds` elapsed. */
  "timeout",
  /** Explicit `cancel` settled. */
  "canceled",
  /** Startup recovery terminalized a command the daemon restart killed. */
  "daemon-restart",
  /** The command died with a sandbox `stop`. */
  "guest-stop",
  /** The held `execStream` closed without a durably observed exit. */
  "stream-lost",
] as const;

export type CommandReasonCode = (typeof COMMAND_REASON_CODES)[number];

export const CommandReasonCodeSchema = z.enum(COMMAND_REASON_CODES);

// --------------------------------------------------------------------------
// Sandbox reason codes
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

import type { BackendCapabilities } from "@sandboxd/protocol";
import {
  BackendCapabilitiesSchema,
  MAX_COMPRESSED_TRANSFER_BYTES,
  MIB,
  PROTOCOL_VERSION,
  SMOL_LOCAL_CAPABILITIES,
  TIMEOUT_SECONDS_MAX,
} from "@sandboxd/protocol";

import type { SandboxBackend } from "../backend/types.js";
import { maxConcurrentCommands } from "../commands/service.js";
import type { DaemonConfig } from "../config.js";

/** Per-sandbox checkpoint byte budget. */
export const MAX_CHECKPOINT_BYTES = 512 * MIB;

/**
 * What the `fake` backend truthfully claims.
 *
 * Unsupported features are explicitly `false`, never merely missing or
 * approximated with weaker behavior.
 *
 * So the fake claims exactly what `FakeBackend` actually does — a persistent
 * disk that survives stop/start and daemon restart — and `false` for
 * everything it does not. Process execution and workspace transfer are now
 * implemented against it; it still has no ingress (the fake allocates no host
 * ports).
 */
export const FAKE_CAPABILITIES: Readonly<
  Pick<BackendCapabilities, "lifecycle" | "process" | "ingress" | "network">
> = Object.freeze({
  lifecycle: Object.freeze({
    persistentDisk: true,
    stopStart: true,
    memorySuspend: false,
    vmSnapshot: false,
    fork: false,
  }),
  process: Object.freeze({
    // The fake runs real host processes in real process groups, so exec,
    // streamed output, durable
    // replay and signals are all genuinely available.
    exec: true,
    streamingOutput: true,
    outputReplay: true,
    stdin: false,
    signals: true,
    pty: false,
    // The fake's guest processes die with the daemon that spawned them.
    survivesDaemonRestart: false,
  }),
  ingress: Object.freeze({
    mode: "none",
    http: false,
    websocket: false,
    rawTcp: false,
    authenticated: false,
    wakeOnRequest: false,
  }),
  network: Object.freeze({
    guestEgress: "disabled",
    hostnameAllowlist: false,
    cidrAllowlist: false,
  }),
});

/**
 * Workspace behavior implemented in the daemon and shared by both backends.
 */
const IMPLEMENTED_WORKSPACE_CAPABILITIES = Object.freeze({
  workspace: Object.freeze({ archiveTransfer: true, checkpoint: true }),
});

/**
 * Build the static capability object for a backend.
 *
 * The version comes from the backend instance rather than a protocol constant.
 */
export function buildCapabilities(
  backend: SandboxBackend,
  config: DaemonConfig,
): BackendCapabilities {
  const base = backend.id === "fake" ? FAKE_CAPABILITIES : SMOL_LOCAL_CAPABILITIES;

  const network = {
    ...base.network,
  };
  if (backend.id === "smol-local") network.guestEgress = config.machineNetwork;

  return BackendCapabilitiesSchema.parse({
    protocolVersion: PROTOCOL_VERSION,
    backend: { id: backend.id, version: backend.version },
    lifecycle: { ...base.lifecycle },
    process: { ...base.process },
    workspace: {
      ...IMPLEMENTED_WORKSPACE_CAPABILITIES.workspace,
      // Published bounds let clients size a request before transferring it.
      maxTransferBytes: MAX_COMPRESSED_TRANSFER_BYTES,
      maxCheckpointBytes: MAX_CHECKPOINT_BYTES,
    },
    ingress: { ...base.ingress },
    network,
    secrets: { injection: false },
    limits: {
      maxRetainedSandboxes: config.maxRetainedSandboxes,
      maxRunningSandboxes: config.maxRunningSandboxes,
      maxCommandSeconds: TIMEOUT_SECONDS_MAX,
      maxConcurrentCommandsPerSandbox: maxConcurrentCommands(backend),
    },
  });
}

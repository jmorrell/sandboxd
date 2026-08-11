/**
 * Capability discovery. SPEC.md §6.4 [TL-3].
 *
 * "Capability discovery is structured so backend differences are explicit
 * claims, not absences. The contract suite asserts unsupported features are
 * `false`, never merely missing."
 *
 * The object is assembled once at startup and validated against
 * `BackendCapabilitiesSchema`, so a backend that would report an incoherent
 * claim fails the daemon's startup rather than a client's expectations.
 */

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
import type { DaemonConfig } from "../config.js";

/** §9.6: "Per sandbox: <= 8 concurrent running commands". */
export const MAX_CONCURRENT_COMMANDS_PER_SANDBOX = 8;

/** §13: "the per-sandbox byte budget (512 MiB)" for checkpoints. */
export const MAX_CHECKPOINT_BYTES = 512 * MIB;

/**
 * What the `fake` backend truthfully claims.
 *
 * §6.4: "The contract suite asserts unsupported features are `false`, never
 * merely missing", and §3.1 [TL-1]: "Unsupported features are reported through
 * capability discovery (§6.4) rather than approximated with weaker semantics."
 *
 * So the fake claims exactly what `FakeBackend` actually does — a persistent
 * disk that survives stop/start and daemon restart — and `false` for
 * everything it does not: no process execution yet, no workspace transfer, no
 * ingress at all (the fake allocates no ports on the host).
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
    exec: false,
    streamingOutput: false,
    outputReplay: false,
    stdin: false,
    signals: false,
    pty: false,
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
 * Claims that are still `false` for **both** backends in this build, because
 * the code does not exist yet (steps 5–7). They are stated, not omitted, which
 * is §6.4's whole point.
 */
const UNIMPLEMENTED_IN_THIS_BUILD = Object.freeze({
  process: Object.freeze({
    exec: false,
    streamingOutput: false,
    outputReplay: false,
    signals: false,
  }),
  workspace: Object.freeze({ archiveTransfer: false, checkpoint: false }),
});

/**
 * Build the static capability object for a backend.
 *
 * §14: milestone one "does not claim a pinned guest image: the pin is the
 * exact `smolmachines` version in the lockfile (which bundles the rootfs),
 * recorded in `BackendCapabilities.backend.version`" — so the version comes
 * from the backend instance, never from a constant here.
 */
export function buildCapabilities(
  backend: SandboxBackend,
  config: DaemonConfig,
): BackendCapabilities {
  const base = backend.id === "fake" ? FAKE_CAPABILITIES : SMOL_LOCAL_CAPABILITIES;

  return BackendCapabilitiesSchema.parse({
    protocolVersion: PROTOCOL_VERSION,
    backend: { id: backend.id, version: backend.version },
    lifecycle: { ...base.lifecycle },
    process: { ...base.process, ...UNIMPLEMENTED_IN_THIS_BUILD.process },
    workspace: {
      ...UNIMPLEMENTED_IN_THIS_BUILD.workspace,
      // §10.2 / §13 bounds are stated even while the transfer path is absent:
      // a client must be able to size a request before trying one.
      maxTransferBytes: MAX_COMPRESSED_TRANSFER_BYTES,
      maxCheckpointBytes: MAX_CHECKPOINT_BYTES,
    },
    ingress: { ...base.ingress },
    network: { ...base.network },
    secrets: { injection: false },
    limits: {
      maxSandboxes: config.maxSandboxes,
      maxCommandSeconds: TIMEOUT_SECONDS_MAX,
      maxConcurrentCommandsPerSandbox: MAX_CONCURRENT_COMMANDS_PER_SANDBOX,
    },
  });
}

/**
 * `BackendCapabilities`. SPEC.md §6.4 [TL-3].
 *
 * "Capability discovery is structured so backend differences are explicit
 * claims, not absences. The contract suite asserts unsupported features are
 * `false`, never merely missing."
 *
 * Every field below is transcribed from the §6.4 interface, including the
 * literal-typed fields (`network.guestEgress: "disabled" | "unrestricted"`,
 * `hostnameAllowlist: false`, `cidrAllowlist: false`, `secrets.injection:
 * false`) — those are the §12 default-deny invariant [TL-8] expressed in the
 * type system, so a backend cannot advertise egress or secret injection
 * through this protocol version at all.
 */

import { z } from "zod";

import { ByteSizeSchema, NonNegativeIntSchema } from "./primitives.js";
import { PROTOCOL_VERSION } from "./version.js";

export const BACKEND_IDS = ["smol-local", "fake"] as const;
export type BackendId = (typeof BACKEND_IDS)[number];
export const BackendIdSchema = z.enum(BACKEND_IDS);

export const INGRESS_MODES = ["none", "predeclared-loopback"] as const;
export type IngressMode = (typeof INGRESS_MODES)[number];
export const IngressModeSchema = z.enum(INGRESS_MODES);

export const BackendCapabilitiesSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  backend: z.strictObject({
    id: BackendIdSchema,
    /**
     * SPEC.md §14: the pin is the exact `smolmachines` version from the
     * lockfile, recorded here.
     */
    version: z.string().min(1).max(128),
  }),
  lifecycle: z.strictObject({
    persistentDisk: z.boolean(),
    stopStart: z.boolean(),
    memorySuspend: z.boolean(),
    vmSnapshot: z.boolean(),
    fork: z.boolean(),
  }),
  process: z.strictObject({
    exec: z.boolean(),
    streamingOutput: z.boolean(),
    outputReplay: z.boolean(),
    stdin: z.boolean(),
    signals: z.boolean(),
    pty: z.boolean(),
    survivesDaemonRestart: z.boolean(),
  }),
  workspace: z.strictObject({
    archiveTransfer: z.boolean(),
    checkpoint: z.boolean(),
    maxTransferBytes: ByteSizeSchema,
    maxCheckpointBytes: ByteSizeSchema,
  }),
  ingress: z.strictObject({
    mode: IngressModeSchema,
    http: z.boolean(),
    websocket: z.boolean(),
    rawTcp: z.boolean(),
    authenticated: z.boolean(),
    wakeOnRequest: z.boolean(),
  }),
  network: z.strictObject({
    guestEgress: z.enum(["disabled", "unrestricted"]),
    hostnameAllowlist: z.literal(false),
    cidrAllowlist: z.literal(false),
  }),
  secrets: z.strictObject({ injection: z.literal(false) }),
  limits: z.strictObject({
    maxSandboxes: NonNegativeIntSchema,
    maxCommandSeconds: NonNegativeIntSchema,
    maxConcurrentCommandsPerSandbox: NonNegativeIntSchema,
  }),
});

export type BackendCapabilities = z.infer<typeof BackendCapabilitiesSchema>;

/**
 * The truthful milestone-one `smol-local` claims, transcribed verbatim from
 * SPEC.md §6.4's closing paragraph.
 *
 * Deliberately partial: `backend.version` comes from the lockfile at runtime
 * (§14), and `workspace`/`limits` come from daemon configuration (§9.6, §12,
 * §13), so the daemon completes this object rather than the protocol
 * asserting values it cannot know. `network` is included because §6.4 states
 * it explicitly for smol-local, and it is fully determined.
 */
export const SMOL_LOCAL_CAPABILITIES: Readonly<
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
    exec: true,
    streamingOutput: true,
    outputReplay: true,
    stdin: false,
    signals: false,
    pty: false,
    /** [A0 F1/F2]: the VM dies with the daemon. */
    survivesDaemonRestart: false,
  }),
  ingress: Object.freeze({
    mode: "predeclared-loopback",
    http: true,
    websocket: true,
    rawTcp: true,
    /** §11: loopback is not authentication. */
    authenticated: false,
    wakeOnRequest: false,
  }),
  network: Object.freeze({
    guestEgress: "unrestricted",
    hostnameAllowlist: false,
    cidrAllowlist: false,
  }),
});

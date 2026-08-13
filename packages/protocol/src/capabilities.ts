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
    maxRetainedSandboxes: NonNegativeIntSchema,
    maxRunningSandboxes: NonNegativeIntSchema,
    maxCommandSeconds: NonNegativeIntSchema,
    maxConcurrentCommandsPerSandbox: NonNegativeIntSchema,
  }),
});

export type BackendCapabilities = z.infer<typeof BackendCapabilitiesSchema>;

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
    signals: true,
    pty: false,
    /** Running VM state does not survive daemon exit. */
    survivesDaemonRestart: false,
  }),
  ingress: Object.freeze({
    mode: "predeclared-loopback",
    http: true,
    websocket: true,
    rawTcp: true,
    /** Loopback transport does not authenticate ingress requests. */
    authenticated: false,
    wakeOnRequest: false,
  }),
  network: Object.freeze({
    guestEgress: "unrestricted",
    hostnameAllowlist: false,
    cidrAllowlist: false,
  }),
});

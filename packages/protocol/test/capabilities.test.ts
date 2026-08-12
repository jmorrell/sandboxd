import { describe, expect, it } from "vitest";

import {
  BackendCapabilitiesSchema,
  PROTOCOL_VERSION,
  SMOL_LOCAL_CAPABILITIES,
} from "../src/index.js";
import { expectAccepts, expectRejects, withField, without } from "./helpers.js";

const BASE = {
  protocolVersion: PROTOCOL_VERSION,
  backend: { id: "smol-local", version: "smolmachines@1.7.0" },
  ...SMOL_LOCAL_CAPABILITIES,
  workspace: {
    archiveTransfer: true,
    checkpoint: true,
    maxTransferBytes: 512 * 1024 * 1024,
    maxCheckpointBytes: 512 * 1024 * 1024,
  },
  secrets: { injection: false },
  limits: {
    maxSandboxes: 2,
    maxCommandSeconds: 1800,
    maxConcurrentCommandsPerSandbox: 8,
  },
} as const;

describe("BackendCapabilities (§6.4)", () => {
  it("accepts a complete smol-local claim", () => {
    expectAccepts(BackendCapabilitiesSchema, BASE);
  });

  it("accepts the fake backend", () => {
    expectAccepts(
      BackendCapabilitiesSchema,
      withField(BASE, { backend: { id: "fake", version: "0.0.0" } }),
    );
  });

  it.each([
    ["protocolVersion 0", withField(BASE, { protocolVersion: 0 })],
    ["protocolVersion 2", withField(BASE, { protocolVersion: 2 })],
    ["a stringified protocolVersion", withField(BASE, { protocolVersion: "1" })],
    ["a missing protocolVersion", without(BASE, "protocolVersion")],
    ["an unknown backend id", withField(BASE, { backend: { id: "tensorlake", version: "1" } })],
    ["an empty backend version", withField(BASE, { backend: { id: "fake", version: "" } })],
    ["a missing backend version (§14: the pin is the version)", withField(BASE, { backend: { id: "fake" } })],
  ])("rejects %s", (_label, value) => {
    expectRejects(BackendCapabilitiesSchema, value);
  });

  it.each([
    ["guestEgress: enabled (§12 default-deny)", { guestEgress: "enabled", hostnameAllowlist: false, cidrAllowlist: false }],
    ["guestEgress: allowlist", { guestEgress: "allowlist", hostnameAllowlist: false, cidrAllowlist: false }],
    ["hostnameAllowlist: true", { guestEgress: "disabled", hostnameAllowlist: true, cidrAllowlist: false }],
    ["cidrAllowlist: true", { guestEgress: "disabled", hostnameAllowlist: false, cidrAllowlist: true }],
    ["an extra network key", { guestEgress: "disabled", hostnameAllowlist: false, cidrAllowlist: false, proxy: "on" }],
  ])("rejects network claim: %s", (_label, network) => {
    expectRejects(BackendCapabilitiesSchema, withField(BASE, { network }));
  });

  it("rejects secrets.injection: true (§12)", () => {
    expectRejects(BackendCapabilitiesSchema, withField(BASE, { secrets: { injection: true } }));
  });

  it.each([
    ["an unknown ingress mode", "authenticated-session"],
    ["a future public mode", "explicitly-public"],
  ])("rejects ingress mode %s", (_label, mode) => {
    expectRejects(
      BackendCapabilitiesSchema,
      withField(BASE, { ingress: { ...SMOL_LOCAL_CAPABILITIES.ingress, mode } }),
    );
  });

  it("accepts ingress mode 'none'", () => {
    expectAccepts(
      BackendCapabilitiesSchema,
      withField(BASE, { ingress: { ...SMOL_LOCAL_CAPABILITIES.ingress, mode: "none" } }),
    );
  });

  it.each([
    ["lifecycle", "persistentDisk"],
    ["process", "exec"],
    ["ingress", "http"],
  ])("rejects a missing %s.%s claim (§6.4: absences are not claims)", (group, key) => {
    const section =
      group === "lifecycle"
        ? without(BASE.lifecycle, key)
        : group === "process"
          ? without(BASE.process, key)
          : without(BASE.ingress, key);
    expectRejects(BackendCapabilitiesSchema, withField(BASE, { [group]: section }));
  });

  it.each([
    ["a missing workspace block", "workspace"],
    ["a missing limits block", "limits"],
    ["a missing secrets block", "secrets"],
    ["a missing lifecycle block", "lifecycle"],
    ["a missing process block", "process"],
    ["a missing ingress block", "ingress"],
    ["a missing network block", "network"],
  ])("rejects %s", (_label, key) => {
    expectRejects(BackendCapabilitiesSchema, without(BASE, key));
  });

  it("rejects unknown top-level and nested keys", () => {
    expectRejects(BackendCapabilitiesSchema, withField(BASE, { gpu: { available: false } }));
    expectRejects(
      BackendCapabilitiesSchema,
      withField(BASE, { lifecycle: { ...SMOL_LOCAL_CAPABILITIES.lifecycle, hibernate: true } }),
    );
  });

  it.each([
    ["negative maxTransferBytes", { ...BASE.workspace, maxTransferBytes: -1 }],
    ["fractional maxCheckpointBytes", { ...BASE.workspace, maxCheckpointBytes: 1.5 }],
    ["a stringified byte bound", { ...BASE.workspace, maxTransferBytes: "512MiB" }],
  ])("rejects workspace bound: %s", (_label, workspace) => {
    expectRejects(BackendCapabilitiesSchema, withField(BASE, { workspace }));
  });
});

describe("SMOL_LOCAL_CAPABILITIES (§6.4 truthful claims)", () => {
  it("matches the spec's lifecycle claims", () => {
    expect(SMOL_LOCAL_CAPABILITIES.lifecycle).toEqual({
      persistentDisk: true,
      stopStart: true,
      memorySuspend: false,
      vmSnapshot: false,
      fork: false,
    });
  });

  it("matches the spec's process claims", () => {
    expect(SMOL_LOCAL_CAPABILITIES.process).toEqual({
      exec: true,
      streamingOutput: true,
      outputReplay: true,
      stdin: false,
      signals: true,
      pty: false,
      survivesDaemonRestart: false,
    });
  });

  it("matches the spec's ingress claims", () => {
    expect(SMOL_LOCAL_CAPABILITIES.ingress).toEqual({
      mode: "predeclared-loopback",
      http: true,
      websocket: true,
      rawTcp: true,
      authenticated: false,
      wakeOnRequest: false,
    });
  });

  it("matches the spec's network claims", () => {
    expect(SMOL_LOCAL_CAPABILITIES.network).toEqual({
      guestEgress: "unrestricted",
      hostnameAllowlist: false,
      cidrAllowlist: false,
    });
  });

  it("is frozen, including its sub-objects", () => {
    expect(Object.isFrozen(SMOL_LOCAL_CAPABILITIES)).toBe(true);
    for (const value of Object.values(SMOL_LOCAL_CAPABILITIES)) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it("never claims a deferred capability (§18)", () => {
    expect(SMOL_LOCAL_CAPABILITIES.process.pty).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.process.stdin).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.lifecycle.vmSnapshot).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.lifecycle.fork).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.lifecycle.memorySuspend).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.ingress.authenticated).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.ingress.wakeOnRequest).toBe(false);
    expect(SMOL_LOCAL_CAPABILITIES.process.survivesDaemonRestart).toBe(false);
  });

  it("is a partial the daemon must complete", () => {
    expect(Object.keys(SMOL_LOCAL_CAPABILITIES).sort()).toEqual([
      "ingress",
      "lifecycle",
      "network",
      "process",
    ]);
  });
});

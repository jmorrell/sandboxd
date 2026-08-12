import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  JOB_EVENT_CHUNK_BYTES,
  JOB_EVENT_PAYLOAD_BYTES,
  JOB_PROTOCOL_VERSION,
  JOB_RUNNER_PATH,
  JOB_RUNNER_TEXT,
  JOB_UNACKED_OUTPUT_BYTES,
  buildFakeJobLaunchArgv,
  buildSmolJobLaunchArgv,
  encodeJobRequest,
  formatEventSequence,
  jobEventPath,
  jobRequestPath,
  jobStatePath,
  parseJobEvent,
  parseJobRequest,
  parseJobState,
  type JobRequest,
} from "../src/commands/job-runner.js";
import type { JsonObject } from "../src/json.js";

const COMMAND_ID = `cmd_${"a".repeat(26)}`;
const NONCE = "a".repeat(32);
const BOOT_ID = "12345678-1234-1234-1234-123456789abc";

function request(overrides: Partial<JobRequest> = {}): JobRequest {
  return {
    version: JOB_PROTOCOL_VERSION,
    commandId: COMMAND_ID,
    nonce: NONCE,
    bootId: BOOT_ID,
    argv: ["printf", "%s", "hello; $(not shell)"],
    cwd: "/workspace",
    executionCwd: "/workspace",
    workspaceRoot: "/workspace",
    env: { MESSAGE: "hello; $(not shell)" },
    timeoutMs: 5_000,
    maxUnackedOutputBytes: JOB_UNACKED_OUTPUT_BYTES,
    verifyKernelBootId: true,
    ...overrides,
  };
}

function runningState(extra: JsonObject = {}): JsonObject {
  return {
    version: JOB_PROTOCOL_VERSION,
    commandId: COMMAND_ID,
    nonce: NONCE,
    bootId: BOOT_ID,
    state: "running",
    runner: { pid: 101, startTicks: "12345678901234567890" },
    child: { pid: 102, startTicks: "12345678901234567891" },
    nextEvent: 3,
    earliestEvent: 1,
    ...extra,
  };
}

describe("managed job runner protocol", () => {
  it("round-trips a bounded structured request without shell encoding", () => {
    const encoded = encodeJobRequest(request());
    expect(parseJobRequest(encoded)).toEqual(request());
    expect(Buffer.from(encoded).toString("utf8")).toContain("hello; $(not shell)");
  });

  it("strictly rejects malformed requests", () => {
    expect(() => parseJobRequest(JSON.stringify({ ...request(), surprise: true }))).toThrow(
      /unknown field/u,
    );
    expect(() => parseJobRequest(JSON.stringify(request({ nonce: "../escape" })))).toThrow();
    expect(() => parseJobRequest(JSON.stringify(request({ argv: [] })))).toThrow();
    expect(() => parseJobRequest(JSON.stringify(request({ cwd: "/tmp" })))).toThrow();
  });

  it("strictly parses identity-bound running and terminal states", () => {
    expect(
      parseJobState(JSON.stringify(runningState()), {
        commandId: COMMAND_ID,
        nonce: NONCE,
        bootId: BOOT_ID,
      }),
    ).toMatchObject({ state: "running", nextEvent: 3 });

    const terminal = {
      ...runningState(),
      state: "terminal",
      terminal: { kind: "exit", exitCode: 7 },
    };
    expect(parseJobState(JSON.stringify(terminal))).toMatchObject({
      state: "terminal",
      terminal: { kind: "exit", exitCode: 7 },
    });

    expect(() => parseJobState(JSON.stringify(runningState({ nonce: "b".repeat(32) })), {
      commandId: COMMAND_ID,
      nonce: NONCE,
      bootId: BOOT_ID,
    })).toThrow(/identity mismatch/u);
    expect(() => parseJobState(JSON.stringify(runningState({ unknown: true })))).toThrow(
      /unknown field/u,
    );
  });

  it("decodes only bounded tagged event chunks", () => {
    expect(parseJobEvent(Uint8Array.of(1, 0, 255))).toEqual({
      kind: "stdout",
      data: Uint8Array.of(0, 255),
    });
    expect(parseJobEvent(Uint8Array.of(2, 9))).toEqual({
      kind: "stderr",
      data: Uint8Array.of(9),
    });
    expect(() => parseJobEvent(new Uint8Array(0))).toThrow(/size/u);
    expect(() => parseJobEvent(Uint8Array.of(3))).toThrow(/stream tag/u);
    expect(() => parseJobEvent(new Uint8Array(JOB_EVENT_CHUNK_BYTES + 1))).toThrow(/size/u);
    expect(JOB_EVENT_PAYLOAD_BYTES).toBe(JOB_EVENT_CHUNK_BYTES - 1);
  });

  it("derives paths only from strict command ids and ordered sequences", () => {
    expect(jobRequestPath(COMMAND_ID)).toBe(`/workspace/.sandboxd/jobs/${COMMAND_ID}/request.json`);
    expect(jobStatePath(COMMAND_ID)).toBe(`/workspace/.sandboxd/jobs/${COMMAND_ID}/state.json`);
    expect(jobEventPath(COMMAND_ID, 42).endsWith("/events/000000000042.bin")).toBe(true);
    expect(formatEventSequence(1)).toBe("000000000001");
    expect(() => jobRequestPath("../../escape")).toThrow();
    expect(() => formatEventSequence(0)).toThrow();
  });

  it("uses fixed launch programs with paths passed only as positional arguments", () => {
    const smol = buildSmolJobLaunchArgv(COMMAND_ID);
    expect(smol.slice(0, 4)).toEqual(["/bin/sh", "-c", expect.any(String), "sandboxd-job-launch"]);
    expect(smol).toContain(JOB_RUNNER_PATH);
    expect(smol[2]).not.toContain(COMMAND_ID);

    const fake = buildFakeJobLaunchArgv(COMMAND_ID, "/usr/bin/node");
    expect(fake.slice(0, 4)).toEqual(["/bin/sh", "-c", expect.any(String), "sandboxd-job-launch"]);
    expect(fake[2]).not.toContain(COMMAND_ID);
    expect(() => buildFakeJobLaunchArgv(COMMAND_ID, "node")).toThrow(/absolute/u);

  });

  it("is syntactically valid self-contained Node ESM", () => {
    const directory = mkdtempSync(join(tmpdir(), "sandboxd-runner-test-"));
    try {
      const path = join(directory, "runner.mjs");
      writeFileSync(path, JOB_RUNNER_TEXT, { mode: 0o600 });
      expect(() => execFileSync(process.execPath, ["--check", path])).not.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs structured argv and publishes atomic ordered event files", () => {
    const directory = mkdtempSync(join(tmpdir(), "sandboxd-runner-live-"));
    try {
      const workspace = join(directory, "workspace");
      const job = join(directory, "job");
      const events = join(job, "events");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(events, { recursive: true });
      const runner = join(directory, "runner.mjs");
      const requestPath = join(job, "request.json");
      writeFileSync(runner, JOB_RUNNER_TEXT, { mode: 0o700 });
      writeFileSync(
        requestPath,
        encodeJobRequest(request({
          argv: [process.execPath, "-e", "process.stdout.write('out'); process.stderr.write('err')"],
          executionCwd: workspace,
          workspaceRoot: workspace,
          verifyKernelBootId: false,
        })),
        { mode: 0o600 },
      );

      execFileSync(process.execPath, [runner, requestPath], { timeout: 5_000 });
      const state = parseJobState(readFileSync(join(job, "state.json")));
      expect(state).toMatchObject({ state: "terminal", terminal: { kind: "exit", exitCode: 0 } });
      const chunks = readdirSync(events).sort().map((name) =>
        parseJobEvent(new Uint8Array(readFileSync(join(events, name)))),
      );
      expect(chunks.map(({ kind }) => kind).sort()).toEqual(["stderr", "stdout"]);
      expect(chunks.map(({ data }) => Buffer.from(data).toString("utf8")).sort()).toEqual(["err", "out"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")(
    "classifies ultra-short verified children by their real exit",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "sandboxd-runner-short-"));
      try {
        const workspace = join(directory, "workspace");
        const runner = join(directory, "runner.mjs");
        const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
        mkdirSync(workspace, { recursive: true });
        writeFileSync(runner, JOB_RUNNER_TEXT, { mode: 0o700 });

        // Repeat enough times to exercise the race where /bin/true is reaped
        // between Node's spawn event and the runner's /proc identity read.
        for (let index = 0; index < 32; index += 1) {
          const commandId = `cmd_${"abcdefghijklmnopqrstuvwxyz234567"[index]!.repeat(26)}`;
          const job = join(directory, `job-${index}`);
          mkdirSync(join(job, "events"), { recursive: true });
          const requestPath = join(job, "request.json");
          writeFileSync(
            requestPath,
            encodeJobRequest(request({
              commandId,
              bootId,
              argv: ["/bin/true"],
              executionCwd: workspace,
              workspaceRoot: workspace,
              verifyKernelBootId: true,
            })),
            { mode: 0o600 },
          );

          execFileSync(process.execPath, [runner, requestPath], { timeout: 5_000 });
          expect(parseJobState(readFileSync(join(job, "state.json")))).toMatchObject({
            state: "terminal",
            terminal: { kind: "exit", exitCode: 0 },
          });
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

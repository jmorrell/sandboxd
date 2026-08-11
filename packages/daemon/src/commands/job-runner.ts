import {
  ArgvSchema,
  CommandIdSchema,
  EnvSchema,
  WorkspacePathSchema,
} from "@sandboxd/protocol";

/** Version of the private daemon-to-runner file protocol. */
export const JOB_PROTOCOL_VERSION = 1 as const;
export const JOB_ROOT = "/workspace/.sandboxd/jobs";
export const JOB_RUNNER_PATH = "/workspace/.sandboxd/job-runner.mjs";
export const JOB_TOOLCHAIN_ROOT = "/workspace/.sandboxd/toolchain";
export const JOB_TOOLCHAIN_MARKER = `${JOB_TOOLCHAIN_ROOT}/image.txt`;
export const JOB_EVENT_CHUNK_BYTES = 64 * 1024;
export const JOB_EVENT_PAYLOAD_BYTES = JOB_EVENT_CHUNK_BYTES - 1;
export const JOB_UNACKED_OUTPUT_BYTES = 8 * 1024 * 1024;
export const JOB_LAUNCH_TIMEOUT_SECONDS = 10;
export const JOB_CANCEL_GRACE_MS = 5_000;

const MAX_PID = 4_194_304;
const MAX_EVENT_SEQUENCE = 999_999_999_999;
const NONCE_PATTERN = /^[a-f0-9]{32,64}$/u;
const BOOT_ID_PATTERN = /^[a-f0-9-]{1,128}$/u;
const ABSOLUTE_PATH_PATTERN = /^\/(?!.*\0).{0,1023}$/u;

export type JobTerminal =
  | { readonly kind: "exit"; readonly exitCode: number }
  | {
      readonly kind: "error";
      readonly reason: "launch-failed" | "timeout" | "canceled" | "output-limit" | "stream-lost";
    };

export interface JobProcessIdentity {
  readonly pid: number;
  /** Linux `/proc/<pid>/stat` field 22, kept as decimal text to avoid precision loss. */
  readonly startTicks: string;
}

interface JobStateBase {
  readonly version: typeof JOB_PROTOCOL_VERSION;
  readonly commandId: string;
  readonly nonce: string;
  readonly bootId: string;
  readonly runner: JobProcessIdentity;
  readonly nextEvent: number;
  readonly earliestEvent: number;
}

export type JobState =
  | (JobStateBase & {
      readonly state: "running";
      readonly child: JobProcessIdentity;
    })
  | (JobStateBase & {
      readonly state: "terminal";
      readonly child?: JobProcessIdentity;
      readonly terminal: JobTerminal;
    });

export interface JobRequest {
  readonly version: typeof JOB_PROTOCOL_VERSION;
  readonly commandId: string;
  readonly nonce: string;
  readonly bootId: string;
  readonly argv: readonly string[];
  /** Caller-visible cwd, retained so the daemon and runner validate the same request. */
  readonly cwd: string;
  /** Backend-resolved cwd; equal to `cwd` for a real guest. */
  readonly executionCwd: string;
  readonly workspaceRoot: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxUnackedOutputBytes: number;
  /** False only for FakeBackend, whose host kernel boot ID is not its fabricated guest boot ID. */
  readonly verifyKernelBootId: boolean;
}

/** Convenience input: real guests use cwd verbatim and verify the kernel boot ID. */
export type JobRequestInput = Omit<JobRequest, "executionCwd" | "verifyKernelBootId"> & {
  readonly executionCwd?: string;
  readonly verifyKernelBootId?: boolean;
};

export interface JobEventChunk {
  readonly kind: "stdout" | "stderr";
  readonly data: Uint8Array;
}

export interface JobExpectedIdentity {
  readonly commandId: string;
  readonly nonce: string;
  readonly bootId: string;
}

export function jobDirectory(commandId: string): string {
  return `${JOB_ROOT}/${parseCommandId(commandId)}`;
}

export function jobRequestPath(commandId: string): string {
  return `${jobDirectory(commandId)}/request.json`;
}

export function jobStatePath(commandId: string): string {
  return `${jobDirectory(commandId)}/state.json`;
}

export function jobAckPath(commandId: string): string {
  return `${jobDirectory(commandId)}/ack.json`;
}

export function jobCancelPath(commandId: string): string {
  return `${jobDirectory(commandId)}/cancel.json`;
}

export function jobEventPath(commandId: string, sequence: number): string {
  return `${jobDirectory(commandId)}/events/${formatEventSequence(sequence)}.bin`;
}

export function formatEventSequence(sequence: number): string {
  if (!isSafeIntBetween(sequence, 1, MAX_EVENT_SEQUENCE)) {
    throw new Error("job event sequence is out of range");
  }
  return String(sequence).padStart(12, "0");
}

/** Validate and encode the only request format accepted by the fixed runner. */
export function encodeJobRequest(value: JobRequestInput): Uint8Array {
  const parsed = parseJobRequestObject({
    ...value,
    executionCwd: value.executionCwd ?? value.cwd,
    verifyKernelBootId: value.verifyKernelBootId ?? true,
  });
  return new TextEncoder().encode(JSON.stringify(parsed));
}

export function parseJobRequest(input: string | Uint8Array): JobRequest {
  return parseJobRequestObject(parseJson(input, "job request"));
}

/** Parse a nonce/boot-bound atomic state snapshot. Unknown fields are rejected. */
export function parseJobState(
  input: string | Uint8Array,
  expected?: JobExpectedIdentity,
): JobState {
  const value = asRecord(parseJson(input, "job state"), "job state");
  const common = parseStateBase(value);
  if (expected !== undefined &&
      (common.commandId !== expected.commandId ||
        common.nonce !== expected.nonce ||
        common.bootId !== expected.bootId)) {
    throw new Error("job state identity mismatch");
  }

  if (value["state"] === "running") {
    assertKeys(value, [
      "version", "commandId", "nonce", "bootId", "state", "runner", "child",
      "nextEvent", "earliestEvent",
    ], "job state");
    return { ...common, state: "running", child: parseProcess(value["child"], "child") };
  }
  if (value["state"] === "terminal") {
    assertKeys(value, [
      "version", "commandId", "nonce", "bootId", "state", "runner", "child",
      "nextEvent", "earliestEvent", "terminal",
    ], "job state", ["child"]);
    return {
      ...common,
      state: "terminal",
      ...(value["child"] === undefined ? {} : { child: parseProcess(value["child"], "child") }),
      terminal: parseTerminal(value["terminal"]),
    };
  }
  throw new Error("job state has an invalid state");
}

/** Decode one immutable runner event file. The leading byte identifies the stream. */
export function parseJobEvent(input: Uint8Array): JobEventChunk {
  if (!(input instanceof Uint8Array) || input.byteLength < 1 || input.byteLength > JOB_EVENT_CHUNK_BYTES) {
    throw new Error("job event chunk has an invalid size");
  }
  const kind = input[0] === 1 ? "stdout" : input[0] === 2 ? "stderr" : null;
  if (kind === null) throw new Error("job event chunk has an invalid stream tag");
  return { kind, data: new Uint8Array(input.subarray(1)) };
}

/** Fixed shell launch for a real image guest. User argv/env never enter this program. */
export const SMOL_JOB_LAUNCH_SCRIPT = String.raw`set -eu
PATH=/workspace/.sandboxd/toolchain/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH
runner=$1
request=$2
state=$3
node=$(command -v node)
setsid "$node" "$runner" "$request" </dev/null >/dev/null 2>&1 &
pid=$!
i=0
while [ ! -s "$state" ]; do
  i=$((i + 1))
  [ "$i" -lt 200 ] || exit 70
  kill -0 "$pid" 2>/dev/null || exit 71
  sleep 0.05
done
printf '%s\n' "$pid"
`;

/** Copy the pinned image's Node/npm toolchain onto the VM's shared workspace. */
export const SMOL_TOOLCHAIN_BOOTSTRAP_SCRIPT = String.raw`set -eu
root=$1
image=$2
mkdir -p "$root/bin" "$root/lib"
cp /usr/local/bin/node "$root/bin/node.bin"
ldd /usr/local/bin/node | while read -r first second third rest; do
  case "$second" in
    '=>') path=$third ;;
    *) path=$first ;;
  esac
  case "$path" in
    /*) [ -f "$path" ] && cp -L "$path" "$root/lib/$(basename "$path")" ;;
  esac
done
loader=$(ldd /usr/local/bin/node | awk '/ld-linux|ld-musl/ { for (i=1; i<=NF; i++) if ($i ~ /^\//) { print $i; exit } }')
[ -n "$loader" ]
loader_name=$(basename "$loader")
printf '#!/bin/sh\nexec "%s/lib/%s" --library-path "%s/lib" "%s/bin/node.bin" "$@"\n' \
  "$root" "$loader_name" "$root" "$root" > "$root/bin/node"
chmod 0755 "$root/bin/node"
rm -rf "$root/lib/node_modules"
cp -a /usr/local/lib/node_modules "$root/lib/node_modules"
ln -sfn ../lib/node_modules/npm/bin/npm-cli.js "$root/bin/npm"
ln -sfn ../lib/node_modules/npm/bin/npx-cli.js "$root/bin/npx"
printf '%s' "$image" > "$root/image.txt"
`;

export function buildSmolToolchainBootstrapArgv(image: string): string[] {
  if (image.length < 1 || image.length > 1024 || image.includes("\0")) {
    throw new Error("toolchain image is invalid");
  }
  return [
    "/bin/sh", "-c", SMOL_TOOLCHAIN_BOOTSTRAP_SCRIPT, "sandboxd-toolchain",
    JOB_TOOLCHAIN_ROOT, image,
  ];
}

/** FakeBackend already starts its shell in a new session, so util-linux `setsid` is unnecessary. */
export const FAKE_JOB_LAUNCH_SCRIPT = String.raw`set -eu
node=$1
runner=$2
request=$3
state=$4
"$node" "$runner" "$request" </dev/null >/dev/null 2>&1 &
pid=$!
i=0
while [ ! -s "$state" ]; do
  i=$((i + 1))
  [ "$i" -lt 200 ] || exit 70
  kill -0 "$pid" 2>/dev/null || exit 71
  sleep 0.05
done
printf '%s\n' "$pid"
`;

export function buildSmolJobLaunchArgv(commandId: string): string[] {
  return [
    "/bin/sh", "-c", SMOL_JOB_LAUNCH_SCRIPT, "sandboxd-job-launch",
    JOB_RUNNER_PATH, jobRequestPath(commandId), jobStatePath(commandId),
  ];
}

export interface FakeJobLaunchPaths {
  readonly runnerPath: string;
  readonly requestPath: string;
  readonly statePath: string;
}

export function buildFakeJobLaunchArgv(
  commandId: string,
  nodePath = process.execPath,
  paths: FakeJobLaunchPaths = {
    runnerPath: JOB_RUNNER_PATH,
    requestPath: jobRequestPath(commandId),
    statePath: jobStatePath(commandId),
  },
): string[] {
  parseCommandId(commandId);
  if (!ABSOLUTE_PATH_PATTERN.test(nodePath)) throw new Error("fake node path must be absolute");
  for (const path of [paths.runnerPath, paths.requestPath, paths.statePath]) {
    if (!ABSOLUTE_PATH_PATTERN.test(path)) throw new Error("fake job path must be absolute");
  }
  return [
    "/bin/sh", "-c", FAKE_JOB_LAUNCH_SCRIPT, "sandboxd-job-launch",
    nodePath, paths.runnerPath, paths.requestPath, paths.statePath,
  ];
}

/**
 * Self-contained daemon-owned ESM runner. It accepts one request-file path;
 * caller-controlled argv and environment are parsed from JSON and passed to
 * `spawn` with `shell:false`.
 */
export const JOB_RUNNER_TEXT = String.raw`import { spawn } from "node:child_process";
import { open, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";

const VERSION = 1;
const EVENT_BYTES = 65536;
const EVENT_PAYLOAD = EVENT_BYTES - 1;
const CANCEL_GRACE_MS = 5000;
const requestPath = process.argv[2];
if (!requestPath) process.exit(70);
const jobDir = dirname(requestPath);
const statePath = join(jobDir, "state.json");
const ackPath = join(jobDir, "ack.json");
const cancelPath = join(jobDir, "cancel.json");
const eventsDir = join(jobDir, "events");
let tempCounter = 0;

function record(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(label);
  return value;
}
function keys(value, allowed, optional) {
  const actual = Object.keys(value);
  for (const key of actual) if (!allowed.includes(key)) throw new Error("unknown " + key);
  for (const key of allowed) if (!(optional || []).includes(key) && !(key in value)) throw new Error("missing " + key);
}
function int(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("integer");
  return value;
}
function text(value, pattern, max) {
  if (typeof value !== "string" || Buffer.byteLength(value) > max || !pattern.test(value)) throw new Error("text");
  return value;
}
function parseRequest(raw) {
  const value = record(JSON.parse(raw), "request");
  keys(value, ["version","commandId","nonce","bootId","argv","cwd","executionCwd","workspaceRoot","env","timeoutMs","maxUnackedOutputBytes","verifyKernelBootId"]);
  if (value.version !== VERSION) throw new Error("version");
  text(value.commandId, /^cmd_[a-z2-7]{26}$/, 30);
  text(value.nonce, /^[a-f0-9]{32,64}$/, 64);
  text(value.bootId, /^[a-f0-9-]{1,128}$/, 128);
  if (!Array.isArray(value.argv) || value.argv.length < 1 || value.argv.length > 1024) throw new Error("argv");
  let argvBytes = 0;
  for (const arg of value.argv) {
    if (typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg) > 8192) throw new Error("arg");
    argvBytes += Buffer.byteLength(arg);
  }
  if (argvBytes > 65536) throw new Error("argv bytes");
  text(value.cwd, /^\/(?!.*\0).{0,1023}$/, 1024);
  text(value.executionCwd, /^\/(?!.*\0).{0,1023}$/, 1024);
  text(value.workspaceRoot, /^\/(?!.*\0).{0,1023}$/, 1024);
  const env = record(value.env, "env");
  if (Object.keys(env).length > 64) throw new Error("env count");
  for (const [name, item] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.length > 128 || name === "PATH" || name === "ENV" || name === "BASH_ENV" || name === "SHELLOPTS" || name === "IFS" || name === "PS4" || name.startsWith("LD_")) throw new Error("env name");
    if (typeof item !== "string" || item.includes("\0") || Buffer.byteLength(item) > 8192) throw new Error("env value");
  }
  int(value.timeoutMs, 1, 1800000);
  int(value.maxUnackedOutputBytes, EVENT_BYTES, 67108864);
  if (typeof value.verifyKernelBootId !== "boolean") throw new Error("boot verification");
  return value;
}
async function atomicWrite(path, data) {
  const temp = path + ".tmp-" + process.pid + "-" + (++tempCounter);
  const handle = await open(temp, "wx", 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, path);
}
async function startTicks(pid) {
  const stat = await readFile("/proc/" + pid + "/stat", "utf8");
  const rest = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const ticks = rest[19];
  if (!ticks || !/^\d+$/.test(ticks)) throw new Error("proc stat");
  return ticks;
}
function inside(root, target) {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path));
}

const request = parseRequest(await readFile(requestPath, "utf8"));
const bootId = request.bootId;
if (request.verifyKernelBootId) {
  const kernelBootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (kernelBootId !== bootId) process.exit(72);
}
await mkdir(eventsDir, { recursive: true, mode: 0o700 });
const workspace = await realpath(request.workspaceRoot);
const cwd = await realpath(request.executionCwd);
if (!inside(workspace, cwd)) process.exit(73);
const runner = {
  pid: process.pid,
  startTicks: request.verifyKernelBootId ? await startTicks(process.pid) : "0",
};
let childIdentity;
let child;
let childDone;
let nextEvent = 1;
let earliestEvent = 1;
let unackedBytes = 0;
const retained = new Map();
let stopReason = null;
let killTimer;
let timeoutTimer;
let work = Promise.resolve();
let workFailed = false;
function state(terminal) {
  return {
    version: VERSION, commandId: request.commandId, nonce: request.nonce, bootId,
    state: terminal ? "terminal" : "running", runner,
    ...(childIdentity ? { child: childIdentity } : {}),
    nextEvent, earliestEvent,
    ...(terminal ? { terminal } : {}),
  };
}
async function writeState(terminal) { await atomicWrite(statePath, JSON.stringify(state(terminal))); }
function enqueue(fn) {
  work = work.then(fn).catch(() => { workFailed = true; requestStop("stream-lost"); });
}
function requestStop(reason) {
  if (stopReason === null) stopReason = reason;
  if (!childIdentity) return;
  try { process.kill(-childIdentity.pid, "SIGTERM"); } catch {}
  if (!killTimer) killTimer = setTimeout(() => {
    try { process.kill(-childIdentity.pid, "SIGKILL"); } catch {}
  }, CANCEL_GRACE_MS);
}
async function publish(kind, input) {
  if (stopReason === "output-limit" || workFailed) return;
  const bytes = Buffer.from(input);
  for (let offset = 0; offset < bytes.length; offset += EVENT_PAYLOAD) {
    const payload = bytes.subarray(offset, offset + EVENT_PAYLOAD);
    const framedBytes = payload.length + 1;
    if (unackedBytes + framedBytes > request.maxUnackedOutputBytes) {
      requestStop("output-limit");
      return;
    }
    const framed = Buffer.allocUnsafe(framedBytes);
    framed[0] = kind === "stdout" ? 1 : 2;
    payload.copy(framed, 1);
    const sequence = nextEvent;
    const name = String(sequence).padStart(12, "0") + ".bin";
    await atomicWrite(join(eventsDir, name), framed);
    retained.set(sequence, framedBytes);
    unackedBytes += framedBytes;
    nextEvent += 1;
    await writeState();
  }
}
async function consumeAck() {
  let value;
  try { value = record(JSON.parse(await readFile(ackPath, "utf8")), "ack"); } catch { return; }
  try {
    keys(value, ["version","nonce","sequence"]);
    if (value.version !== VERSION || value.nonce !== request.nonce) return;
    const through = int(value.sequence, 0, nextEvent - 1);
    for (const [sequence, size] of retained) {
      if (sequence > through) continue;
      await rm(join(eventsDir, String(sequence).padStart(12, "0") + ".bin"), { force: true });
      retained.delete(sequence);
      unackedBytes -= size;
    }
    earliestEvent = Math.max(earliestEvent, through + 1);
    await writeState();
  } catch {}
}
async function consumeCancel() {
  let value;
  try { value = record(JSON.parse(await readFile(cancelPath, "utf8")), "cancel"); } catch { return; }
  try {
    keys(value, ["version","nonce","cause"]);
    if (value.version !== VERSION || value.nonce !== request.nonce) return;
    if (!["user","timeout","stop","destroy"].includes(value.cause)) return;
    requestStop(value.cause === "timeout" ? "timeout" : "canceled");
  } catch {}
}

try {
  child = spawn(request.argv[0], request.argv.slice(1), {
    cwd, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/workspace/.sandboxd/toolchain/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: workspace, LANG: "C.UTF-8", ...request.env },
  });
  childDone = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  childIdentity = {
    pid: child.pid,
    startTicks: request.verifyKernelBootId ? await startTicks(child.pid) : "0",
  };
  child.stdout.on("data", (data) => enqueue(() => publish("stdout", data)));
  child.stderr.on("data", (data) => enqueue(() => publish("stderr", data)));
  await writeState();
} catch {
  await writeState({ kind: "error", reason: "launch-failed" });
  process.exit(0);
}

const controlTimer = setInterval(() => enqueue(async () => { await consumeAck(); await consumeCancel(); }), 50);
timeoutTimer = setTimeout(() => requestStop("timeout"), request.timeoutMs);
const result = await childDone;
clearInterval(controlTimer);
clearTimeout(timeoutTimer);
if (killTimer) clearTimeout(killTimer);
await work;
let terminal;
if (stopReason) terminal = { kind: "error", reason: stopReason };
else if (typeof result.code === "number") terminal = { kind: "exit", exitCode: Math.max(0, Math.min(255, result.code)) };
else terminal = { kind: "error", reason: "stream-lost" };
await writeState(terminal);
`;

function parseJobRequestObject(input: unknown): JobRequest {
  const value = asRecord(input, "job request");
  assertKeys(value, [
    "version", "commandId", "nonce", "bootId", "argv", "cwd", "executionCwd", "workspaceRoot",
    "env", "timeoutMs", "maxUnackedOutputBytes", "verifyKernelBootId",
  ], "job request");
  if (value["version"] !== JOB_PROTOCOL_VERSION) throw new Error("job request version is unsupported");
  const commandId = parseCommandId(value["commandId"]);
  const nonce = parseText(value["nonce"], NONCE_PATTERN, "nonce");
  const bootId = parseText(value["bootId"], BOOT_ID_PATTERN, "boot id");
  const argv = ArgvSchema.parse(value["argv"]);
  const cwd = WorkspacePathSchema.parse(value["cwd"]);
  const executionCwd = parseAbsolutePath(value["executionCwd"], "execution cwd");
  const workspaceRoot = parseAbsolutePath(value["workspaceRoot"], "workspace root");
  const env = EnvSchema.parse(value["env"]);
  const timeoutMs = parseInteger(value["timeoutMs"], 1, 1_800_000, "timeout");
  const maxUnackedOutputBytes = parseInteger(
    value["maxUnackedOutputBytes"], JOB_EVENT_CHUNK_BYTES, 64 * 1024 * 1024, "output bound",
  );
  if (typeof value["verifyKernelBootId"] !== "boolean") {
    throw new Error("job request boot verification flag is invalid");
  }
  return {
    version: JOB_PROTOCOL_VERSION, commandId, nonce, bootId, argv, cwd, executionCwd,
    workspaceRoot, env, timeoutMs, maxUnackedOutputBytes,
    verifyKernelBootId: value["verifyKernelBootId"],
  };
}

function parseStateBase(value: Record<string, unknown>): JobStateBase {
  if (value["version"] !== JOB_PROTOCOL_VERSION) throw new Error("job state version is unsupported");
  const nextEvent = parseInteger(value["nextEvent"], 1, MAX_EVENT_SEQUENCE, "next event");
  const earliestEvent = parseInteger(value["earliestEvent"], 1, nextEvent, "earliest event");
  return {
    version: JOB_PROTOCOL_VERSION,
    commandId: parseCommandId(value["commandId"]),
    nonce: parseText(value["nonce"], NONCE_PATTERN, "nonce"),
    bootId: parseText(value["bootId"], BOOT_ID_PATTERN, "boot id"),
    runner: parseProcess(value["runner"], "runner"),
    nextEvent,
    earliestEvent,
  };
}

function parseProcess(input: unknown, label: string): JobProcessIdentity {
  const value = asRecord(input, label);
  assertKeys(value, ["pid", "startTicks"], label);
  return {
    pid: parseInteger(value["pid"], 2, MAX_PID, `${label} pid`),
    startTicks: parseText(value["startTicks"], /^\d{1,32}$/u, `${label} start ticks`),
  };
}

function parseTerminal(input: unknown): JobTerminal {
  const value = asRecord(input, "terminal result");
  if (value["kind"] === "exit") {
    assertKeys(value, ["kind", "exitCode"], "terminal result");
    return { kind: "exit", exitCode: parseInteger(value["exitCode"], 0, 255, "exit code") };
  }
  if (value["kind"] === "error") {
    assertKeys(value, ["kind", "reason"], "terminal result");
    const reasons = ["launch-failed", "timeout", "canceled", "output-limit", "stream-lost"] as const;
    if (!(reasons as readonly unknown[]).includes(value["reason"])) {
      throw new Error("terminal result has an invalid reason");
    }
    type ErrorReason = Extract<JobTerminal, { kind: "error" }>["reason"];
    return { kind: "error", reason: value["reason"] as ErrorReason };
  }
  throw new Error("terminal result has an invalid kind");
}

function parseJson(input: string | Uint8Array, label: string): unknown {
  try {
    const text = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
    if (Buffer.byteLength(text, "utf8") > 64 * 1024) throw new Error("too large");
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} is not valid bounded JSON`);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} has an unknown field`);
  }
  for (const key of allowed) {
    if (!optional.includes(key) && !Object.hasOwn(value, key)) throw new Error(`${label} is missing a field`);
  }
}

function parseCommandId(value: unknown): string {
  return CommandIdSchema.parse(value);
}

function parseText(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function parseAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== "string" || !ABSOLUTE_PATH_PATTERN.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function parseInteger(value: unknown, min: number, max: number, label: string): number {
  if (!isSafeIntBetween(value, min, max)) throw new Error(`${label} is out of range`);
  return value;
}

function isSafeIntBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * The §9.2 launch shim. SPEC.md §9.2 [R2-2], §9.4 [R1-5].
 *
 * "The command journals as `accepted`, then launches under a shim held by
 * `execStream` [A0 F3]. The shim (fixed daemon-owned text; user argv passed
 * only as positional parameters) runs with a minimal daemon-owned
 * environment, creates a new process group (`setsid`), writes
 * `<pgid> <bootId>` to `/run/sbx/<commandId>.pid`, prints a handshake line
 * `SBX-LAUNCHED <commandId>` to stdout, applies the user environment, and
 * `exec`s the user argv."
 *
 * The text below is **fixed**. Nothing a caller supplies is ever interpolated
 * into it — argv, env, paths and ids all arrive as positional parameters, so
 * there is no shell-quoting question to get wrong. That is the whole point of
 * §9.2's "user argv passed only as positional parameters".
 *
 * ## Positional contract
 *
 * ```text
 * $1  pidfile directory      (created if absent)
 * $2  pidfile path           (receives "<pgid> <bootId>")
 * $3  bootId                 (§9.4: the pidfile is only trusted if it matches)
 * $4  commandId              (echoed in the handshake line)
 * $5… env assignments, then the user command and its arguments
 * ```
 *
 * ## Two deviations from §9.2's letter, both flagged
 *
 * 1. **`setsid` is the backend's job, not the shim's.** The shim records `$$`
 *    as the pgid, which is correct precisely when the shim leads its process
 *    group — and `SandboxBackend.execStream` is documented to guarantee that
 *    (`FakeBackend` spawns detached, which is `setsid(2)`; a guest backend puts
 *    `setsid` in the argv it hands the SDK). Moving the mechanism one layer
 *    down keeps one shim text working on a guest that may not ship
 *    util-linux's `setsid`, and the observable contract — a signalable pgid in
 *    the pidfile — is unchanged.
 * 2. **The user command is re-entered through a fixed `sh -c 'exec "$@"'`.**
 *    Without it, `env` would parse an argv[0] like `PATH=/tmp/evil` as an
 *    assignment, silently reinstating a name §9.1 [R1-10] denylists. The
 *    wrapper makes every user argv element a positional parameter of a fixed
 *    script, so it can only ever be a program name or an argument. It costs no
 *    runtime process: the inner `sh` `exec`s straight into the user program.
 */

/** §9.2: "prints a handshake line `SBX-LAUNCHED <commandId>` to stdout". */
export const HANDSHAKE_PREFIX = "SBX-LAUNCHED";

/** The guest directory the pidfiles live in (§9.2). */
export const PIDFILE_DIR = "/run/sbx";

/** §10.1: the guest workspace root, and the default cwd for a command. */
export const DEFAULT_CWD = "/workspace";

/**
 * A generous but finite bound on how much stdout may arrive before the
 * handshake. The line is ~40 bytes; anything larger means the shim is not what
 * is running, so the launch is failed rather than trusted (§9.2: "if the
 * stream ends before the handshake, the command is `failed`").
 */
export const MAX_HANDSHAKE_BYTES = 4096;

/** The fixed shim text. Never templated, never interpolated. */
export const SHIM_TEXT = `piddir=$1
pidfile=$2
bootid=$3
commandid=$4
shift 4
mkdir -p "$piddir" 2>/dev/null
printf '%s %s' "$$" "$bootid" > "$pidfile"
printf '${HANDSHAKE_PREFIX} %s\\n' "$commandid"
exec env "$@"
`;

/** Marker used when the fixed shim is supplied inline to the guest shell. */
export const INLINE_SHIM = "inline:sandboxd-command-shim";

/** The fixed inner script that re-enters the user argv positionally. */
export const ARGV_TRAMPOLINE = 'exec "$@"';

/** §9.2: the guest path of a command's pidfile. */
export function pidfilePath(commandId: string): string {
  return `${PIDFILE_DIR}/${commandId}.pid`;
}

export interface ShimInvocation {
  readonly shimPath: string;
  readonly commandId: string;
  readonly bootId: string;
  /**
   * The pidfile directory and path **as the backend's exec will see them**.
   * §9.2 names the guest paths (`/run/sbx/<commandId>.pid`); a backend whose
   * "guest" is rooted elsewhere (`FakeBackend`) resolves them first, which is
   * what `SandboxBackend.guestPathPrefix` exists for.
   */
  readonly pidfileDir: string;
  readonly pidfilePath: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Build the argv that launches one command under the shim.
 *
 * Env is passed as `NAME=VALUE` operands consumed by `env`, so the user
 * environment is applied *by the shim, immediately before exec* rather than
 * inherited by the shim itself — which is what §9.2 means by "runs with a
 * minimal daemon-owned environment ... applies the user environment".
 */
export function buildShimArgv(invocation: ShimInvocation): string[] {
  const envPairs = Object.entries(invocation.env)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`);

  const args = [
    invocation.pidfileDir,
    invocation.pidfilePath,
    invocation.bootId,
    invocation.commandId,
    ...envPairs,
    "/bin/sh",
    "-c",
    ARGV_TRAMPOLINE,
    "sbx",
    ...invocation.argv,
  ];

  if (invocation.shimPath === INLINE_SHIM) {
    return ["/bin/sh", "-c", SHIM_TEXT, "sbx-shim", ...args];
  }

  return [
    "/bin/sh",
    invocation.shimPath,
    ...args,
  ];
}

/** §9.4: `kill` delivered to a process group, by argv, never through a shell. */
export function buildKillArgv(pgid: number, signal: "TERM" | "KILL"): string[] {
  return ["/bin/kill", `-${signal}`, "--", `-${pgid}`];
}

// --------------------------------------------------------------------------
// Handshake parsing
// --------------------------------------------------------------------------

export type HandshakeResult =
  | { readonly kind: "pending" }
  | { readonly kind: "ok"; readonly rest: Uint8Array }
  | { readonly kind: "mismatch" };

/**
 * Look for the handshake line at the head of a command's stdout.
 *
 * §9.2: "the line is consumed, not spooled" — hence `rest`, which is
 * everything after the newline and the only bytes the spool ever sees.
 */
export function readHandshake(buffered: Uint8Array, commandId: string): HandshakeResult {
  const expected = `${HANDSHAKE_PREFIX} ${commandId}\n`;
  const text = Buffer.from(buffered).toString("utf8");
  const newline = text.indexOf("\n");
  if (newline === -1) {
    if (buffered.byteLength > MAX_HANDSHAKE_BYTES) return { kind: "mismatch" };
    // A partial line could still become the handshake.
    return expected.startsWith(text) ? { kind: "pending" } : { kind: "mismatch" };
  }
  const line = text.slice(0, newline + 1);
  if (line !== expected) return { kind: "mismatch" };
  return { kind: "ok", rest: new Uint8Array(buffered.subarray(Buffer.byteLength(line, "utf8"))) };
}

// --------------------------------------------------------------------------
// Pidfile parsing (§9.4)
// --------------------------------------------------------------------------

/** §9.4: "a bounded decimal pgid". Linux caps pids at 2^22; be generous. */
const MAX_PGID = 4_194_304;
const PIDFILE_PATTERN = /^(\d{1,7}) ([\x21-\x7e]{1,128})$/u;

/**
 * §9.4: "reads the pidfile with a strict parser — bounded decimal pgid +
 * matching bootId, rejected otherwise".
 *
 * The pidfile "lives in the guest and is forgeable; per-command cancel is
 * explicitly cooperative (§2)". Strictness here does not make it trustworthy —
 * it bounds what a forged file can ask the daemon to do to a plausible pgid in
 * the current boot, which §9.4 accepts as "at worst kill other guest processes
 * in the same (single-tenant, disposable) VM".
 */
export function parsePidfile(contents: string, expectedBootId: string): number | null {
  const match = PIDFILE_PATTERN.exec(contents.trim());
  if (match === null) return null;
  if (match[2] !== expectedBootId) return null;
  const pgid = Number(match[1]);
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid > MAX_PGID) return null;
  return pgid;
}

/**
 * Fixed launch shim for guest commands.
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
 * there is no shell-quoting question to get wrong.
 *
 * ## Positional contract
 *
 * ```text
 * $1  pidfile directory      (created if absent)
 * $2  pidfile path           (receives "<pgid> <bootId>")
 * $3  bootId                 (the pidfile is trusted only when this matches)
 * $4  commandId              (echoed in the handshake line)
 * $5… env assignments, then the user command and its arguments
 * ```
 *
 * ## Process-group and argv handling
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
 *    assignment, silently reinstating a denied environment name. The
 *    wrapper makes every user argv element a positional parameter of a fixed
 *    script, so it can only ever be a program name or an argument. It costs no
 *    runtime process: the inner `sh` `exec`s straight into the user program.
 */

/** Prefix for the launch handshake consumed by the daemon. */
export const HANDSHAKE_PREFIX = "SBX-LAUNCHED";

/** Guest directory containing command pidfiles. */
export const PIDFILE_DIR = "/run/sbx";

/** Guest workspace root and default command working directory. */
export const DEFAULT_CWD = "/workspace";

/**
 * A generous but finite bound on how much stdout may arrive before the
 * handshake. The line is ~40 bytes; anything larger means the shim is not what
 * is running, so the launch is failed rather than trusted.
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

/** Return the guest path of a command's pidfile. */
export function pidfilePath(commandId: string): string {
  return `${PIDFILE_DIR}/${commandId}.pid`;
}

export interface ShimInvocation {
  readonly shimPath: string;
  readonly commandId: string;
  readonly bootId: string;
  /**
   * The pidfile directory and path **as the backend's exec will see them**.
   * A backend whose guest is rooted elsewhere (`FakeBackend`) resolves guest
   * paths before invoking the shim.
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
 * inherited by the shim itself. The shim therefore runs with only its minimal,
 * daemon-owned environment.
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

/** Build an argv-only `kill` invocation targeting a process group. */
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
 * The line is consumed rather than spooled; `rest` contains the bytes after
 * the newline and is the only part forwarded to the spool.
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
// Pidfile parsing
// --------------------------------------------------------------------------

/** Linux caps PIDs at 2^22; accept that entire range. */
const MAX_PGID = 4_194_304;
const PIDFILE_PATTERN = /^(\d{1,7}) ([\x21-\x7e]{1,128})$/u;

/**
 * Parse a bounded decimal process-group ID and require the current boot ID.
 * The guest can forge this file, so strictness does not make it trustworthy;
 * it only bounds a forged request to a plausible process group in the current
 * single-tenant, disposable VM.
 */
export function parsePidfile(contents: string, expectedBootId: string): number | null {
  const match = PIDFILE_PATTERN.exec(contents.trim());
  if (match === null) return null;
  if (match[2] !== expectedBootId) return null;
  const pgid = Number(match[1]);
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid > MAX_PGID) return null;
  return pgid;
}

/**
 * A1 spike #3 (SPEC.md §15.3): the execStream failure-mode map, and
 * Machine.stop / Machine.delete blocking behavior with and without a live
 * stream. Gates the §8.5/§9.4 teardown semantics [rev-2].
 *
 * Run on debian-mbp from a directory whose node_modules has smolmachines:
 *   node a1-3-execstream.mjs all        # orchestrator: each probe is a child
 *   node a1-3-execstream.mjs <probe>    # single probe
 *
 * Each probe runs in its own child process with a watchdog so a genuinely
 * blocking SDK call cannot wedge the spike; a timeout is itself a finding
 * ("BLOCKED>Ns"), not a failure.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const MACHINE = "sbx-spike-a13";
const WATCHDOG_S = 90;

const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const j = (v) => JSON.stringify(v);

// The §9.2 shim, verbatim shape: fixed text, user argv positional, never
// interpolated. Handshake line SBX-LAUNCHED <commandId> printed after the
// pidfile write, before exec of user argv.
const SHIM = `
set -e
cmd_id="$1"; shift
mkdir -p /run/sbx
setsid sh -c '
  echo "$$ $(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo no-boot-id)" > "/run/sbx/'"$cmd_id"'.pid"
  echo "SBX-LAUNCHED '"$cmd_id"'"
  exec "$@"
' inner "$@"
`;

async function machine(Machine, opts = {}) {
  try {
    const m = await Machine.connect(MACHINE);
    return m;
  } catch {
    return Machine.create({ name: MACHINE, persistent: true, resources: { cpus: 1, memoryMb: 1024 }, ...opts });
  }
}

async function collect(stream, label, maxEvents = Infinity) {
  const events = [];
  try {
    for await (const ev of stream) {
      events.push(ev);
      log(`  [${label}]`, j(ev));
      if (events.length >= maxEvents) break;
    }
    return { events, end: "iterator-done" };
  } catch (e) {
    return { events, end: `threw: ${e.constructor.name}: ${e.message}` };
  }
}

const probes = {
  // F5 verification on the installed version: raw event object shapes.
  async baseline({ Machine }) {
    const m = await machine(Machine);
    const r = await collect(m.execStream(["sh", "-c", "echo out1; echo err1 >&2; printf out2; exit 7"]), "base");
    log("RESULT baseline:", j(r));
    await m.stop();
  },

  // §9.2 shim viability in the real guest: setsid, /run/sbx, boot_id,
  // handshake ordering, pgid captured, and pgid-kill from a second exec.
  async shim({ Machine }) {
    const m = await machine(Machine);
    const events = [];
    let pid = "";
    const streamDone = (async () => {
      for await (const ev of m.execStream(["sh", "-c", SHIM, "shim0", "cmd_test1", "sleep", "300"])) {
        events.push(ev);
        log("  [shim]", j(ev));
      }
      return "done";
    })().catch((e) => `threw: ${e.message}`);
    await new Promise((r) => setTimeout(r, 1500));
    const pidfile = await m.exec(["cat", "/run/sbx/cmd_test1.pid"]);
    pid = pidfile.stdout.trim();
    log("RESULT shim pidfile:", j(pid));
    const killTerm = await m.exec(["sh", "-c", `kill -TERM -- -${pid.split(" ")[0]} && echo KILLED`]);
    log("RESULT shim kill -TERM pgid:", j(killTerm.stdout.trim()), "exit", killTerm.exitCode);
    const end = await Promise.race([streamDone, new Promise((r) => setTimeout(() => r("STREAM-STILL-LIVE-5s"), 5000))]);
    log("RESULT shim stream end after TERM:", j(end), "events:", j(events));
    await m.stop();
  },

  // Signal death: what does the exit event look like for SIGKILL in-guest?
  async sigdeath({ Machine }) {
    const m = await machine(Machine);
    const r = await collect(m.execStream(["sh", "-c", "kill -9 $$"]), "sig");
    log("RESULT sigdeath:", j(r));
    await m.stop();
  },

  // SDK error map: exec on a stopped machine; connect to a nonexistent name.
  async sdkerrors({ Machine }) {
    const m = await machine(Machine);
    await m.stop();
    try {
      const r = await collect(m.execStream(["true"]), "stopped", 3);
      log("RESULT exec-on-stopped:", j(r));
    } catch (e) {
      log("RESULT exec-on-stopped threw synchronously:", e.constructor.name, e.message);
    }
    try {
      await Machine.connect("sbx-does-not-exist-xyz");
      log("RESULT connect-nonexistent: RESOLVED (unexpected)");
    } catch (e) {
      log("RESULT connect-nonexistent threw:", e.constructor.name, e.message);
    }
  },

  // F4 on 1.7.4: does stop() block while a stream is live? What does the
  // stream observe when stop eventually proceeds / is forced?
  async stopwhilelive({ Machine }) {
    const m = await machine(Machine);
    const streamRes = collect(m.execStream(["sleep", "300"]), "live");
    await new Promise((r) => setTimeout(r, 1000));
    const t0 = performance.now();
    const stopRes = await Promise.race([
      m.stop().then(() => `stop-returned-${(performance.now() - t0).toFixed(0)}ms`),
      new Promise((r) => setTimeout(() => r("stop-BLOCKED>20s"), 20_000)),
    ]);
    log("RESULT stop-while-live:", stopRes);
    const sr = await Promise.race([streamRes, new Promise((r) => setTimeout(() => r("stream-STILL-LIVE-5s-after"), 5000))]);
    log("RESULT stream after stop attempt:", j(sr));
  },

  // rev-2's central question: can delete() complete/block with a live stream,
  // and does it block on SDK-internal state even with NO live stream?
  async deletewhilelive({ Machine }) {
    const m = await Machine.create({ name: MACHINE + "-del", persistent: true, resources: { cpus: 1, memoryMb: 512 } });
    const streamRes = collect(m.execStream(["sleep", "300"]), "del-live");
    await new Promise((r) => setTimeout(r, 1000));
    const t0 = performance.now();
    const delRes = await Promise.race([
      m.delete().then(() => `delete-returned-${(performance.now() - t0).toFixed(0)}ms`),
      new Promise((r) => setTimeout(() => r("delete-BLOCKED>20s"), 20_000)),
    ]);
    log("RESULT delete-while-live:", delRes);
    const sr = await Promise.race([streamRes, new Promise((r) => setTimeout(() => r("stream-STILL-LIVE-5s-after"), 5000))]);
    log("RESULT stream after delete attempt:", j(sr));
  },

  async deletenostream({ Machine }) {
    const m = await Machine.create({ name: MACHINE + "-del2", persistent: true, resources: { cpus: 1, memoryMb: 512 } });
    await collect(m.execStream(["true"]), "warm");
    const t0 = performance.now();
    await m.delete();
    log(`RESULT delete-no-stream: ${(performance.now() - t0).toFixed(0)}ms`);
  },

  // Guest OOM under the memory limit: stream behavior + machine state after.
  async oom({ Machine }) {
    const m = await Machine.create({ name: MACHINE + "-oom", persistent: true, resources: { cpus: 1, memoryMb: 512 } });
    const r = await collect(
      m.execStream(["sh", "-c", "a=x; while :; do a=$a$a$a$a; done"]),
      "oom",
    );
    log("RESULT oom stream:", j(r));
    const state = await m.state().catch((e) => `state threw: ${e.message}`);
    log("RESULT oom machine state after:", j(state));
    const echo = await m.exec(["echo", "alive"]).catch((e) => ({ stdout: `exec threw: ${e.message}` }));
    log("RESULT oom exec-after:", j(echo.stdout ?? echo));
    await m.delete().catch((e) => log("oom delete threw:", e.message));
  },

  // §9.6 needs ≤8 concurrent commands: are concurrent execStreams supported?
  async concurrentstreams({ Machine }) {
    const m = await machine(Machine);
    const streams = [1, 2, 3].map((i) =>
      collect(m.execStream(["sh", "-c", `sleep ${i * 0.3}; echo done-${i}`]), `cc${i}`),
    );
    const rs = await Promise.all(streams);
    log("RESULT concurrent streams:", j(rs.map((r) => r.end)));
    await m.stop();
  },

  async cleanup({ Machine }) {
    for (const name of [MACHINE, MACHINE + "-del", MACHINE + "-del2", MACHINE + "-oom"]) {
      try {
        const m = await Machine.connect(name);
        await m.delete();
        log("cleaned", name);
      } catch {
        log("absent", name);
      }
    }
  },
};

const ORDER = [
  "baseline", "shim", "sigdeath", "sdkerrors", "concurrentstreams",
  "deletenostream", "oom", "stopwhilelive", "deletewhilelive", "cleanup",
];

const arg = process.argv[2];
if (arg === "all") {
  const summary = [];
  for (const name of ORDER) {
    console.log(`\n===== PROBE ${name} =====`);
    const r = spawnSync(process.execPath, [SELF, name], {
      timeout: WATCHDOG_S * 1000,
      encoding: "utf8",
      stdio: ["ignore", "inherit", "inherit"],
    });
    const status = r.signal ? `WATCHDOG-KILLED(${r.signal})` : `exit=${r.status}`;
    summary.push(`${name}: ${status}`);
    console.log(`===== END ${name}: ${status} =====`);
  }
  console.log("\n===== SUMMARY =====");
  for (const line of summary) console.log(line);
} else if (probes[arg]) {
  const { Machine } = await import("smolmachines");
  await probes[arg]({ Machine });
  process.exit(0);
} else {
  console.error(`usage: node a1-3-execstream.mjs all|${ORDER.join("|")}`);
  process.exit(2);
}

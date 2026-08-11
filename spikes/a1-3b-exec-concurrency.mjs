/**
 * A1 spike #3 follow-up: is plain Machine.exec() usable while an execStream
 * is live? The first run suggested exec blocks until the live stream ends,
 * which would break §9.4's "signal the process group via SDK exec" — the kill
 * would deadlock behind the very stream it is trying to settle. If so, the
 * §9.4 kill path must use a second execStream instead.
 */
import { Machine } from "smolmachines";

const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const NAME = "sbx-spike-a13b";

const m = await Machine.create({ name: NAME, persistent: true, resources: { cpus: 1, memoryMb: 512 } });

// Hold a live stream.
const held = (async () => {
  const events = [];
  for await (const ev of m.execStream(["sleep", "60"])) events.push(ev);
  return events;
})();
await new Promise((r) => setTimeout(r, 800));

// Probe 1: plain exec while stream live, 5 s watchdog.
const t0 = performance.now();
const execRes = await Promise.race([
  m.exec(["echo", "exec-ok"]).then((r) => `returned "${r.stdout.trim()}" in ${(performance.now() - t0).toFixed(0)}ms`),
  new Promise((r) => setTimeout(() => r("exec-BLOCKED>5s"), 5000)),
]);
log("RESULT exec-while-stream-live:", execRes);

// Probe 2: second execStream while first is live, 5 s watchdog.
const t1 = performance.now();
const streamRes = await Promise.race([
  (async () => {
    const events = [];
    for await (const ev of m.execStream(["echo", "stream-ok"])) events.push(ev);
    return `completed ${JSON.stringify(events)} in ${(performance.now() - t1).toFixed(0)}ms`;
  })(),
  new Promise((r) => setTimeout(() => r("second-stream-BLOCKED>5s"), 5000)),
]);
log("RESULT second-execStream-while-live:", streamRes);

// Probe 3: kill the held command's process group via a second execStream.
const pidStream = await Promise.race([
  (async () => {
    const events = [];
    for await (const ev of m.execStream(["sh", "-c", "ps -o pid,pgid,comm | grep -w sleep || ps"])) events.push(ev);
    return events.filter((e) => e.kind === "stdout").map((e) => e.data).join("");
  })(),
  new Promise((r) => setTimeout(() => r("ps-BLOCKED"), 5000)),
]);
log("RESULT ps via stream:", JSON.stringify(pidStream));
const pgid = typeof pidStream === "string" && pidStream !== "ps-BLOCKED"
  ? (pidStream.match(/^\s*(\d+)\s+(\d+)\s+sleep/m) ?? [])[2]
  : undefined;
if (pgid) {
  const killRes = await Promise.race([
    (async () => {
      const events = [];
      for await (const ev of m.execStream(["kill", "-KILL", `-${pgid}`])) events.push(ev);
      return JSON.stringify(events);
    })(),
    new Promise((r) => setTimeout(() => r("kill-BLOCKED"), 5000)),
  ]);
  log("RESULT kill via stream:", killRes);
  const heldRes = await Promise.race([
    held.then((evs) => `held stream settled: ${JSON.stringify(evs)}`),
    new Promise((r) => setTimeout(() => r("held-STILL-LIVE-5s-after-kill"), 5000)),
  ]);
  log("RESULT held stream after pgid SIGKILL:", heldRes);
} else {
  log("RESULT: could not determine pgid; skipping kill probe");
}

await Promise.race([m.delete(), new Promise((r) => setTimeout(r, 10_000))]);
log("done");
process.exit(0);

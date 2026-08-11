/**
 * A1 spike #3 follow-up 2: what CAN interrupt a live execStream on the local
 * target, given that exec/execStream/stop/delete all queue behind it?
 *
 * Probes: (1) writeFile/readFile while a stream is live (do file ops bypass
 * the exec queue? → enables a cancel-file protocol); (2) AsyncGenerator
 * .return() on a live stream (does it kill the guest process and release the
 * queue?); (3) ExecOptions.timeout on execStream (does the SDK enforce it
 * in-guest, and what event does expiry produce?).
 */
import { Machine } from "smolmachines";

const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const NAME = "sbx-spike-a13c";
const race = (p, ms, tag) => Promise.race([p, new Promise((r) => setTimeout(() => r(tag), ms))]);

const m = await Machine.create({ name: NAME, persistent: true, resources: { cpus: 1, memoryMb: 512 } });

// ---- Probe 1: file ops while a stream is live -------------------------
{
  const gen = m.execStream(["sleep", "30"]);
  const held = (async () => { const evs = []; for await (const ev of gen) evs.push(ev); return evs; })();
  await new Promise((r) => setTimeout(r, 800));

  const t0 = performance.now();
  const w = await race(
    m.writeFile("/run/cancel-test", "x").then(() => `writeFile-ok-${(performance.now() - t0).toFixed(0)}ms`),
    5000, "writeFile-BLOCKED>5s",
  );
  log("RESULT writeFile-while-live:", w);
  const t1 = performance.now();
  const r = await race(
    m.readFile("/run/cancel-test").then((b) => `readFile-ok "${b.toString()}" ${(performance.now() - t1).toFixed(0)}ms`),
    5000, "readFile-BLOCKED>5s",
  );
  log("RESULT readFile-while-live:", r);

  // ---- Probe 2: generator .return() on the live stream ---------------
  const t2 = performance.now();
  const ret = await race(
    gen.return().then((v) => `return()-resolved-${(performance.now() - t2).toFixed(0)}ms`),
    5000, "return()-BLOCKED>5s",
  );
  log("RESULT gen.return() on live stream:", ret);
  log("RESULT held iterator after return():", await race(held.then((e) => JSON.stringify(e)), 3000, "held-STILL-PENDING"));

  // Is the queue released now? A quick exec tells us.
  const t3 = performance.now();
  const q = await race(
    m.exec(["echo", "queue-free"]).then((r2) => `exec-ok "${r2.stdout.trim()}" ${(performance.now() - t3).toFixed(0)}ms`),
    5000, "exec-still-BLOCKED>5s",
  );
  log("RESULT exec after return():", q);

  // Did return() actually kill the guest process, or is sleep 30 still running?
  const ps = await race(
    m.exec(["sh", "-c", "ps | grep -w 'sleep 30' | grep -v grep || echo NO-SLEEP-PROCESS"]).then((r3) => r3.stdout.trim()),
    5000, "ps-BLOCKED",
  );
  log("RESULT guest process after return():", JSON.stringify(ps));
}

// ---- Probe 3: ExecOptions.timeout on execStream -----------------------
{
  const t0 = performance.now();
  const evs = [];
  let end = "iterator-done";
  try {
    for await (const ev of m.execStream(["sleep", "30"], { timeout: 2 })) evs.push(ev);
  } catch (e) {
    end = `threw: ${e.constructor?.name}: ${e.message}`;
  }
  log(`RESULT execStream timeout=2: ended in ${(performance.now() - t0).toFixed(0)}ms, end=${end}, events=${JSON.stringify(evs)}`);
  const after = await race(m.exec(["echo", "post-timeout"]).then((r) => r.stdout.trim()), 5000, "exec-BLOCKED");
  log("RESULT exec after timeout:", JSON.stringify(after));
  const ps = await race(
    m.exec(["sh", "-c", "ps | grep -w 'sleep 30' | grep -v grep || echo NO-SLEEP-PROCESS"]).then((r) => r.stdout.trim()),
    5000, "ps-BLOCKED",
  );
  log("RESULT guest process after timeout:", JSON.stringify(ps));
}

await race(m.delete(), 10_000, "delete-blocked");
log("done");
process.exit(0);

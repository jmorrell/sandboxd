/** Can ordinary shell detachment outlive a completed local exec call? */
import { Machine } from "smolmachines";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const image = process.env.SMOL_TEST_IMAGE;
const machine = await Machine.create({
  name: `smol-shell-detach-${process.pid}`,
  ...(image === undefined ? {} : { image }),
  persistent: true,
  resources: { cpus: 1, memoryMb: 512 },
});

try {
  for (const [label, launcher] of [
    ["plain", ""],
    ["nohup", "nohup "],
    ["setsid", "setsid "],
  ]) {
    const log = `/tmp/smol-detach-${label}.log`;
    const command = `${launcher}sh -c 'echo running; sleep 10; echo finished' >${log} 2>&1 </dev/null & echo $!`;
    const startedAt = performance.now();
    const result = await machine.exec(["sh", "-c", command], { timeout: 5 });
    const startDurationMs = Math.round(performance.now() - startedAt);
    const pid = result.stdout.trim();
    if (!/^\d+$/.test(pid)) throw new Error(`unexpected pid: ${JSON.stringify(pid)}`);
    await sleep(1_500);
    const probe = await machine.exec(
      ["sh", "-c", `kill -0 ${pid} 2>/dev/null && echo alive || echo dead; cat /proc/${pid}/stat 2>/dev/null || true; cat ${log}`],
      { timeout: 5 },
    );
    console.log({
      label,
      startDurationMs,
      afterExec: probe.stdout.trim().split("\n"),
    });
    if (label === "setsid") {
      await machine.exec(["sh", "-c", `kill -TERM -- -${pid}`]);
    } else {
      await machine.exec(["sh", "-c", `pkill -P ${pid} 2>/dev/null; kill ${pid} 2>/dev/null; true`]);
    }
    const stopped = await machine.exec(
      ["sh", "-c", `sleep 0.1; kill -0 ${pid} 2>/dev/null`],
      { timeout: 5 },
    );
    console.log({ label, stoppedByLaterExec: stopped.exitCode !== 0 });
  }
} finally {
  await machine.delete();
}

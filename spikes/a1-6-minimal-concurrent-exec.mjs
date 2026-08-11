/** Can two non-streaming local exec calls run at the same time? */
import { Machine } from "smolmachines";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const image = process.env.SMOL_TEST_IMAGE;
const machine = await Machine.create({
  name: `smol-concurrent-exec-${process.pid}`,
  ...(image === undefined ? {} : { image }),
  persistent: true,
  resources: { cpus: 1, memoryMb: 512 },
});

try {
  const first = machine.exec(["sh", "-c", "sleep 3; echo first"], { timeout: 10 });
  await sleep(250);

  const secondStartedAt = performance.now();
  const second = machine.exec(["sh", "-c", "echo second"], { timeout: 10 });
  const firstFinishedBeforeSecond = await Promise.race([
    first.then(() => true),
    second.then(() => false),
  ]);

  console.log({
    firstFinishedBeforeSecond,
    secondDurationMs: Math.round(performance.now() - secondStartedAt),
    first: (await first).stdout.trim(),
    second: (await second).stdout.trim(),
  });
} finally {
  await machine.delete();
}

/**
 * Can two local execStream calls run at the same time?
 *
 *   node spikes/a1-5-minimal-concurrent-execstream.mjs
 *   SMOL_TEST_IMAGE=node:24-bookworm node spikes/a1-5-minimal-concurrent-execstream.mjs
 */
import { Machine } from "smolmachines";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(machine, label, command) {
  for await (const event of machine.execStream(command, { timeout: 10 })) {
    if (event.kind === "stdout") console.log(`${label}: ${event.data.trim()}`);
  }
}

const image = process.env.SMOL_TEST_IMAGE;
const machine = await Machine.create({
  name: `smol-concurrent-streams-${process.pid}`,
  ...(image === undefined ? {} : { image }),
  persistent: true,
  resources: { cpus: 1, memoryMb: 512 },
});

try {
  const first = run(machine, "first", ["sh", "-c", "echo started; sleep 3; echo finished"]);
  await sleep(250);

  const secondStartedAt = performance.now();
  const second = run(machine, "second", ["sh", "-c", "echo finished"]);

  const firstFinishedBeforeSecond = await Promise.race([
    first.then(() => true),
    second.then(() => false),
  ]);
  await Promise.all([first, second]);

  console.log({
    image: image ?? "none",
    firstFinishedBeforeSecond,
    secondDurationMs: Math.round(performance.now() - secondStartedAt),
  });
} finally {
  await machine.delete();
}

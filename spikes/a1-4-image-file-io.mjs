import { Machine } from "smolmachines";

const image = process.env.SANDBOXD_MACHINE_IMAGE;
if (!image) throw new Error("SANDBOXD_MACHINE_IMAGE is required");

const name = `sbx-a1-4-${process.pid}`;
const machine = await Machine.create(
  {
    name,
    image,
    persistent: true,
    resources: { cpus: 1, memoryMb: 1024, storageGb: 4, network: true },
  },
  { target: "local" },
);

try {
  // Image-backed persistent exec does not pull implicitly. Production creation
  // performs the same explicit pull before exposing the machine as ready.
  const pulled = await machine.pullImage(image);
  await machine.writeFile("/workspace/from-sdk.txt", "sdk-write", 0o600);
  const sdkWriteFromImage = await machine.exec([
    "/bin/sh",
    "-c",
    "cat /workspace/from-sdk.txt 2>/dev/null || true",
  ]);

  await machine.exec([
    "/bin/sh",
    "-c",
    "printf image-write > /workspace/from-image.txt",
  ]);
  let imageWriteFromSdk;
  try {
    imageWriteFromSdk = (await machine.readFile("/workspace/from-image.txt")).toString("utf8");
  } catch (error) {
    imageWriteFromSdk = `ERROR:${error instanceof Error ? error.message : String(error)}`;
  }

  await machine.stop();
  const reconnected = await Machine.connect(name, { target: "local" });
  const afterRestart = await reconnected.exec([
    "/bin/sh",
    "-c",
    "printf 'sdk='; cat /workspace/from-sdk.txt 2>/dev/null || true; printf ' image='; cat /workspace/from-image.txt 2>/dev/null || true",
  ]);

  console.log(JSON.stringify({
    pulled,
    sdkWriteVisibleInImage: sdkWriteFromImage.stdout,
    imageWriteVisibleToSdk: imageWriteFromSdk,
    afterRestart: afterRestart.stdout,
  }, null, 2));
} finally {
  await machine.delete();
}

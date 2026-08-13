import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ClientControl, SandboxdConnection } from "@sandboxd/client";

import type { RpcHarness } from "./rpc-harness.js";
import { createRpcHarness } from "./rpc-harness.js";

let harness: RpcHarness;
let connection: SandboxdConnection;
let control: ClientControl;

beforeEach(async () => {
  harness = await createRpcHarness();
  connection = harness.open();
  control = await connection.authenticate(harness.grant);
});

afterEach(async () => {
  await harness.dispose();
});

describe("sandbox discovery over Cap'n Web", () => {
  it("creates, lists, opens, and updates metadata", async () => {
    const created = await control.create({
      operationId: "create",
      description: "dependencies installed",
      repository: "https://github.com/example/app",
      tags: { runtime: "node" },
    });

    expect(await control.listSandboxes({ tags: { runtime: "node" } })).toMatchObject([
      { sessionId: created.info.sessionId, description: "dependencies installed" },
    ]);

    const opened = await control.open(created.info.sessionId);
    await opened.session.updateMetadata({
      operationId: "metadata",
      description: "dependencies and Playwright installed",
      repository: "https://github.com/example/app",
      tags: { runtime: "node", browser: "playwright" },
    });

    expect(await control.listSandboxes({ tags: { runtime: "node", browser: "playwright" } }))
      .toMatchObject([{ description: "dependencies and Playwright installed" }]);
  });
});

/** The FIFO asynchronous mutex that serializes each session. */

import { describe, expect, it } from "vitest";

import { SessionMutex } from "../src/sessions/mutex.js";
import { deferred, tick } from "./helpers.js";

describe("SessionMutex", () => {
  it("serializes the same session in FIFO order", async () => {
    const mutex = new SessionMutex();
    const order: string[] = [];
    const gates = [deferred(), deferred(), deferred()];

    const runs = gates.map((gate, index) =>
      mutex.withSessionLock("sbx-a", async () => {
        order.push(`enter-${index}`);
        await gate.promise;
        order.push(`exit-${index}`);
      }),
    );

    await tick();
    expect(order).toEqual(["enter-0"]);

    gates[0]!.resolve();
    await tick();
    expect(order).toEqual(["enter-0", "exit-0", "enter-1"]);

    gates[1]!.resolve();
    gates[2]!.resolve();
    await Promise.all(runs);
    expect(order).toEqual([
      "enter-0",
      "exit-0",
      "enter-1",
      "exit-1",
      "enter-2",
      "exit-2",
    ]);
  });

  it("runs different sessions concurrently", async () => {
    const mutex = new SessionMutex();
    const started: string[] = [];
    const gateA = deferred();
    const gateB = deferred();

    const a = mutex.withSessionLock("sbx-a", async () => {
      started.push("a");
      await gateA.promise;
      return "a";
    });
    const b = mutex.withSessionLock("sbx-b", async () => {
      started.push("b");
      await gateB.promise;
      return "b";
    });

    await tick();
    expect(started).toEqual(["a", "b"]);

    gateB.resolve();
    gateA.resolve();
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
  });

  it("releases the lock when the body throws, without poisoning the queue", async () => {
    const mutex = new SessionMutex();
    const failing = mutex.withSessionLock("sbx-a", () => {
      throw new Error("boom");
    });
    await expect(failing).rejects.toThrow("boom");
    await expect(mutex.withSessionLock("sbx-a", () => "ok")).resolves.toBe("ok");
  });

  it("tracks queue depth and drops the key when it drains", async () => {
    const mutex = new SessionMutex();
    const gate = deferred();
    const first = mutex.withSessionLock("sbx-a", () => gate.promise);
    const second = mutex.withSessionLock("sbx-a", () => undefined);

    await tick();
    expect(mutex.queueDepth("sbx-a")).toBe(2);
    expect(mutex.isBusy("sbx-a")).toBe(true);
    expect(mutex.activeSessions()).toEqual(["sbx-a"]);

    gate.resolve();
    await Promise.all([first, second]);
    await tick();
    expect(mutex.queueDepth("sbx-a")).toBe(0);
    expect(mutex.isBusy("sbx-a")).toBe(false);
    expect(mutex.activeSessions()).toEqual([]);
  });

  it("supports a synchronous body", async () => {
    const mutex = new SessionMutex();
    await expect(mutex.withSessionLock("sbx-a", () => 42)).resolves.toBe(42);
  });
});

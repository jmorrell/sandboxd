/**
 * Per-connection in-flight call accounting. SPEC.md §6.2 [R1-7]:
 * "<= 32 in-flight calls per connection".
 */

import { afterEach, describe, expect, it } from "vitest";

import { asSandboxdError } from "@sandboxd/client";

import { SandboxdException } from "../src/errors.js";
import { CallLimiter, MAX_IN_FLIGHT_CALLS } from "../src/rpc/call-limiter.js";
import { guard } from "../src/rpc/wire-errors.js";
import type { RpcHarness } from "./rpc-harness.js";
import { createRequest, createRpcHarness } from "./rpc-harness.js";
import { deferred } from "./helpers.js";

let h: RpcHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

// --------------------------------------------------------------------------
// The counter itself
// --------------------------------------------------------------------------

describe("CallLimiter", () => {
  it("defaults to the §6.2 bound of 32", () => {
    expect(MAX_IN_FLIGHT_CALLS).toBe(32);
    expect(new CallLimiter().limit).toBe(32);
  });

  it("admits exactly `limit` concurrent calls", () => {
    const limiter = new CallLimiter(3);
    limiter.enter();
    limiter.enter();
    limiter.enter();
    expect(limiter.inFlight).toBe(3);
    expect(() => limiter.enter()).toThrow(SandboxdException);
    expect(limiter.inFlight).toBe(3);
  });

  it("refuses the excess with limit-exceeded carrying the bound (§6.1)", () => {
    const limiter = new CallLimiter(1);
    limiter.enter();
    let thrown: unknown;
    try {
      limiter.enter();
    } catch (error) {
      thrown = error;
    }
    const exception = thrown as SandboxdException;
    expect(exception.wire.code).toBe("limit-exceeded");
    expect(exception.wire.details).toMatchObject({ limit: 1 });
    expect(exception.internalReason).toBe("in-flight-calls");
  });

  it("drains: releasing a slot lets a new call in", () => {
    const limiter = new CallLimiter(2);
    limiter.enter();
    limiter.enter();
    expect(() => limiter.enter()).toThrow();
    limiter.exit();
    expect(limiter.inFlight).toBe(1);
    expect(() => limiter.enter()).not.toThrow();
  });

  it("tracks peak and rejection counts, and never underflows", () => {
    const limiter = new CallLimiter(2);
    limiter.enter();
    limiter.enter();
    expect(() => limiter.enter()).toThrow();
    limiter.exit();
    limiter.exit();
    limiter.exit(); // extra release
    expect(limiter.inFlight).toBe(0);
    expect(limiter.peak).toBe(2);
    expect(limiter.rejected).toBe(1);
  });
});

// --------------------------------------------------------------------------
// guard() is the per-call hook
// --------------------------------------------------------------------------

describe("guard integration", () => {
  it("claims a slot before the body runs and releases it after", async () => {
    const limiter = new CallLimiter(2);
    const gate = deferred();
    let bodyRan = false;

    const pending = guard(limiter, { capability: "Bootstrap", method: "test" }, async () => {
      bodyRan = true;
      await gate.promise;
      return "done";
    });

    // The claim is synchronous: an async body runs to its first await on call.
    expect(limiter.inFlight).toBe(1);
    expect(bodyRan).toBe(true);

    gate.resolve();
    expect(await pending).toBe("done");
    expect(limiter.inFlight).toBe(0);
  });

  it("never runs the body once the bound is reached", async () => {
    const limiter = new CallLimiter(1);
    const gate = deferred();
    const held = guard(limiter, { capability: "Bootstrap", method: "test" }, () => gate.promise);

    let secondBodyRan = false;
    await expect(
      guard(limiter, { capability: "Bootstrap", method: "test" }, () => {
        secondBodyRan = true;
        return "nope";
      }),
    ).rejects.toMatchObject({ wire: { code: "limit-exceeded" } });
    expect(secondBodyRan).toBe(false);

    gate.resolve();
    await held;
    expect(limiter.inFlight).toBe(0);
  });

  it("releases the slot when the body throws", async () => {
    const limiter = new CallLimiter(1);
    await expect(
      guard(limiter, { capability: "Bootstrap", method: "test" }, () => {
        throw new Error("boom");
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(limiter.inFlight).toBe(0);
  });

  it("still sanitizes when no limiter owns the call", async () => {
    await expect(
      guard(null, { capability: "Bootstrap", method: "test" }, () => {
        throw new Error("raw /Users/secret");
      }),
    ).rejects.toMatchObject({ wire: { code: "backend-failure" } });
  });
});

// --------------------------------------------------------------------------
// Over a real connection
// --------------------------------------------------------------------------

describe("in-flight limit over the wire (§6.2)", () => {
  /** Park a call inside the daemon: `stop` hangs on the backend probe. */
  async function hangingCalls(harness: RpcHarness, count: number) {
    const connection = harness.open();
    const control = await connection.authenticate(harness.grant);
    const created = await control.create(createRequest("op-create"));

    const { FakeBackend } = await import("../src/backend/fake.js");
    (harness.daemon.backend as InstanceType<typeof FakeBackend>).setFailure(
      "probeMachine",
      "hang",
    );

    const results = Array.from({ length: count }, (_, index) =>
      created.session.stop(`op-stop-${index}`).then(
        () => "resolved" as const,
        (error) => asSandboxdError(error)?.code ?? "unknown",
      ),
    );
    return { connection, control, created, results };
  }

  it("admits 32 concurrent calls and refuses the excess", async () => {
    h = await createRpcHarness();
    const overflow = 8;
    const { results } = await hangingCalls(h, MAX_IN_FLIGHT_CALLS + overflow);

    // The first 32 are parked in the daemon and never settle; the excess is
    // refused immediately, so awaiting them all would hang — race the
    // rejections instead.
    const settled = await Promise.all(
      results.map((promise) =>
        Promise.race([
          promise,
          new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
        ]),
      ),
    );

    const pending = settled.filter((outcome) => outcome === "pending").length;
    const refused = settled.filter((outcome) => outcome === "limit-exceeded").length;
    expect(pending).toBe(MAX_IN_FLIGHT_CALLS);
    expect(refused).toBe(overflow);
  });

  it("reports the bound in details.limit (§6.1)", async () => {
    h = await createRpcHarness();
    const { created } = await hangingCalls(h, MAX_IN_FLIGHT_CALLS);

    let thrown: unknown;
    try {
      await created.session.inspect();
    } catch (error) {
      thrown = error;
    }
    const wire = asSandboxdError(thrown);
    expect(wire?.code).toBe("limit-exceeded");
    expect(wire?.details).toMatchObject({ limit: MAX_IN_FLIGHT_CALLS });
  });

  it("is per connection: a second connection is unaffected (§6.2)", async () => {
    h = await createRpcHarness();
    await hangingCalls(h, MAX_IN_FLIGHT_CALLS);

    const second = h.open();
    const secondControl = await second.authenticate(h.grant);
    await expect(secondControl.capabilities()).resolves.toBeDefined();
  });

  it("drains: a connection accepts new calls once its slots free up", async () => {
    h = await createRpcHarness();
    const connection = h.open();
    const control = await connection.authenticate(h.grant);
    const created = await control.create(createRequest("op-create"));

    // Two full waves of the maximum, back to back. If slots were not released
    // the second wave would be refused outright.
    for (let wave = 0; wave < 2; wave += 1) {
      const infos = await Promise.all(
        Array.from({ length: MAX_IN_FLIGHT_CALLS }, () => created.session.inspect()),
      );
      expect(infos).toHaveLength(MAX_IN_FLIGHT_CALLS);
      expect(infos.every((info) => info.state === "ready")).toBe(true);
    }
  });
});

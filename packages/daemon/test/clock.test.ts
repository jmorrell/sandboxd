/** SPEC.md §5: the injectable `Clock` that drives expiry/retention/timeouts. */

import { describe, expect, it } from "vitest";

import { SystemClock, TestClock } from "../src/clock.js";

describe("TestClock", () => {
  it("starts at its configured instant and never moves on its own", () => {
    const clock = new TestClock(1_000);
    expect(clock.now()).toBe(1_000);
    expect(clock.now()).toBe(1_000);
  });

  it("rejects a negative advance and backwards time", () => {
    const clock = new TestClock(1_000);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.setTime(999)).toThrow(RangeError);
  });

  const orderingCases: ReadonlyArray<
    [label: string, delays: readonly number[], advanceBy: number, expected: readonly number[]]
  > = [
    ["strictly ordered by due time", [30, 10, 20], 30, [1, 2, 0]],
    ["ties fire in scheduling order", [10, 10, 10], 10, [0, 1, 2]],
    ["only due timers fire", [10, 50], 10, [0]],
    ["nothing fires before its due time", [10], 9, []],
  ];

  it.each(orderingCases)("fires timers %s", (_label, delays, advanceBy, expected) => {
    const clock = new TestClock(0);
    const fired: number[] = [];
    delays.forEach((delay, index) => {
      clock.setTimer(delay, () => fired.push(index));
    });
    clock.advance(advanceBy);
    expect(fired).toEqual([...expected]);
  });

  it("sets `now` to each timer's due instant before invoking it", () => {
    const clock = new TestClock(0);
    const seen: number[] = [];
    clock.setTimer(10, () => seen.push(clock.now()));
    clock.setTimer(25, () => seen.push(clock.now()));
    clock.advance(100);
    expect(seen).toEqual([10, 25]);
    expect(clock.now()).toBe(100);
  });

  it("fires timers scheduled from inside a callback within the same window", () => {
    const clock = new TestClock(0);
    const fired: string[] = [];
    clock.setTimer(10, () => {
      fired.push("outer");
      clock.setTimer(5, () => fired.push("inner"));
    });
    clock.advance(20);
    expect(fired).toEqual(["outer", "inner"]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("defers a nested timer that falls outside the window", () => {
    const clock = new TestClock(0);
    const fired: string[] = [];
    clock.setTimer(10, () => {
      fired.push("outer");
      clock.setTimer(100, () => fired.push("inner"));
    });
    clock.advance(20);
    expect(fired).toEqual(["outer"]);
    expect(clock.pendingTimerCount).toBe(1);
  });

  it("clears pending timers", () => {
    const clock = new TestClock(0);
    const fired: string[] = [];
    const handle = clock.setTimer(10, () => fired.push("a"));
    clock.setTimer(10, () => fired.push("b"));
    clock.clearTimer(handle);
    clock.advance(10);
    expect(fired).toEqual(["b"]);
    // Clearing an already-fired handle is a no-op.
    expect(() => clock.clearTimer(handle)).not.toThrow();
  });

  it("clamps a negative delay to zero", () => {
    const clock = new TestClock(500);
    const fired: number[] = [];
    clock.setTimer(-100, () => fired.push(clock.now()));
    clock.advance(0);
    expect(fired).toEqual([500]);
  });

  it("advances to an absolute instant with setTime", () => {
    const clock = new TestClock(0);
    const fired: number[] = [];
    clock.setTimer(4_000, () => fired.push(clock.now()));
    clock.setTime(10_000);
    expect(fired).toEqual([4_000]);
    expect(clock.now()).toBe(10_000);
  });
});

describe("SystemClock", () => {
  it("reports wall-clock time", () => {
    const before = Date.now();
    const now = new SystemClock().now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("runs and cancels real timers", async () => {
    const clock = new SystemClock();
    const fired: string[] = [];
    const cancelled = clock.setTimer(5, () => fired.push("cancelled"));
    clock.clearTimer(cancelled);
    await new Promise<void>((resolve) => {
      clock.setTimer(5, () => {
        fired.push("kept");
        resolve();
      });
    });
    expect(fired).toEqual(["kept"]);
    clock.clearAll();
  });
});

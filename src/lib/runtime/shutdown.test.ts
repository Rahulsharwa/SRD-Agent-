import { describe, expect, test } from "bun:test";
import { markShuttingDown } from "./lifecycle";
import { inFlightWork, track, unlessShuttingDown, waitForIdle } from "./shutdown";

describe("shutdown", () => {
  test("tracked work is counted while it runs and released when it settles, even on error", async () => {
    let release!: () => void;
    const running = track(() => new Promise<void>((resolve) => { release = resolve; }));
    expect(inFlightWork()).toBe(1);
    release();
    await running;
    expect(inFlightWork()).toBe(0);
    await expect(track(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(inFlightWork()).toBe(0);
  });

  test("waitForIdle resolves once running work finishes, and reports a timeout", async () => {
    const slow = track(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
    expect(await waitForIdle(1_000, 5)).toBe(true);
    await slow;
    let release!: () => void;
    const stuck = track(() => new Promise<void>((resolve) => { release = resolve; }));
    expect(await waitForIdle(20, 5)).toBe(false);
    release();
    await stuck;
  });

  test("after shutdown begins, a loop's next tick does not run", async () => {
    markShuttingDown();
    let ran = false;
    await unlessShuttingDown(async () => { ran = true; });
    expect(ran).toBe(false);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AutoFetchTimer } from "../src/store/auto-fetch";

/**
 * The auto-fetch timer: one interval at most, replaced rather than stacked
 * when the settings change, and no tick on top of one still running.
 */

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AutoFetchTimer", () => {
  it("replaces the running interval when started again", async () => {
    const tick = vi.fn(() => Promise.resolve());
    const timer = new AutoFetchTimer(tick);

    timer.start(true, 10);
    timer.start(true, 10);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("takes a new interval without a restart", async () => {
    const tick = vi.fn(() => Promise.resolve());
    const timer = new AutoFetchTimer(tick);

    timer.start(true, 300);
    timer.start(true, 5);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("stops when the settings turn it off", async () => {
    const tick = vi.fn(() => Promise.resolve());
    const timer = new AutoFetchTimer(tick);

    timer.start(true, 5);
    timer.start(false, 5);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(tick).not.toHaveBeenCalled();
    expect(timer.active).toBe(false);
  });

  it("skips a tick while the previous one is still running", async () => {
    let finish: () => void = () => {};
    const tick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const timer = new AutoFetchTimer(tick);

    timer.start(true, 5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(tick).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(2);
    timer.stop();
  });

  it("keeps ticking after a tick that threw", async () => {
    const tick = vi.fn(() => Promise.reject(new Error("offline")));
    const timer = new AutoFetchTimer(tick);

    timer.start(true, 5);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(tick).toHaveBeenCalledTimes(2);
    timer.stop();
  });
});

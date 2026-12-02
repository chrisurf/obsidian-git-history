// @vitest-environment node
import { describe, it, expect } from "vitest";
import { OutputFlow } from "../src/terminal/output-flow";

/**
 * xterm discards data once more than 50 MB waits to be parsed, so a shell
 * flooding the terminal has to be paused while it catches up. These tests
 * stand in for xterm with a queue of write callbacks.
 */
function setup(high = 100, low = 30) {
  const done: (() => void)[] = [];
  const states: boolean[] = [];
  const flow = new OutputFlow(
    (_data, callback) => done.push(callback),
    (paused) => states.push(paused),
    high,
    low,
  );
  const drain = (count: number): void => {
    for (const callback of done.splice(0, count)) callback();
  };
  return { flow, states, drain, done };
}

const chunk = (size: number): Uint8Array => new Uint8Array(size);

describe("output flow", () => {
  it("leaves a process alone while the terminal keeps up", () => {
    const { flow, states, drain } = setup();
    for (let i = 0; i < 10; i++) {
      flow.push(chunk(30));
      drain(1);
    }
    expect(states).toEqual([]);
    expect(flow.backlog).toBe(0);
  });

  it("pauses once above the high mark, and only once", () => {
    const { flow, states } = setup();
    flow.push(chunk(60));
    flow.push(chunk(60));
    flow.push(chunk(60));
    expect(states).toEqual([true]);
    expect(flow.backlog).toBe(180);
  });

  it("resumes once the terminal is down to the low mark", () => {
    const { flow, states, drain } = setup();
    for (let i = 0; i < 4; i++) flow.push(chunk(30));
    expect(states).toEqual([true]);
    drain(2);
    expect(states).toEqual([true]);
    drain(1);
    expect(states).toEqual([true, false]);
    drain(1);
    expect(states).toEqual([true, false]);
  });
});

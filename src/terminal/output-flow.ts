/**
 * Backpressure between a shell's output and the terminal drawing it.
 *
 * xterm parses what it is given in slices between frames and keeps the rest in
 * a queue, and past 50 MB of queue it throws the data away ("write data
 * discarded"). A shell does not wait for it: `cat` on a large file or a build
 * that floods the screen writes faster than xterm draws, and the queue grows
 * until output is lost. So the process is paused while too much is waiting and
 * resumed once xterm has caught up, which is what xterm's own flow-control
 * guide does with the write callback.
 */

/** Bytes waiting in xterm before the process is paused. */
export const HIGH_WATER = 512 * 1024;
/** Bytes still waiting when it is resumed again. */
export const LOW_WATER = 64 * 1024;

export class OutputFlow {
  private pending = 0;
  private paused = false;

  /**
   * @param write hands data to the terminal and calls `done` once it is parsed.
   * @param setPaused pauses or resumes the process the data comes from.
   */
  constructor(
    private write: (data: Uint8Array, done: () => void) => void,
    private setPaused: (paused: boolean) => void,
    private high = HIGH_WATER,
    private low = LOW_WATER,
  ) {}

  push(data: Uint8Array): void {
    this.pending += data.length;
    this.write(data, () => this.written(data.length));
    if (!this.paused && this.pending > this.high) {
      this.paused = true;
      this.setPaused(true);
    }
  }

  /** How many bytes the terminal has been given and not yet parsed. */
  get backlog(): number {
    return this.pending;
  }

  private written(length: number): void {
    this.pending -= length;
    if (this.paused && this.pending <= this.low) {
      this.paused = false;
      this.setPaused(false);
    }
  }
}

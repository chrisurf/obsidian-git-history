/**
 * The timer behind auto-fetch.
 *
 * Kept apart from the plugin so its two rules can be tested without one:
 *
 * - There is at most one timer. Starting again replaces it rather than adding
 *   a second; the plugin used to set up a fresh interval on "Initialize Git
 *   repository" without clearing the old one, which then outlived unload.
 * - A tick is skipped while the previous one is still running. A slow remote
 *   with a short interval otherwise stacked fetches and pulls on top of each
 *   other.
 */
export class AutoFetchTimer {
  private timer: number | null = null;
  private running = false;

  constructor(private readonly tick: () => Promise<void>) {}

  /** (Re)starts the timer for the given settings, or stops it when they say off. */
  start(enabled: boolean, intervalSeconds: number): void {
    this.stop();
    if (!enabled || !(intervalSeconds > 0)) return;
    this.timer = window.setInterval(() => void this.run(), intervalSeconds * 1000);
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  get active(): boolean {
    return this.timer !== null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
    } catch {
      // A tick reports its own failures; one that escapes must not stop the
      // timer from running the next.
    } finally {
      this.running = false;
    }
  }
}

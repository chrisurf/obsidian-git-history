// @vitest-environment node
import { describe, it, expect } from "vitest";
import { RepoStore } from "../src/store/repo-store";
import type { GitService } from "../src/git/git-service";
import type { UpstreamState } from "../src/types";

/**
 * A git whose answers are released by hand, so a refresh can be caught in the
 * middle and a second one asked for while it runs.
 */
class SlowGit {
  behind = 0;
  calls = 0;
  private gates: (() => void)[] = [];

  /** Lets every refresh that is waiting read what is there now. */
  release(): void {
    const gates = this.gates;
    this.gates = [];
    for (const open of gates) open();
  }

  status(): Promise<never[]> {
    this.calls++;
    return new Promise((resolve) => this.gates.push(() => resolve([])));
  }
  currentBranch(): Promise<string> {
    return Promise.resolve("main");
  }
  getAheadBehind(): Promise<UpstreamState> {
    // Read when asked, like git would: whatever is true at that moment.
    const behind = this.behind;
    return Promise.resolve({ ahead: 0, behind, hasUpstream: true, hasCommits: true });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("RepoStore.refresh while another is running", () => {
  it("settles only once a refresh that started after the call has finished", async () => {
    const git = new SlowGit();
    const store = new RepoStore(git as unknown as GitService);

    const first = store.refresh();
    // Something changes git's answer after the first refresh read it.
    git.behind = 3;
    let secondDone = false;
    const second = store.refresh().then(() => (secondDone = true));

    git.release();
    await first;
    await tick();
    expect(secondDone).toBe(false);

    git.release();
    await second;
    expect(store.behind).toBe(3);
  });

  it("shares one follow-up among every call that arrives meanwhile", async () => {
    const git = new SlowGit();
    const store = new RepoStore(git as unknown as GitService);

    const all = [store.refresh(), store.refresh(), store.refresh(), store.refresh()];
    git.release();
    await tick();
    git.release();
    await Promise.all(all);

    expect(git.calls).toBe(2);
  });
});

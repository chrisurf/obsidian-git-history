// @vitest-environment node
import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GitService } from "../src/git/git-service";

/**
 * Behaviour of GitService against real repositories, one throwaway repository
 * per case so that no test depends on what another left behind.
 */

// The developer's own ~/.gitconfig (pull.rebase, push.default, …) must not
// decide what these tests see, for the service or for the setup calls.
beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "git-history-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

/** A repository with a name and email set, optionally with one commit. */
function makeRepo(opts: { commit?: boolean; dir?: string } = {}): string {
  const repo = opts.dir ?? mkdtempSync(join(tmpdir(), "git-history-repo-"));
  git(repo, "init", "-q", "-b", "main", ".");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  if (opts.commit) {
    writeFileSync(join(repo, "a.txt"), "1\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "root");
  }
  return repo;
}

describe("optional locks", () => {
  // A refresh runs `git status`, which used to write refreshed stat data back
  // to the index — taking index.lock while doing so, so a commit started in
  // that moment failed. Not writing the index is what proves the lock is gone.
  it("leaves the index untouched when reading the status", async () => {
    const repo = makeRepo({ commit: true });
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "a.txt"), future, future);
    const before = readFileSync(join(repo, ".git", "index"));

    await new GitService(repo).status();

    expect(readFileSync(join(repo, ".git", "index")).equals(before)).toBe(true);
  });
});

/** An upstream repository and a clone of it, both with one commit. */
function makeClone(): { upstream: string; clone: string } {
  const base = mkdtempSync(join(tmpdir(), "git-history-remote-"));
  const upstream = join(base, "upstream");
  mkdirSync(upstream);
  makeRepo({ commit: true, dir: upstream });
  git(base, "clone", "-q", "upstream", "clone");
  const clone = join(base, "clone");
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "user.name", "Test User");
  return { upstream, clone };
}

function commitFile(repo: string, name: string, content = `${name}\n`): void {
  writeFileSync(join(repo, name), content);
  git(repo, "add", name);
  git(repo, "commit", "-qm", `add ${name}`);
}

describe("pull", () => {
  it("merges divergent branches when the strategy is merge", async () => {
    const { upstream, clone } = makeClone();
    commitFile(upstream, "theirs.txt");
    commitFile(clone, "ours.txt");

    await new GitService(clone).pull({ strategy: "merge" });

    expect(git(clone, "log", "-1", "--format=%P").trim().split(" ")).toHaveLength(2);
  });

  it("reports why it stopped, not the fetch progress before it", async () => {
    const { upstream, clone } = makeClone();
    commitFile(upstream, "theirs.txt");
    commitFile(clone, "ours.txt");

    const error = await new GitService(clone).pull({ strategy: "ff-only" }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toMatch(/^From /);
    expect(message).toMatch(/^(fatal|error|hint):/m);
  });
});

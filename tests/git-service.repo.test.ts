// @vitest-environment node
import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GitService } from "../src/git/git-service";

/**
 * Behaviour of GitService against real repositories, one throwaway repository
 * per case so that no test depends on what another left behind.
 */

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

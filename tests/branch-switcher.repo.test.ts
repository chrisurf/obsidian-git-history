// @vitest-environment node
import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GitService } from "../src/git/git-service";
import { buildBranchEntries } from "../src/utils/branch-list";

/** The git side of the branch switcher, against real repositories. */

beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "git-history-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function makeRepo(dir?: string): string {
  const repo = dir ?? mkdtempSync(join(tmpdir(), "git-history-repo-"));
  git(repo, "init", "-q", "-b", "main", ".");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  writeFileSync(join(repo, "a.md"), "1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "root");
  return repo;
}

/** An upstream with a branch `feature/export`, and a clone that has only main. */
function makeClone(): string {
  const base = mkdtempSync(join(tmpdir(), "git-history-remote-"));
  const upstream = join(base, "upstream");
  mkdirSync(upstream);
  makeRepo(upstream);
  git(upstream, "branch", "feature/export");
  git(base, "clone", "-q", "upstream", "clone");
  return join(base, "clone");
}

describe("branch switcher, git side", () => {
  it("checks a remote branch out as a tracking local branch, not a detached HEAD", async () => {
    const clone = makeClone();
    const svc = new GitService(clone);

    const local = await svc.checkoutRemoteBranch("origin/feature/export", "origin");

    expect(local).toBe("feature/export");
    expect(git(clone, "symbolic-ref", "--short", "HEAD").trim()).toBe("feature/export");
    expect(git(clone, "rev-parse", "--abbrev-ref", "@{u}").trim()).toBe("origin/feature/export");
  });

  it("switches to the local branch when one of that name exists already", async () => {
    const clone = makeClone();
    git(clone, "branch", "--track", "feature/export", "origin/feature/export");
    const svc = new GitService(clone);

    await svc.checkoutRemoteBranch("origin/feature/export", "origin");

    expect(git(clone, "symbolic-ref", "--short", "HEAD").trim()).toBe("feature/export");
  });

  it("switches to a branch that has the same name as a file", async () => {
    const repo = makeRepo();
    git(repo, "branch", "a.md");
    const svc = new GitService(repo);

    await svc.switchBranch("a.md");

    expect(git(repo, "symbolic-ref", "--short", "HEAD").trim()).toBe("a.md");
  });

  it("orders local branches by when they were last switched to", async () => {
    const repo = makeRepo();
    git(repo, "branch", "old");
    git(repo, "branch", "recent");
    git(repo, "branch", "never");
    git(repo, "checkout", "-q", "old");
    git(repo, "checkout", "-q", "recent");
    git(repo, "checkout", "-q", "main");
    const svc = new GitService(repo);

    const recent = await svc.recentBranches();
    const entries = buildBranchEntries(await svc.branches(), recent);
    const locals = entries.flatMap((e) => (e.kind === "local" ? [e.branch.name] : []));

    expect(recent.slice(0, 3)).toEqual(["main", "recent", "old"]);
    expect(locals).toEqual(["main", "recent", "old", "never"]);
  });

  it("reports each branch's last commit date", async () => {
    const repo = makeRepo();
    const branches = await new GitService(repo).branches();
    const now = Date.now() / 1000;
    expect(branches[0].lastCommit).toBeGreaterThan(now - 600);
  });

  it("has no recent branches in a repository without a reflog, instead of failing", async () => {
    const repo = mkdtempSync(join(tmpdir(), "git-history-repo-"));
    git(repo, "init", "-q", "-b", "main", ".");
    expect(await new GitService(repo).recentBranches()).toEqual([]);
  });
});

describe("file at a commit", () => {
  it("reads a file as it was at an older commit, leaving the working copy alone", async () => {
    const repo = makeRepo();
    const first = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, "a.md"), "2\n");
    git(repo, "commit", "-qam", "second");
    const svc = new GitService(repo);

    const file = await svc.fileAtCommit(first, "a.md");

    expect(file).toEqual({ content: "1\n", binary: false, beforeDeletion: false });
    expect(git(repo, "show", "HEAD:a.md")).toBe("2\n");
  });

  it("shows the version before the commit that deleted the file", async () => {
    const repo = makeRepo();
    git(repo, "rm", "-q", "a.md");
    git(repo, "commit", "-qm", "delete");
    const file = await new GitService(repo).fileAtCommit("HEAD", "a.md");
    expect(file).toEqual({ content: "1\n", binary: false, beforeDeletion: true });
  });

  it("returns null for a file that never existed there, and marks binary content", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "b.bin"), Buffer.from([0, 1, 2]));
    git(repo, "add", "b.bin");
    git(repo, "commit", "-qm", "bin");
    const svc = new GitService(repo);
    expect(await svc.fileAtCommit("HEAD~1", "nope.md")).toBeNull();
    expect((await svc.fileAtCommit("HEAD", "b.bin"))?.binary).toBe(true);
  });

  it("summarises a commit for the header", async () => {
    const repo = makeRepo();
    const s = await new GitService(repo).commitSummary("HEAD");
    expect(s.subject).toBe("root");
    expect(s.author).toBe("Test User");
    expect(s.shortHash.length).toBeGreaterThanOrEqual(7);
  });
});

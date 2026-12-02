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

describe("paths in diffs", () => {
  /** Commits `name`, edits it and returns the parsed worktree diff. */
  async function editedDiff(name: string) {
    const repo = makeRepo({ commit: true });
    commitFile(repo, name, "one\n");
    writeFileSync(join(repo, name), "two\n");
    const service = new GitService(repo);
    return service.parseDiff(await service.diff([name]));
  }

  it("does not take a path containing ' b/' for a rename", async () => {
    const repo = makeRepo({ commit: true });
    mkdirSync(join(repo, "x b"));
    commitFile(repo, "x b/y.md", "one\n");
    writeFileSync(join(repo, "x b/y.md"), "two\n");
    const service = new GitService(repo);
    const diffs = await service.parseDiff(await service.diff(["x b/y.md"]));
    expect(diffs).toHaveLength(1);
    expect(diffs[0].path).toBe("x b/y.md");
    expect(diffs[0].oldPath).toBeUndefined();
  });

  it.each([['say "hi".md'], ["back\\slash.md"], ["tab\there.md"]])(
    "reads the path git had to quote: %s",
    async (name) => {
      const diffs = await editedDiff(name);
      expect(diffs).toHaveLength(1);
      expect(diffs[0].path).toBe(name);
      expect(diffs[0].additions).toBe(1);
    },
  );

  it("reads a quoted path from a diff without hunks", async () => {
    const repo = makeRepo({ commit: true });
    writeFileSync(join(repo, 'empty "q".md'), "");
    git(repo, "add", ".");
    const service = new GitService(repo);
    const diffs = await service.parseDiff(await service.diff(['empty "q".md'], true));
    expect(diffs[0]).toMatchObject({ path: 'empty "q".md', change: "added" });
  });

  it("reads both sides of a rename whose names are quoted", async () => {
    const repo = makeRepo({ commit: true });
    commitFile(repo, 'old "n".md', "same\ncontent\nhere\n");
    git(repo, "mv", 'old "n".md', 'new "n".md');
    const service = new GitService(repo);
    const diffs = await service.parseDiff(await service.diff(['old "n".md', 'new "n".md'], true));
    expect(diffs[0]).toMatchObject({ path: 'new "n".md', oldPath: 'old "n".md' });
  });

  it("diffs an untracked file whose name is not ASCII", async () => {
    const repo = makeRepo({ commit: true });
    writeFileSync(join(repo, "Übersicht.md"), "hallo\n");
    const service = new GitService(repo);
    const diffs = await service.parseDiff(await service.diffUntracked("Übersicht.md"));
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ path: "Übersicht.md", additions: 1 });
  });

  it("lists the files of a commit by their real names", async () => {
    const repo = makeRepo({ commit: true });
    commitFile(repo, 'say "hi".md');
    const service = new GitService(repo);
    const files = await service.showCommitFiles("HEAD");
    expect(files.map((f) => f.path)).toEqual(['say "hi".md']);
  });
});

describe("diff details", () => {
  it("marks the line that has no newline at the end of the file", async () => {
    const repo = makeRepo({ commit: true });
    commitFile(repo, "n.md", "a\nb");
    writeFileSync(join(repo, "n.md"), "a\nb\n");
    const service = new GitService(repo);
    const [diff] = await service.parseDiff(await service.diff(["n.md"]));
    const lines = diff.hunks[0].lines;
    expect(lines.find((l) => l.type === "del")).toMatchObject({ content: "b", noEol: true });
    expect(lines.find((l) => l.type === "add")?.noEol).toBeUndefined();
    expect(lines.find((l) => l.type === "context")?.noEol).toBeUndefined();
  });

  it("reads the combined diff of a file with merge conflicts", async () => {
    const repo = makeRepo({ commit: true });
    commitFile(repo, "c.md", "top\nmiddle\nend\n");
    git(repo, "checkout", "-qb", "side");
    writeFileSync(join(repo, "c.md"), "top\ntheirs\nend\n");
    git(repo, "commit", "-qam", "theirs");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "c.md"), "top\nours\nend\n");
    git(repo, "commit", "-qam", "ours");
    try {
      git(repo, "merge", "-q", "side");
    } catch {
      // The conflict is the point.
    }
    const service = new GitService(repo);
    const raw = await service.diff(["c.md"]);
    expect(raw).toMatch(/^diff --cc /);

    const diffs = await service.parseDiff(raw);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].path).toBe("c.md");
    const lines = diffs[0].hunks[0].lines;
    // Against our side: "ours" stays, the markers and "theirs" come in.
    expect(lines.filter((l) => l.type === "add").map((l) => l.content)).toEqual([
      "<<<<<<< HEAD",
      "=======",
      "theirs",
      ">>>>>>> side",
    ]);
    expect(lines.filter((l) => l.type === "del")).toEqual([]);
    expect(lines.find((l) => l.content === "ours")?.type).toBe("context");
  });
});

describe("local and remote branches", () => {
  function cloneWithFeatureBranch(): string {
    const { clone } = makeClone();
    git(clone, "branch", "feature/foo");
    git(clone, "tag", "v1");
    return clone;
  }

  it("lists a local branch with a slash in its name as local", async () => {
    const branches = await new GitService(cloneWithFeatureBranch()).branches();
    const feature = branches.find((b) => b.name === "feature/foo");
    expect(feature).toBeDefined();
    expect(feature?.remote).toBeUndefined();
    expect(branches.find((b) => b.name === "origin/main")?.remote).toBe("origin");
  });

  it("leaves out the remote's HEAD pointer", async () => {
    const branches = await new GitService(cloneWithFeatureBranch()).branches();
    expect(branches.map((b) => b.name)).not.toContain("origin");
    expect(branches.map((b) => b.name)).not.toContain("origin/HEAD");
  });

  it("decorates commits with the right kind of ref", async () => {
    const [head] = await new GitService(cloneWithFeatureBranch()).log({ maxCount: 1 });
    const kinds = Object.fromEntries(head.refs.map((r) => [r.name, r.type]));
    expect(kinds).toEqual({
      main: "head",
      "feature/foo": "branch",
      "origin/main": "remote",
      v1: "tag",
    });
  });
});

describe("push", () => {
  /** What the callers in the plugin pass, every time. */
  const asTheCallersDo = (branch: string) => ({
    setUpstream: true,
    remote: "origin",
    branch,
  });

  it("pushes to the upstream the branch tracks, even under another name", async () => {
    const { upstream, clone } = makeClone();
    // The upstream's branch is master; the clone works on main tracking it.
    git(upstream, "branch", "-m", "main", "master");
    // A non-bare repository refuses pushes to the branch it has checked out.
    git(upstream, "checkout", "-q", "--detach");
    git(clone, "fetch", "-q", "--prune");
    git(clone, "branch", "-q", "--set-upstream-to=origin/master", "main");
    commitFile(clone, "mine.txt");

    await new GitService(clone).push(asTheCallersDo("main"));

    expect(
      git(upstream, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n"),
    ).toEqual(["master"]);
    expect(git(upstream, "log", "-1", "--format=%s", "master").trim()).toBe("add mine.txt");
  });

  it("publishes a branch without upstream to the only remote, whatever its name", async () => {
    const { upstream, clone } = makeClone();
    git(clone, "remote", "rename", "origin", "backup");
    git(clone, "checkout", "-qb", "notes");
    commitFile(clone, "n.txt");

    await new GitService(clone).push(asTheCallersDo("notes"));

    expect(git(upstream, "branch", "--format=%(refname:short)")).toContain("notes");
    expect(git(clone, "rev-parse", "--abbrev-ref", "notes@{upstream}").trim()).toBe("backup/notes");
  });

  it("refuses on a detached HEAD instead of pushing a made-up branch", async () => {
    const { upstream, clone } = makeClone();
    git(clone, "checkout", "-q", "--detach");
    const service = new GitService(clone);
    const branch = await service.currentBranch();

    const error = await service.push(asTheCallersDo(branch)).then(
      () => null,
      (e: unknown) => e,
    );

    expect((error as Error).message).toMatch(/detached HEAD/);
    expect(git(upstream, "branch", "--format=%(refname:short)").trim()).toBe("main");
  });

  it("reports a detached HEAD in the upstream state", async () => {
    const { clone } = makeClone();
    git(clone, "checkout", "-q", "--detach");
    expect((await new GitService(clone).getAheadBehind()).detached).toBe(true);
  });
});

describe("unstageAll", () => {
  it("unstages everything in a repository without commits", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "first.md"), "x\n");
    git(repo, "add", ".");
    const service = new GitService(repo);

    await service.unstageAll();

    expect((await service.status()).every((f) => !f.staged)).toBe(true);
  });
});

describe("free text in list output", () => {
  it("keeps a stash message that contains a pipe whole", async () => {
    const repo = makeRepo({ commit: true });
    writeFileSync(join(repo, "a.txt"), "changed\n");
    git(repo, "stash", "push", "-q", "-m", "a|b");
    const [entry] = await new GitService(repo).stashList();
    expect(entry.message).toContain("a|b");
    expect(Number.isNaN(entry.date.getTime())).toBe(false);
  });

  it("keeps a branch name that contains a pipe whole", async () => {
    const repo = makeRepo({ commit: true });
    git(repo, "branch", "a|b");
    const names = (await new GitService(repo).branches()).map((b) => b.name);
    expect(names).toContain("a|b");
  });
});

describe("amend without a new message", () => {
  it("keeps the previous message byte for byte", async () => {
    const repo = makeRepo({ commit: true });
    git(repo, "commit", "-q", "--amend", "-m", "Subject\nwrapped", "-m", "Body");
    const before = git(repo, "log", "-1", "--format=%B");
    writeFileSync(join(repo, "b.txt"), "new\n");
    git(repo, "add", "b.txt");

    await new GitService(repo).commit("", { amend: true, noEdit: true });

    expect(git(repo, "log", "-1", "--format=%B")).toBe(before);
    expect(git(repo, "show", "--name-only", "--format=", "HEAD").trim().split("\n")).toContain(
      "b.txt",
    );
  });
});

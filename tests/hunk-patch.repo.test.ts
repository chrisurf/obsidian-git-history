// @vitest-environment node
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildHunkPatch } from "../src/views/diff-view";
import type { DiffHunk, DiffLine } from "../src/types";

/**
 * The patches the diff view hands to `git apply` for staging, unstaging and
 * reverting a hunk, checked against real git. The case that matters is a note
 * whose last line has no newline — most notes, since nobody presses Enter
 * after the last line.
 */

let repo: string;
const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// stderr is captured rather than inherited: one test expects a refusal, and
// git's complaint about it would otherwise land in the test output.
const run = (args: string[], input?: string): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", input, stdio: "pipe" }).trim();

function repoWith(content: string): void {
  repo = mkdtempSync(join(tmpdir(), "git-history-hunk-"));
  cleanup.push(repo);
  run(["init", "-q", "-b", "main", "."]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test User"]);
  writeFileSync(join(repo, "note.md"), content);
  run(["add", "-A"]);
  run(["commit", "-qm", "root"]);
}

type Line = DiffLine & { noEol?: boolean };

/** The last line changed, on a file without a trailing newline on either side. */
const lastLineHunk = (marked: boolean): DiffHunk => ({
  oldStart: 1,
  oldLines: 2,
  newStart: 1,
  newLines: 2,
  header: "",
  lines: [
    { type: "context", content: "first" },
    { type: "del", content: "old last", noEol: marked },
    { type: "add", content: "new last", noEol: marked },
  ] as Line[],
});

const applies = (args: string[], patch: string): boolean => {
  try {
    run(["apply", ...args, "--check", "-"], patch);
    return true;
  } catch {
    return false;
  }
};

describe("buildHunkPatch", () => {
  it("writes the no-newline marker after the lines that carry it", () => {
    const patch = buildHunkPatch("note.md", lastLineHunk(true));
    expect(patch).toBe(
      [
        "--- a/note.md",
        "+++ b/note.md",
        "@@ -1,2 +1,2 @@",
        " first",
        "-old last",
        "\\ No newline at end of file",
        "+new last",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("stages and unstages the last hunk of a file without a trailing newline", () => {
    repoWith("first\nold last");
    writeFileSync(join(repo, "note.md"), "first\nnew last");

    // Without the marker git refuses: the patch claims a newline the file lacks.
    expect(applies(["--cached"], buildHunkPatch("note.md", lastLineHunk(false)))).toBe(false);

    const patch = buildHunkPatch("note.md", lastLineHunk(true));
    expect(applies(["--cached"], patch)).toBe(true);
    run(["apply", "--cached", "-"], patch);
    expect(run(["show", ":note.md"])).toBe("first\nnew last");

    // Unstage is the same patch in reverse against the index.
    run(["apply", "--cached", "-R", "-"], patch);
    expect(run(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("reverts the last hunk in the worktree", () => {
    repoWith("first\nold last");
    writeFileSync(join(repo, "note.md"), "first\nnew last");

    run(["apply", "-R", "-"], buildHunkPatch("note.md", lastLineHunk(true)));

    expect(run(["status", "--porcelain"])).toBe("");
  });
});

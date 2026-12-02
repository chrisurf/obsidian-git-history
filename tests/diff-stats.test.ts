// @vitest-environment node
import { describe, it, expect } from "vitest";
import { countDiffLines } from "../src/utils/diff-stats";

describe("countDiffLines", () => {
  it("counts removed and added lines that look like file headers", () => {
    const raw = [
      "diff --git a/note.md b/note.md",
      "index 1111111..2222222 100644",
      "--- a/note.md",
      "+++ b/note.md",
      "@@ -1,3 +1,3 @@",
      " # Title",
      "----",
      "+++ added",
      "-plain removed",
      "+plain added",
      "",
    ].join("\n");
    expect(countDiffLines(raw)).toEqual({ additions: 2, deletions: 2 });
  });

  it("skips the headers of every file in a multi-file diff", () => {
    const raw = [
      "diff --git a/a.md b/a.md",
      "--- a/a.md",
      "+++ b/a.md",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/b.md b/b.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/b.md",
      "@@ -0,0 +1 @@",
      "+new",
    ].join("\n");
    expect(countDiffLines(raw)).toEqual({ additions: 2, deletions: 1 });
  });

  it("does not count the no-newline marker", () => {
    const raw = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n";
    expect(countDiffLines(raw)).toEqual({ additions: 1, deletions: 1 });
  });
});

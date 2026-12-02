// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  branchNameProblem,
  buildBranchEntries,
  explainSwitchError,
  relativeAge,
  suggestBranchName,
  withCreateEntry,
} from "../src/utils/branch-list";
import type { BranchInfo } from "../src/types";

const b = (name: string, extra: Partial<BranchInfo> = {}): BranchInfo => ({
  name,
  current: false,
  ahead: 0,
  behind: 0,
  ...extra,
});

describe("branch names", () => {
  it.each(["main", "feature/login", "fix-42", "release/1.14.0", "ümlaut"])("accepts %s", (n) => {
    expect(branchNameProblem(n)).toBeNull();
  });

  it.each([
    "",
    "@",
    "-x",
    "/x",
    "x/",
    "x.",
    "x.lock",
    "a..b",
    "a//b",
    "a@{b",
    "a/.b",
    "a b",
    "a~b",
    "a^b",
    "a:b",
    "a?b",
    "a*b",
    "a[b",
    "a\\b",
    "a\tb",
  ])("refuses %j", (n) => {
    expect(branchNameProblem(n)).not.toBeNull();
  });

  it("turns spaces into hyphens", () => {
    expect(suggestBranchName("  fix login   bug ")).toBe("fix-login-bug");
  });
});

describe("switcher entries", () => {
  const branches = [
    b("old", { lastCommit: 300 }),
    b("main", { current: true, lastCommit: 100 }),
    b("fresh", { lastCommit: 900 }),
    b("origin/main", { remote: "origin", lastCommit: 100 }),
    b("origin/feature/export", { remote: "origin", lastCommit: 500 }),
    b("(HEAD detached at abc1234)"),
  ];

  it("puts the actions first, then the current branch, then recent, then by last commit", () => {
    const entries = buildBranchEntries(branches, ["old"]);
    expect(
      entries.map((e) => (e.kind === "local" || e.kind === "remote" ? e.branch.name : e.kind)),
    ).toEqual(["create-prompt", "create-from", "main", "old", "fresh", "origin/feature/export"]);
  });

  it("hides remote branches that have a local branch of the same name", () => {
    const names = buildBranchEntries(branches, []).flatMap((e) =>
      e.kind === "remote" ? [e.branch.name] : [],
    );
    expect(names).toEqual(["origin/feature/export"]);
  });

  it("keeps every remote branch when picking a base for a new branch", () => {
    const names = buildBranchEntries(branches, [], { allRemotes: true }).flatMap((e) =>
      e.kind === "remote" ? [e.branch.name] : [],
    );
    expect(names).toEqual(["origin/feature/export", "origin/main"]);
  });
});

describe("helpers", () => {
  const now = 1_000_000_000_000;
  it.each([
    [now / 1000 - 10, "just now"],
    [now / 1000 - 300, "5 min ago"],
    [now / 1000 - 3 * 3600, "3 hours ago"],
    [now / 1000 - 86400, "yesterday"],
    [now / 1000 - 5 * 86400, "5 days ago"],
    [now / 1000 - 400 * 86400, "1 year ago"],
  ])("ages %d as %s", (t, text) => {
    expect(relativeAge(t, now)).toBe(text);
  });

  it("explains a switch refused because of local changes", () => {
    const msg =
      "error: Your local changes to the following files would be overwritten by checkout:\n\ta.md";
    expect(explainSwitchError(msg)).toMatch(/Commit or stash/);
  });

  it("passes other errors through", () => {
    expect(explainSwitchError("fatal: something else")).toBe("fatal: something else");
  });
});

describe("create entry", () => {
  const local = (name: string) => ({ kind: "local" as const, branch: b(name) });
  const remote = (name: string) => ({
    kind: "remote" as const,
    branch: b(name, { remote: "origin" }),
  });

  it("comes first when nothing matched", () => {
    expect(withCreateEntry([], [local("main")], "new-idea")).toEqual([
      { kind: "create", name: "new-idea" },
    ]);
  });

  it("comes after the matches, so Enter picks the branch that was found", () => {
    const found = [remote("origin/feature/export")];
    expect(withCreateEntry(found, found, "expo")).toEqual([
      ...found,
      { kind: "create", name: "expo" },
    ]);
  });

  it("is left out when a local branch has exactly that name", () => {
    const all = [local("main")];
    expect(withCreateEntry(all, all, "main")).toEqual(all);
  });
});

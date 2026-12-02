import type { BranchInfo } from "../types";

/**
 * What the branch switcher lists, kept free of the DOM so the order and the
 * name rules can be tested on their own.
 */

export type BranchEntry =
  | { kind: "create"; name: string }
  | { kind: "create-prompt" }
  | { kind: "create-from" }
  | { kind: "local"; branch: BranchInfo }
  | { kind: "remote"; branch: BranchInfo };

/** The heading an entry starts, when it is the first of its group. */
export type BranchGroup = "actions" | "local" | "remote";

export function groupOf(entry: BranchEntry): BranchGroup {
  if (entry.kind === "local") return "local";
  if (entry.kind === "remote") return "remote";
  return "actions";
}

/**
 * Why git would refuse `name` as a branch name, or null when it is fine.
 *
 * The rules of `git check-ref-format --branch`, checked as you type so the
 * switcher can say what is wrong before anything runs.
 */
export function branchNameProblem(name: string): string | null {
  if (name.length === 0) return "Enter a name";
  if (name === "@") return "“@” alone is not a branch name";
  if (name.startsWith("-")) return "Cannot start with “-”";
  if (name.startsWith("/") || name.endsWith("/")) return "Cannot start or end with “/”";
  if (name.endsWith(".")) return "Cannot end with “.”";
  if (name.endsWith(".lock")) return "Cannot end with “.lock”";
  if (name.includes("..")) return "Cannot contain “..”";
  if (name.includes("//")) return "Cannot contain “//”";
  if (name.includes("@{")) return "Cannot contain “@{”";
  if (name.split("/").some((part) => part.startsWith("."))) {
    return "No part may start with “.”";
  }
  // Control characters, DEL, space and the characters git reserves.
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return "Cannot contain control characters";
    if (" ~^:?*[\\".includes(ch)) return `Cannot contain “${ch === " " ? "space" : ch}”`;
  }
  return null;
}

/**
 * Turns what someone typed into the branch name they most likely meant:
 * spaces become hyphens, the way VS Code does it, because "fix login bug"
 * is how people think and `fix-login-bug` is what git accepts.
 */
export function suggestBranchName(input: string): string {
  return input.trim().replace(/\s+/g, "-");
}

/**
 * The switcher's entries, in the order shown.
 *
 * Local branches: the current one first, then by when they were last
 * switched to (the reflog), then by their last commit. Remote branches only
 * when there is no local branch of the same name — picking one of those
 * would just switch to the local branch, which is already listed. Picking a
 * base for a new branch is different: `origin/main` is a fine start even
 * with a local `main`, so `allRemotes` keeps them all.
 */
export function buildBranchEntries(
  branches: readonly BranchInfo[],
  recent: readonly string[],
  opts: { allRemotes?: boolean } = {},
): BranchEntry[] {
  const rank = new Map(recent.map((name, i) => [name, i]));
  const byRecency = (a: BranchInfo, b: BranchInfo): number => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    const ra = rank.get(a.name) ?? Number.MAX_SAFE_INTEGER;
    const rb = rank.get(b.name) ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return (b.lastCommit ?? 0) - (a.lastCommit ?? 0);
  };

  const locals = branches.filter((b) => !b.remote && !b.name.startsWith("("));
  const localNames = new Set(locals.map((b) => b.name));
  const remotes = branches.filter(
    (b) => b.remote && (opts.allRemotes || !localNames.has(b.name.substring(b.remote.length + 1))),
  );

  return [
    { kind: "create-prompt" },
    { kind: "create-from" },
    ...[...locals].sort(byRecency).map((branch): BranchEntry => ({ kind: "local", branch })),
    ...[...remotes]
      .sort((a, b) => (b.lastCommit ?? 0) - (a.lastCommit ?? 0))
      .map((branch): BranchEntry => ({ kind: "remote", branch })),
  ];
}

/**
 * Adds "Create branch <name>" to the filtered list, where Enter does what
 * was meant: on top only when nothing matched, since then a new branch is
 * the only thing that can be meant; after the matches otherwise, so typing
 * "expo" and pressing Enter picks `origin/feature/export` instead of
 * creating a branch called "expo". No entry at all when a local branch of
 * exactly that name exists.
 */
export function withCreateEntry(
  matches: BranchEntry[],
  all: readonly BranchEntry[],
  name: string,
): BranchEntry[] {
  if (all.some((e) => e.kind === "local" && e.branch.name === name)) return matches;
  const create: BranchEntry = { kind: "create", name };
  return matches.length > 0 ? [...matches, create] : [create];
}

/** "just now", "5 min ago", "3 hours ago", "2 days ago", "4 months ago". */
export function relativeAge(unixSeconds: number | undefined, now = Date.now()): string {
  if (!unixSeconds) return "";
  const s = Math.max(0, Math.round(now / 1000 - unixSeconds));
  if (s < 60) return "just now";
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = Math.round(h / 24);
  if (d < 31) return d === 1 ? "yesterday" : `${d} days ago`;
  const mo = Math.round(d / 30);
  if (mo < 12) return mo === 1 ? "1 month ago" : `${mo} months ago`;
  const y = Math.round(d / 365);
  return y === 1 ? "1 year ago" : `${y} years ago`;
}

/**
 * Turns git's refusal to switch into something a person can act on. The
 * common case is local changes that the other branch would overwrite.
 */
export function explainSwitchError(message: string): string {
  if (/would be overwritten by checkout|overwritten by (merge|switch)/i.test(message)) {
    return "Your uncommitted changes would be overwritten. Commit or stash them, then switch again.";
  }
  if (/untracked working tree files would be (overwritten|removed)/i.test(message)) {
    return "New files in your vault are in the way of that branch. Commit, move or delete them first.";
  }
  if (/you need to resolve your current index first|unmerged/i.test(message)) {
    return "Finish resolving the merge conflicts before switching branches.";
  }
  if (/already exists/i.test(message)) {
    return "A branch with that name exists already.";
  }
  return message;
}

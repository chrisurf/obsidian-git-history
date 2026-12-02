import { execFile, processEnv, readFile, writeFile } from "../utils/node-api";
import type { GitCommandEnvironment } from "../utils/exec-env";
import { pathsFor } from "./change-paths";
import type { ChangeSide } from "./change-paths";
import { parseIdentity } from "./git-identity";
import type { GitIdentity } from "./git-identity";
import {
  FileStatus,
  FileStatusCode,
  CommitInfo,
  CommitStats,
  RefInfo,
  BranchInfo,
  RemoteInfo,
  FileDiff,
  DiffHunk,
  StashEntry,
  UpstreamState,
} from "../types";

/**
 * Running `git` by bare name, the way this used to work.
 *
 * Kept as the default so a GitService can still be built with nothing but a
 * path — the tests do, and they want the git on their own PATH. The plugin
 * hands in an ExecEnvironment instead, which resolves a git that has answered
 * for itself and gives it the login shell's PATH.
 */
const BARE_GIT: GitCommandEnvironment = {
  git: () => Promise.resolve({ binary: { path: "git", source: "path" }, tried: ["git"] }),
  env: (extra = {}) => Promise.resolve({ ...processEnv(), ...extra }),
};

export class GitService {
  private repoPath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private supportsDiffMerges = true;
  /** `git config --show-scope` needs git >= 2.26. Turned off for the session
      the first time a git says it does not know the option. */
  private supportsConfigScope = true;
  /** `--pathspec-from-file` needs git >= 2.25. Turned off for the session the
      first time a git says it does not know the option. */
  private supportsPathspecFile = true;

  constructor(
    repoPath: string,
    private environment: GitCommandEnvironment = BARE_GIT,
  ) {
    this.repoPath = repoPath;
  }

  setRepoPath(path: string): void {
    this.repoPath = path;
  }

  /**
   * Which git to run and what to run it with.
   *
   * A resolution that found nothing still falls back to the bare name: the
   * plugin has nothing better to offer at that point, and git's own error is a
   * more useful thing to show than a refusal to try.
   */
  private async command(): Promise<{ file: string; env: Record<string, string | undefined> }> {
    const [resolved, env] = await Promise.all([
      this.environment.git(),
      // GIT_OPTIONAL_LOCKS=0 keeps the read-only commands — status, diff, log,
      // the ones every refresh runs — from taking the index lock to write back
      // refreshed stat data. With it they ran into a commit or stage started a
      // moment later, which then failed on index.lock. Commands that change
      // the index take their lock regardless; only the optional ones go.
      this.environment.env({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }),
    ]);
    return { file: resolved.binary?.path ?? "git", env };
  }

  /**
   * `succeedsWith` lists exit codes that carry output rather than a failure:
   * `diff --no-index` exits 1 whenever the files differ, which for an
   * untracked file is always.
   */
  private async exec(
    args: string[],
    timeout = 30000,
    input?: string,
    succeedsWith: readonly number[] = [],
  ): Promise<string> {
    const { file, env } = await this.command();
    return new Promise((resolve, reject) => {
      const child = execFile(
        file,
        // Without this git renders any path outside ASCII as an octal escape
        // inside double quotes — `"Studies/00 \342\200\224 Welcome.md"` for a
        // name holding an em dash. Every path git hands back would then have
        // to be unquoted before it could be opened, staged or diffed. The
        // commands reading NUL-separated output are unaffected by it either
        // way, so this is safe to set for all of them.
        //
        // The prefixes are pinned for the same reason: parseDiff reads the
        // paths after `a/` and `b/`, and diff.noprefix or diff.mnemonicPrefix
        // in someone's config would otherwise change what it has to strip.
        [
          "-c",
          "core.quotepath=false",
          "-c",
          "diff.noprefix=false",
          "-c",
          "diff.mnemonicPrefix=false",
          ...args,
        ],
        {
          cwd: this.repoPath,
          maxBuffer: 50 * 1024 * 1024,
          timeout,
          env,
        },
        (error, stdout, stderr) => {
          if (error && !(typeof error.code === "number" && succeedsWith.includes(error.code))) {
            const msg = GitService.failureMessage(stderr) || error.message;
            reject(new GitError(msg, args, typeof error.code === "number" ? error.code : null));
            return;
          }
          resolve(stdout);
        },
      );
      if (input !== undefined && child.stdin) {
        // A git that exits before reading, such as one refusing an option,
        // closes the pipe under the write. Its exit code is the error that
        // matters; left unhandled, the broken pipe would crash the plugin.
        child.stdin.on("error", () => {});
        child.stdin.write(input);
        child.stdin.end();
      }
    });
  }

  /**
   * What a failed command has to say, without the progress it printed first.
   *
   * A pull writes "From /path/to/remote" and a line per updated ref to stderr
   * before it gets to the reason it stopped, and the whole of it used to end
   * up in the notice — which then opened with the one line that explains
   * nothing. git marks the lines that matter, so those are kept; output with
   * none of them, such as a hook's, is passed on whole. A push names each
   * ref it could not update on a " ! [rejected]" line, which is the reason
   * itself, so those count as marked too.
   */
  static failureMessage(stderr: string | undefined): string {
    const text = stderr?.trim() ?? "";
    const marked = text.split("\n").filter((l) => /^(fatal|error|hint):|^ ! /.test(l));
    return marked.length > 0 ? marked.join("\n") : text;
  }

  /**
   * Runs a command whose failure is an answer.
   *
   * `git config --get` exits 1 when the key is not set and `--unset` exits 5
   * when there was nothing to remove — neither is a problem, and treating them
   * as one would turn "you have not set a name" into an error dialog.
   */
  private async execAllowing(codes: readonly number[], args: string[]): Promise<string> {
    try {
      return await this.exec(args);
    } catch (e: unknown) {
      if (e instanceof GitError && e.exitCode !== null && codes.includes(e.exitCode)) return "";
      throw e;
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * Whether the vault itself is a repository.
   *
   * Asking git alone answers a different question: `rev-parse` walks up the
   * directory tree, so a vault under a home directory that happens to be a
   * repository reports yes, and every command then runs against that outer
   * repository instead. The vault has to be the root for this to be its
   * history.
   */
  async isRepo(): Promise<boolean> {
    try {
      // `--show-prefix` is the vault's path relative to the repository root,
      // and empty exactly when the vault is that root. Git answers it itself,
      // which beats comparing paths: on macOS the vault may be reached through
      // a symlink git resolves away, and the filesystem may be case-folded.
      const prefix = await this.exec(["rev-parse", "--show-prefix"]);
      return prefix.trim() === "";
    } catch {
      return false;
    }
  }

  /**
   * Root of the repository the vault sits in, which may be an ancestor of the
   * vault or the vault itself. Null when there is no repository above it.
   */
  async enclosingRepoRoot(): Promise<string | null> {
    try {
      const out = (await this.exec(["rev-parse", "--show-toplevel"])).trim();
      return out === "" ? null : out;
    } catch {
      return null;
    }
  }

  async getRepoRoot(): Promise<string> {
    const out = await this.exec(["rev-parse", "--show-toplevel"]);
    return out.trim();
  }

  async status(): Promise<FileStatus[]> {
    // `-uall` lists untracked files individually instead of collapsing a whole
    // directory into one `dir/` entry, which is what the file tree needs to
    // show and what per-file staging needs to address. The only entries that
    // stay directories are nested repositories.
    const out = await this.exec(["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
    return this.parseStatusV2(out);
  }

  private parseStatusV2(raw: string): FileStatus[] {
    const entries: FileStatus[] = [];
    const parts = raw.split("\0").filter(Boolean);
    let i = 0;
    while (i < parts.length) {
      const line = parts[i];
      if (line.startsWith("1 ")) {
        const fields = line.split(" ");
        const xy = fields[1];
        const path = fields.slice(8).join(" ");
        entries.push({
          path,
          indexStatus: xy[0] as FileStatusCode | " ",
          workingStatus: xy[1] as FileStatusCode | " ",
          staged: xy[0] !== "." && xy[0] !== "?" && xy[0] !== " ",
        });
      } else if (line.startsWith("2 ")) {
        const fields = line.split(" ");
        const xy = fields[1];
        const path = fields.slice(9).join(" ");
        const origPath = parts[++i];
        entries.push({
          path,
          originalPath: origPath,
          indexStatus: xy[0] as FileStatusCode | " ",
          workingStatus: xy[1] as FileStatusCode | " ",
          staged: xy[0] !== "." && xy[0] !== "?" && xy[0] !== " ",
        });
      } else if (line.startsWith("? ")) {
        const raw = line.substring(2);
        const path = raw.replace(/\/+$/, "");
        entries.push({
          path,
          indexStatus: " ",
          workingStatus: "?",
          staged: false,
          embeddedRepo: raw !== path,
        });
      } else if (line.startsWith("u ")) {
        const fields = line.split(" ");
        const path = fields.slice(10).join(" ");
        entries.push({
          path,
          indexStatus: "U",
          workingStatus: "U",
          staged: false,
        });
      }
      i++;
    }
    return entries;
  }

  /** Keeps argument lists below the OS limit where paths cannot go over stdin. */
  private static readonly PATHS_PER_CALL = 200;

  /** Stages the worktree half of each entry. */
  async stage(files: readonly FileStatus[]): Promise<void> {
    await this.withPaths(["add", "-A"], GitService.paths(files, "worktree"));
  }

  /**
   * Stages everything except nested repositories. A plain `git add -A` aborts
   * with "does not have a commit checked out" as soon as the vault contains an
   * embedded repo without commits, and then stages *nothing at all* — so the
   * entries are collected from status and the embedded repos are left out.
   * Returns the paths that were skipped so the caller can say so.
   */
  async stageAll(): Promise<{ skipped: string[] }> {
    const status = await this.status();
    const skipped = status.filter((f) => f.embeddedRepo).map((f) => f.path);
    if (skipped.length === 0) {
      await this.enqueue(() => this.exec(["add", "-A"]));
      return { skipped };
    }
    await this.stage(
      status
        .filter((f) => !f.embeddedRepo)
        // Entries whose worktree half is clean are already staged, and a staged
        // deletion matches neither the index nor the worktree — passing it as a
        // pathspec fails the whole call with "did not match any files".
        .filter((f) => f.workingStatus !== "." && f.workingStatus !== " "),
    );
    return { skipped };
  }

  /** Puts the index half of each entry back to what HEAD holds. */
  async unstage(files: readonly FileStatus[]): Promise<void> {
    await this.withPaths(["reset", "-q"], GitService.paths(files, "index"));
  }

  async unstageAll(): Promise<void> {
    // No HEAD argument: in a repository without commits there is no HEAD to
    // name, and `reset HEAD` failed there. Left out, git resets to the empty
    // tree in that case, which is exactly what unstaging everything means.
    await this.enqueue(() => this.exec(["reset", "-q"]));
  }

  /** Puts the worktree half of each entry back to what the index holds. */
  async discard(files: readonly FileStatus[]): Promise<void> {
    await this.withPaths(["checkout"], GitService.paths(files, "worktree"));
  }

  private static paths(files: readonly FileStatus[], side: ChangeSide): string[] {
    return files.flatMap((f) => pathsFor(f, side));
  }

  /**
   * Runs one command over exactly the given paths.
   *
   * `--literal-pathspecs` makes a path name that file and nothing else: read as
   * a pattern, `k[1].md` also matches `k1.md`, and staging one note staged its
   * neighbour. The paths go over stdin, so a whole vault is one call, and a
   * failure leaves the index as it was rather than changed up to some chunk.
   */
  private async withPaths(args: string[], paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.enqueue(async () => {
      if (this.supportsPathspecFile) {
        try {
          const fromStdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
          await this.exec(["--literal-pathspecs", ...args, ...fromStdin], 30000, paths.join("\0"));
          return;
        } catch (e: unknown) {
          if (!GitService.refusedPathspecFile(e)) throw e;
          this.supportsPathspecFile = false;
        }
      }
      for (let i = 0; i < paths.length; i += GitService.PATHS_PER_CALL) {
        const chunk = paths.slice(i, i + GitService.PATHS_PER_CALL);
        await this.exec(["--literal-pathspecs", ...args, "--", ...chunk]);
      }
    });
  }

  /** Git answers an option it does not know with usage and exit code 129. */
  private static refusedPathspecFile(e: unknown): boolean {
    return GitService.refusedOption(e, "pathspec-from-file");
  }

  private static refusedOption(e: unknown, option: string): boolean {
    return e instanceof GitError && e.exitCode === 129 && e.message.includes(option);
  }

  async discardAll(): Promise<void> {
    await this.enqueue(async () => {
      await this.exec(["checkout", "--", "."]);
      await this.exec(["clean", "-fd"]);
    });
  }

  /**
   * `amend` with `noEdit` keeps the previous message exactly as it was —
   * line breaks in the subject included, which reading it back through
   * `git log` and passing it to `-m` would not.
   */
  async commit(
    message: string,
    opts?: { amend?: boolean; allowEmpty?: boolean; noEdit?: boolean },
  ): Promise<void> {
    const args =
      opts?.amend && opts.noEdit ? ["commit", "--amend", "--no-edit"] : ["commit", "-m", message];
    if (opts?.amend && !opts.noEdit) args.push("--amend");
    if (opts?.allowEmpty) args.push("--allow-empty");
    await this.enqueue(() => this.exec(args));
  }

  /**
   * Pushes the checked-out branch.
   *
   * With an upstream it goes to that upstream, whatever `remote` says; only a
   * branch without one is published, to `remote` or a better guess, and
   * tracked when `setUpstream` is set. `branch` is accepted for the callers'
   * sake but the branch pushed is always the current one — the only one the
   * panel ever names.
   */
  async push(opts?: {
    remote?: string;
    branch?: string;
    force?: boolean;
    setUpstream?: boolean;
  }): Promise<void> {
    await this.enqueue(async () => {
      const branch = await this.symbolicBranch();
      if (branch === null) {
        throw new GitError(
          "Cannot push from a detached HEAD: there is no branch to push. Check out a branch first.",
          ["push"],
        );
      }
      const args = ["push"];
      if (opts?.force) args.push("--force-with-lease");

      // A branch that already tracks one goes where it tracks. The callers ask
      // for `-u origin <branch>` every time, and taken literally that pushed a
      // `main` tracking `origin/master` to a new `origin/main` beside it.
      const upstream = await this.upstreamOf(branch);
      if (upstream) {
        args.push(upstream.remote, `HEAD:${upstream.merge}`);
        await this.exec(args, 60000);
        return;
      }

      // Publishing: the branch has no upstream yet.
      const remote = await this.publishRemote(branch, opts?.remote);
      if (opts?.setUpstream) args.push("-u");
      args.push(remote, branch);
      await this.exec(args, 60000);
    });
  }

  /** The checked-out branch, or null on a detached HEAD. */
  private async symbolicBranch(): Promise<string | null> {
    try {
      return (await this.exec(["symbolic-ref", "--short", "-q", "HEAD"])).trim() || null;
    } catch {
      return null;
    }
  }

  private async configValue(key: string): Promise<string | null> {
    const out = (await this.execAllowing([1], ["config", "--get", key])).trim();
    return out === "" ? null : out;
  }

  /** Where `branch` pushes to when it has an upstream: its remote and merge ref. */
  private async upstreamOf(branch: string): Promise<{ remote: string; merge: string } | null> {
    const [remote, merge] = await Promise.all([
      this.configValue(`branch.${branch}.remote`),
      this.configValue(`branch.${branch}.merge`),
    ]);
    return remote && merge ? { remote, merge } : null;
  }

  /**
   * The remote a new branch is published to: one the branch is already
   * configured for, else the only remote there is, else the one asked for,
   * else "origin". The callers' "origin" is a guess, and a vault whose single
   * remote is called something else has no reason to fail on it.
   */
  private async publishRemote(branch: string, requested?: string): Promise<string> {
    const configured = await this.configValue(`branch.${branch}.remote`);
    if (configured) return configured;
    const names = (await this.exec(["remote"])).split("\n").filter(Boolean);
    if (names.length === 0) {
      throw new GitError(
        "This repository has no remote to push to. Add one in the plugin settings.",
        ["push"],
      );
    }
    if (names.length === 1) return names[0];
    if (requested && names.includes(requested)) return requested;
    return "origin";
  }

  async pull(opts?: {
    remote?: string;
    branch?: string;
    strategy?: "merge" | "rebase" | "ff-only";
  }): Promise<void> {
    const args = ["pull"];
    if (opts?.strategy === "rebase") args.push("--rebase");
    else if (opts?.strategy === "ff-only") args.push("--ff-only");
    // Said explicitly: since git 2.27 a pull with no strategy configured
    // refuses divergent branches ("You have divergent branches and need to
    // specify how to reconcile them"), which is exactly when a merge is wanted.
    else if (opts?.strategy === "merge") args.push("--no-rebase");
    if (opts?.remote) args.push(opts.remote);
    if (opts?.branch) args.push(opts.branch);
    await this.enqueue(() => this.exec(args, 60000));
  }

  async fetch(remote?: string): Promise<void> {
    const args = ["fetch"];
    if (remote) args.push(remote);
    else args.push("--all");
    await this.enqueue(() => this.exec(args, 60000));
  }

  async log(opts?: {
    maxCount?: number;
    skip?: number;
    branch?: string;
    file?: string;
    all?: boolean;
  }): Promise<CommitInfo[]> {
    const SEP = "@@GS_SEP@@";
    // %x00 starts each record so commits stay parseable even when %b spans
    // multiple lines. --shortstat appends the diff summary to the same call,
    // which avoids one `git diff-tree` process per rendered row.
    // --decorate=full gives %D the refs/heads/, refs/remotes/ and refs/tags/
    // prefixes that parseRefs tells the kinds of ref apart by.
    const format = "%x00" + ["%H", "%h", "%P", "%s", "%b", "%an", "%ae", "%aI", "%D"].join(SEP);
    const args = ["log", `--format=${format}`, "--parents", "--shortstat", "--decorate=full"];
    // Merge commits carry no stat block by default. Requires git >= 2.31, so
    // the first failure disables it for the rest of the session.
    if (this.supportsDiffMerges) args.push("--diff-merges=first-parent");
    if (opts?.all) args.push("--all");
    if (opts?.maxCount) args.push(`-n${opts.maxCount}`);
    if (opts?.skip) args.push(`--skip=${opts.skip}`);
    if (opts?.branch) args.push(opts.branch);
    if (opts?.file) {
      args.push("--follow", "--", opts.file);
    }
    try {
      const out = await this.exec(args);
      return this.parseLog(out, SEP);
    } catch (e) {
      if (this.supportsDiffMerges && e instanceof GitError && /diff-merges/.test(e.message)) {
        this.supportsDiffMerges = false;
        return this.log(opts);
      }
      return [];
    }
  }

  private parseLog(raw: string, sep: string): CommitInfo[] {
    const commits: CommitInfo[] = [];
    for (const record of raw.split("\0")) {
      if (!record.trim()) continue;
      const parts = record.split(sep);
      if (parts.length < 9) continue;
      const [hash, shortHash, parentsStr, message, body, author, authorEmail, dateStr] = parts;

      // Last field is %D, optionally followed by the --shortstat block.
      const tail = parts[8];
      const nl = tail.indexOf("\n");
      const refsStr = nl === -1 ? tail : tail.slice(0, nl);
      const stats = nl === -1 ? undefined : this.parseShortStat(tail.slice(nl));

      const parents = parentsStr.trim() ? parentsStr.trim().split(" ") : [];
      const refs = this.parseRefs(refsStr.trim());
      commits.push({
        hash,
        shortHash,
        parents,
        message,
        body: body.trim(),
        author,
        authorEmail,
        date: new Date(dateStr),
        refs,
        stats,
      });
    }
    return commits;
  }

  /** Parses ` 4 files changed, 13 insertions(+), 3 deletions(-)` (both counts optional). */
  private parseShortStat(text: string): CommitStats | undefined {
    const match = text.match(
      /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/,
    );
    if (!match) return undefined;
    return {
      filesChanged: parseInt(match[1]),
      additions: match[2] ? parseInt(match[2]) : 0,
      deletions: match[3] ? parseInt(match[3]) : 0,
    };
  }

  /**
   * Reads `%D` as printed with `--decorate=full`, where every ref carries its
   * namespace. The short form left only a slash to tell branches by, so
   * `feature/foo` was drawn as a remote branch; and a remote's HEAD is a
   * pointer to one of its branches, not a branch of its own.
   */
  private parseRefs(refsStr: string): RefInfo[] {
    if (!refsStr) return [];
    const refs: RefInfo[] = [];
    for (const r of refsStr.split(", ")) {
      let name = r.trim();
      let current = false;
      if (name === "HEAD") {
        refs.push({ name, type: "head", current: true });
        continue;
      }
      if (name.startsWith("HEAD -> ")) {
        name = name.substring(8);
        current = true;
      }
      if (name.startsWith("tag: ")) {
        refs.push({ name: name.substring(5).replace(/^refs\/tags\//, ""), type: "tag", current });
      } else if (name.startsWith("refs/heads/")) {
        const short = name.substring("refs/heads/".length);
        refs.push({ name: short, type: current ? "head" : "branch", current });
      } else if (name.startsWith("refs/remotes/")) {
        const short = name.substring("refs/remotes/".length);
        if (short.endsWith("/HEAD")) continue;
        refs.push({ name: short, type: "remote", current });
      }
      // Anything else — refs/stash, notes — is not a branch to draw.
    }
    return refs;
  }

  async currentBranch(): Promise<string> {
    try {
      const out = await this.exec(["symbolic-ref", "--short", "HEAD"]);
      return out.trim();
    } catch {
      const out = await this.exec(["rev-parse", "--short", "HEAD"]);
      return `(${out.trim()})`;
    }
  }

  async branches(): Promise<BranchInfo[]> {
    const out = await this.exec([
      "branch",
      "-a",
      "-vv",
      // NUL between the fields: a branch name may contain "|", which used
      // to be the separator and shifted every field after it.
      //
      // The full refname decides local or remote: a slash in the short name
      // says nothing, `feature/foo` has one too.
      "--format=%(refname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)",
    ]);
    const result: BranchInfo[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const [refname, head, tracking, trackInfo, date] = line.split("\0");
      const isRemote = refname.startsWith("refs/remotes/");
      const name = isRemote
        ? refname.substring("refs/remotes/".length)
        : refname.replace(/^refs\/heads\//, "");
      // origin/HEAD points at a branch that is listed anyway.
      if (isRemote && name.endsWith("/HEAD")) continue;
      let ahead = 0;
      let behind = 0;
      if (trackInfo) {
        const aMatch = trackInfo.match(/ahead (\d+)/);
        const bMatch = trackInfo.match(/behind (\d+)/);
        if (aMatch) ahead = parseInt(aMatch[1]);
        if (bMatch) behind = parseInt(bMatch[1]);
      }
      result.push({
        name,
        current: head === "*",
        remote: isRemote ? name.split("/")[0] : undefined,
        tracking: tracking || undefined,
        ahead,
        behind,
        lastCommit: date ? parseInt(date) || undefined : undefined,
      });
    }
    return result;
  }

  /**
   * Local branches in the order they were last switched to, most recent
   * first, read from HEAD's reflog ("checkout: moving from a to b").
   *
   * An empty list where there is no reflog yet — a fresh clone, or
   * core.logAllRefUpdates off — rather than an error: the order is a
   * convenience, not something to fail over.
   */
  async recentBranches(limit = 200): Promise<string[]> {
    let out: string;
    try {
      out = await this.exec(["log", "-g", "--format=%gs", `-n${limit}`, "HEAD", "--"]);
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const order: string[] = [];
    for (const line of out.split("\n")) {
      const m = /^checkout: moving from (.+) to (.+)$/.exec(line.trim());
      if (!m) continue;
      for (const name of [m[2], m[1]]) {
        if (!seen.has(name)) {
          seen.add(name);
          order.push(name);
        }
      }
    }
    return order;
  }

  async checkout(branch: string): Promise<void> {
    await this.enqueue(() => this.exec(["checkout", branch]));
  }

  /**
   * Switches to a local branch. `--` after the name keeps a branch that is
   * also a file name from being read as a path to restore.
   */
  async switchBranch(name: string): Promise<void> {
    await this.enqueue(() => this.exec(["checkout", name, "--"]));
  }

  /**
   * Checks a remote branch out as a local branch of the same name that
   * tracks it, instead of landing in a detached HEAD on `origin/foo`.
   *
   * When a local branch of that name exists already, it is switched to
   * rather than created a second time.
   */
  async checkoutRemoteBranch(remoteBranch: string, remote: string): Promise<string> {
    const local = remoteBranch.substring(remote.length + 1);
    await this.enqueue(async () => {
      const exists = await this.exec(["rev-parse", "--verify", "--quiet", `refs/heads/${local}`])
        .then(() => true)
        .catch(() => false);
      if (exists) await this.exec(["checkout", local, "--"]);
      else await this.exec(["checkout", "--track", "-b", local, `refs/remotes/${remoteBranch}`]);
    });
    return local;
  }

  async createBranch(name: string, from?: string): Promise<void> {
    const args = ["checkout", "-b", name];
    if (from) args.push(from);
    await this.enqueue(() => this.exec(args));
  }

  async deleteBranch(name: string, force = false): Promise<void> {
    await this.enqueue(() => this.exec(["branch", force ? "-D" : "-d", name]));
  }

  async merge(branch: string, opts?: { noFf?: boolean; squash?: boolean }): Promise<void> {
    const args = ["merge", branch];
    if (opts?.noFf) args.push("--no-ff");
    if (opts?.squash) args.push("--squash");
    await this.enqueue(() => this.exec(args));
  }

  async cherryPick(hash: string): Promise<void> {
    await this.enqueue(() => this.exec(["cherry-pick", hash]));
  }

  async revert(hash: string): Promise<void> {
    await this.enqueue(() => this.exec(["revert", "--no-edit", hash]));
  }

  async restoreFile(ref: string, filePath: string): Promise<void> {
    await this.enqueue(() => this.exec(["checkout", ref, "--", filePath]));
  }

  async abortMerge(): Promise<void> {
    await this.enqueue(() => this.exec(["merge", "--abort"]));
  }

  /**
   * The diff of one entry, given the paths `pathsFor` names for it. A rename
   * has to be asked for with both of its paths: with the new one alone, git
   * compares it against nothing and reports the whole file as added. `-M`
   * turns rename detection on even where `diff.renames` is off.
   */
  async diff(paths: readonly string[], staged = false, fullContext = false): Promise<string> {
    const args = ["--literal-pathspecs", "diff", "-M"];
    if (fullContext) args.push("-U99999");
    if (staged) args.push("--cached");
    args.push("--", ...paths);
    return this.exec(args);
  }

  async diffUntracked(path: string, fullContext = false): Promise<string> {
    const ctxArgs = fullContext ? ["-U99999"] : [];
    // Through exec like every other command, so it gets core.quotepath=false
    // too: without it a name outside ASCII came back octal-escaped and the
    // diff of a new note called "Übersicht.md" read as no differences.
    try {
      return await this.exec(
        ["diff", "--no-index", ...ctxArgs, "--", "/dev/null", path],
        30000,
        undefined,
        [1],
      );
    } catch {
      return "";
    }
  }

  async diffCommit(
    ref1: string,
    ref2?: string,
    path?: string,
    fullContext = false,
  ): Promise<string> {
    const args = ["diff"];
    if (fullContext) args.push("-U99999");
    args.push(ref1);
    if (ref2) args.push(ref2);
    if (path) args.push("--", path);
    return this.exec(args);
  }

  /**
   * What a commit did to one file, against its first parent.
   *
   * A root commit has no parent, so `<ref>^` is not a revision and git fails
   * the whole diff — the first commit of a vault rendered as "No differences
   * found" for every file in it. `show` handles that case, printing the commit
   * as the additions it is.
   */
  async diffCommitAgainstParent(ref: string, path: string, fullContext = false): Promise<string> {
    if (await this.hasParent(ref)) {
      return this.diffCommit(`${ref}^`, ref, path, fullContext);
    }
    const args = ["show", "--format="];
    if (fullContext) args.push("-U99999");
    args.push(ref, "--", path);
    return this.exec(args);
  }

  private async hasParent(ref: string): Promise<boolean> {
    try {
      await this.exec(["rev-parse", "--verify", "--quiet", `${ref}^`]);
      return true;
    } catch {
      return false;
    }
  }

  async show(ref: string, path: string): Promise<string> {
    try {
      return await this.exec(["show", `${ref}:${path}`]);
    } catch {
      return "";
    }
  }

  /**
   * A file as it was at `ref`, for reading an old version without touching
   * the working copy.
   *
   * When the commit deleted the file there is nothing at `ref`, so the
   * version just before it is returned and `beforeDeletion` says so. Null
   * when the file exists in neither. `binary` is a NUL byte in the content,
   * the same test git uses: such a file cannot be shown as text.
   */
  async fileAtCommit(
    ref: string,
    path: string,
  ): Promise<{ content: string; binary: boolean; beforeDeletion: boolean } | null> {
    for (const [rev, beforeDeletion] of [
      [ref, false],
      [`${ref}^`, true],
    ] as const) {
      try {
        const content = await this.exec(["show", `${rev}:${path}`]);
        return { content, binary: content.includes("\0"), beforeDeletion };
      } catch {
        // Not at this revision; try the one before.
      }
    }
    return null;
  }

  /** Subject, author and date of one commit, for a header line. */
  async commitSummary(
    ref: string,
  ): Promise<{ hash: string; shortHash: string; subject: string; author: string; date: Date }> {
    const out = await this.exec(["log", "-1", "--format=%H%x00%h%x00%s%x00%an%x00%aI", ref, "--"]);
    const [hash, shortHash, subject, author, date] = out.trim().split("\0");
    return { hash, shortHash, subject, author, date: new Date(date) };
  }

  async showCommitFiles(
    hash: string,
  ): Promise<{ path: string; additions: number; deletions: number }[]> {
    // `--root` is what makes the first commit of a repository list anything.
    // Without it diff-tree compares against a parent, and a root commit has
    // none, so it prints nothing at all — a freshly initialized vault showed
    // "No files changed" for the very commit that added every file.
    // `-z` because a path holding a quote, a backslash or a tab is otherwise
    // C-quoted, and the quoted form names no file that can be diffed.
    const out = await this.exec([
      "diff-tree",
      "--no-commit-id",
      "-r",
      "--numstat",
      "-z",
      "--root",
      hash,
    ]);
    const fields = out.split("\0");
    const files: { path: string; additions: number; deletions: number }[] = [];
    for (let i = 0; i < fields.length; i++) {
      const record = fields[i];
      if (!record) continue;
      const [add, del, ...pathParts] = record.split("\t");
      let path = pathParts.join("\t");
      // A rename leaves the path empty and follows with the old and the new
      // path as fields of their own.
      if (path === "") {
        path = fields[i + 2] ?? "";
        i += 2;
      }
      files.push({
        path,
        additions: add === "-" ? 0 : parseInt(add),
        deletions: del === "-" ? 0 : parseInt(del),
      });
    }
    return files;
  }

  async parseDiff(raw: string): Promise<FileDiff[]> {
    const files: FileDiff[] = [];
    const fileSections = raw
      .split(/^(?=diff --(?:git|cc|combined) )/m)
      .filter((s) => s.startsWith("diff --"));

    for (const section of fileSections) {
      const lines = section.split("\n");
      // `diff --cc` is what git prints for a file with merge conflicts: a
      // combined diff against every parent, one prefix column per parent.
      const combined = !lines[0].startsWith("diff --git ");
      lines[0] = lines[0].replace(/^diff --(?:git|cc|combined) /, "");
      const paths = combined ? combinedPaths(lines) : diffPaths(lines);
      if (!paths) continue;
      // The first hunk header has one more @ than the file has parents.
      const firstHunk = lines.find((l) => l.startsWith("@@"));
      const parentCount = combined ? (firstHunk?.match(/^@+/)?.[0].length ?? 3) - 1 : 1;

      const { oldPath, newPath } = paths;
      const binary = lines.some((l) => l.startsWith("Binary files"));

      const hunks: DiffHunk[] = [];
      let currentHunk: DiffHunk | null = null;
      let oldLine = 0;
      let newLine = 0;
      let additions = 0;
      let deletions = 0;
      // A diff without hunks still says what happened in its extended header:
      // an empty note that was just created, or one whose mode changed. Without
      // these the view had nothing to show and rendered two blank panes.
      let change: FileDiff["change"] = "modified";
      let oldMode: string | undefined;
      let newMode: string | undefined;

      for (const line of lines) {
        if (!currentHunk) {
          if (line.startsWith("new file mode ")) change = "added";
          else if (line.startsWith("deleted file mode ")) change = "deleted";
          else if (line.startsWith("old mode ")) oldMode = line.slice("old mode ".length).trim();
          else if (line.startsWith("new mode ")) newMode = line.slice("new mode ".length).trim();
        }
        const hunkMatch = combined
          ? line.match(/^@{3,} -(\d+)(?:,(\d+))? (?:-\d+(?:,\d+)? )+\+(\d+)(?:,(\d+))? @{3,}(.*)/)
          : line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)/);
        if (hunkMatch) {
          if (currentHunk) hunks.push(currentHunk);
          oldLine = parseInt(hunkMatch[1]);
          newLine = parseInt(hunkMatch[3]);
          currentHunk = {
            oldStart: oldLine,
            oldLines: parseInt(hunkMatch[2] || "1"),
            newStart: newLine,
            newLines: parseInt(hunkMatch[4] || "1"),
            header: hunkMatch[5]?.trim() || "",
            lines: [],
          };
          continue;
        }
        if (!currentHunk) continue;
        if (line.startsWith("\\")) {
          // "\ No newline at end of file" describes the line before it. A diff
          // that only adds the final newline changes nothing else, and without
          // this it read as two identical lines.
          const last = currentHunk.lines[currentHunk.lines.length - 1];
          if (last) last.noEol = true;
          continue;
        }
        if (combined) {
          // One prefix column per parent. Shown against the first parent —
          // the branch being merged into — which is what the file was before.
          const prefix = line.slice(0, parentCount);
          const content = line.slice(parentCount);
          if (prefix.length < parentCount || /[^ +-]/.test(prefix)) continue;
          if (prefix.includes("-")) {
            // Not in the result. Only lines the first parent had are deleted
            // from its point of view; the rest were never there.
            if (prefix[0] !== "-") continue;
            currentHunk.lines.push({ type: "del", content, oldLineNo: oldLine++ });
            deletions++;
          } else if (prefix[0] === "+") {
            currentHunk.lines.push({ type: "add", content, newLineNo: newLine++ });
            additions++;
          } else {
            currentHunk.lines.push({
              type: "context",
              content,
              oldLineNo: oldLine++,
              newLineNo: newLine++,
            });
          }
          continue;
        }
        if (line.startsWith("+")) {
          currentHunk.lines.push({
            type: "add",
            content: line.substring(1),
            newLineNo: newLine++,
          });
          additions++;
        } else if (line.startsWith("-")) {
          currentHunk.lines.push({
            type: "del",
            content: line.substring(1),
            oldLineNo: oldLine++,
          });
          deletions++;
        } else if (line.startsWith(" ")) {
          currentHunk.lines.push({
            type: "context",
            content: line.substring(1),
            oldLineNo: oldLine++,
            newLineNo: newLine++,
          });
        }
      }
      if (currentHunk) hunks.push(currentHunk);

      files.push({
        path: newPath,
        oldPath: oldPath !== newPath ? oldPath : undefined,
        binary,
        hunks,
        additions,
        deletions,
        change,
        oldMode,
        newMode,
      });
    }
    return files;
  }

  /**
   * How far the branch has drifted from its upstream, and whether it has one at
   * all. The two are reported apart on purpose: a branch that was never pushed
   * counts zero commits ahead, which otherwise reads exactly like "in sync" —
   * the one state where pushing matters most.
   */
  async getAheadBehind(): Promise<UpstreamState> {
    try {
      const out = await this.exec(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
      const [ahead, behind] = out.trim().split(/\s+/).map(Number);
      return { ahead: ahead || 0, behind: behind || 0, hasUpstream: true, hasCommits: true };
    } catch {
      // No upstream. Whether there is anything to publish then depends on the
      // branch having commits at all — a fresh repository has none.
      const [hasCommits, branch] = await Promise.all([this.hasCommits(), this.symbolicBranch()]);
      // A detached HEAD has no upstream either, and nothing to publish.
      return { ahead: 0, behind: 0, hasUpstream: false, hasCommits, detached: branch === null };
    }
  }

  private async hasCommits(): Promise<boolean> {
    try {
      await this.exec(["rev-parse", "--verify", "HEAD"]);
      return true;
    } catch {
      return false;
    }
  }

  async remotes(): Promise<RemoteInfo[]> {
    try {
      const out = await this.exec(["remote", "-v"]);
      const map = new Map<string, RemoteInfo>();
      for (const line of out.split("\n")) {
        const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)/);
        if (!match) continue;
        const [, name, url, type] = match;
        if (!map.has(name)) map.set(name, { name, fetchUrl: "", pushUrl: "" });
        const info = map.get(name)!;
        if (type === "fetch") info.fetchUrl = url;
        else info.pushUrl = url;
      }
      return Array.from(map.values());
    } catch {
      return [];
    }
  }

  async stashList(): Promise<StashEntry[]> {
    try {
      // NUL between the fields, since a stash message is free text: with "|"
      // a message holding one was cut there and the date read from the rest.
      const out = await this.exec(["stash", "list", "--format=%gd%x00%gs%x00%aI"]);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [ref, message, dateStr] = line.split("\0");
          const index = parseInt(ref.replace("stash@{", "").replace("}", ""));
          return { index, message, date: new Date(dateStr) };
        });
    } catch {
      return [];
    }
  }

  async stashSave(message?: string): Promise<void> {
    const args = ["stash", "push"];
    if (message) args.push("-m", message);
    await this.enqueue(() => this.exec(args));
  }

  async stashPop(index = 0): Promise<void> {
    await this.enqueue(() => this.exec(["stash", "pop", `stash@{${index}}`]));
  }

  async stashDrop(index: number): Promise<void> {
    await this.enqueue(() => this.exec(["stash", "drop", `stash@{${index}}`]));
  }

  async init(): Promise<void> {
    await this.exec(["init"]);
  }

  async addRemote(name: string, url: string): Promise<void> {
    await this.exec(["remote", "add", name, url]);
  }

  /**
   * Points an existing remote somewhere else.
   *
   * `set-url` without `--push` moves the fetch URL, and the push URL with it
   * unless one was set separately — which is the behaviour the settings want:
   * a remote with one address keeps having one address.
   */
  async setRemoteUrl(name: string, url: string): Promise<void> {
    await this.enqueue(() => this.exec(["remote", "set-url", name, url]));
  }

  async removeRemote(name: string): Promise<void> {
    await this.enqueue(() => this.exec(["remote", "remove", name]));
  }

  async hasChanges(): Promise<boolean> {
    const s = await this.status();
    return s.length > 0;
  }

  private gitignorePath(): string {
    return `${this.repoPath}/.gitignore`;
  }

  async readGitignore(): Promise<string> {
    try {
      return await readFile(this.gitignorePath(), "utf-8");
    } catch {
      return "";
    }
  }

  async writeGitignore(content: string): Promise<void> {
    await writeFile(this.gitignorePath(), content, "utf-8");
  }

  /**
   * The name and email git would sign a commit with, and where each is set.
   *
   * One call rather than four: `--get-regexp` lists every scope's answer in
   * precedence order, which is exactly what the settings need to say whether a
   * value belongs to this vault or was inherited.
   */
  async identity(): Promise<GitIdentity> {
    const pattern = "^user\\.(name|email)$";
    if (this.supportsConfigScope) {
      try {
        return parseIdentity(
          await this.execAllowing([1], ["config", "--show-scope", "--get-regexp", pattern]),
        );
      } catch (e: unknown) {
        // A git too old for --show-scope. The values are still readable, and
        // everything but naming their origin still works. Any other failure,
        // such as a config file that does not parse, is passed on: it says
        // nothing about the option, and taking it as an answer lost the
        // scopes for the rest of the session.
        if (!GitService.refusedOption(e, "show-scope")) throw e;
        this.supportsConfigScope = false;
      }
    }
    return parseIdentity(await this.execAllowing([1], ["config", "--get-regexp", pattern]));
  }

  /**
   * Writes one half of the identity for this repository, or removes it when
   * the value is empty.
   *
   * `--local` is the only place this writes. The name on the commits in this
   * vault is a property of this vault, and a plugin that also offered to
   * rewrite `~/.gitconfig` would be offering to change every other repository
   * on the computer from a settings screen that says nothing about them.
   *
   * Empty means removed rather than stored: git accepts `user.name = ""`
   * without complaint and then fails at commit time, which is the same
   * situation with an extra place to look for it.
   */
  async setIdentity(field: "name" | "email", value: string): Promise<void> {
    const key = `user.${field}`;
    const where = "--local";
    const trimmed = value.trim();
    if (trimmed === "") {
      await this.execAllowing([5], ["config", where, "--unset", key]);
      return;
    }
    await this.exec(["config", where, key, trimmed]);
  }

  async addToGitignore(pattern: string): Promise<void> {
    const current = await this.readGitignore();
    const lines = current.split("\n");
    if (lines.some((l) => l.trim() === pattern.trim())) return;
    const newContent =
      current.endsWith("\n") || current === ""
        ? current + pattern + "\n"
        : current + "\n" + pattern + "\n";
    await this.writeGitignore(newContent);
  }
}

/**
 * The old and new path of one file section of a diff, given its lines with
 * the leading `diff --git ` already split off.
 *
 * The `a/… b/…` header alone cannot be split reliably: a path that holds
 * " b/" reads as a rename, and a path git had to quote — one with a `"`, a
 * backslash or a tab — matched nothing, so the file silently dropped out of
 * the diff. The lines after it name each side on its own, so those are read
 * first and the header is only the fallback for sections that have none of
 * them, such as an empty new file.
 */
function diffPaths(lines: string[]): { oldPath: string; newPath: string } | null {
  let oldPath: string | null = null;
  let newPath: string | null = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      oldPath = unquoteCPath(line.slice(line.indexOf(" from ") + 6));
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      newPath = unquoteCPath(line.slice(line.indexOf(" to ") + 4));
    } else if (line.startsWith("--- ")) {
      oldPath = oldPath ?? sidePath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      newPath = newPath ?? sidePath(line.slice(4), "b/");
    }
  }
  if (oldPath !== null || newPath !== null) {
    // /dev/null on one side: an added or a deleted file, named by the other.
    return { oldPath: oldPath ?? newPath ?? "", newPath: newPath ?? oldPath ?? "" };
  }
  return headerPaths(lines[0] ?? "");
}

/** A combined diff names one path, in its header and on its `---`/`+++` lines. */
function combinedPaths(lines: string[]): { oldPath: string; newPath: string } {
  const fromLines = diffPaths(["", ...lines.slice(1)]);
  const path = fromLines?.newPath || unquoteCPath(lines[0]);
  return { oldPath: path, newPath: path };
}

/** A `---`/`+++` name: null for /dev/null, the path without its prefix otherwise. */
function sidePath(raw: string, prefix: string): string | null {
  // git appends a tab to the name when it contains a space, so that patch
  // tools can tell where it ends. A path with a tab of its own is quoted.
  const name = unquoteCPath(raw.endsWith("\t") ? raw.slice(0, -1) : raw);
  if (name === "/dev/null") return null;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** The paths from a `diff --git` header line, for sections without `---`/`+++`. */
function headerPaths(header: string): { oldPath: string; newPath: string } | null {
  if (header.startsWith('"')) {
    const first = readCQuoted(header, 0);
    if (!first) return null;
    const rest = header.slice(first.end + 2);
    const second = rest.startsWith('"') ? unquoteCPath(rest) : rest;
    return {
      oldPath: first.value.replace(/^a\//, ""),
      newPath: second.replace(/^b\//, ""),
    };
  }
  // Without a rename both halves are the same path, which settles where the
  // header splits no matter what the path contains.
  if ((header.length - 5) % 2 === 0) {
    const path = header.slice(2, 2 + (header.length - 5) / 2);
    if (header === `a/${path} b/${path}`) return { oldPath: path, newPath: path };
  }
  const match = header.match(/^a\/(.*) b\/(.*)$/);
  if (!match) return null;
  return { oldPath: match[1], newPath: match[2] };
}

/** Undoes git's C-style quoting of a path; a path without quotes is returned as is. */
function unquoteCPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  return readCQuoted(raw, 0)?.value ?? raw;
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * Reads the quoted string starting at `start`, returning its value and the
 * index of the closing quote. Octal escapes are bytes of UTF-8, so the value
 * is assembled as bytes and decoded once at the end.
 */
function readCQuoted(text: string, start: number): { value: string; end: number } | null {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = start + 1; i < text.length; i++) {
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
    if (ch === '"') return { value: new TextDecoder().decode(new Uint8Array(bytes)), end: i };
    if (ch !== "\\") {
      bytes.push(...encoder.encode(ch));
      // A character outside the BMP is two code units long.
      i += ch.length - 1;
      continue;
    }
    const next = text[i + 1] ?? "";
    const octal = text.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      i += 3;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]);
      i += 1;
    } else {
      bytes.push(...encoder.encode(next));
      i += 1;
    }
  }
  return null;
}

export class GitError extends Error {
  constructor(
    message: string,
    public readonly command: string[],
    /** git's exit code, or null when the command never ran. */
    public readonly exitCode: number | null = null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

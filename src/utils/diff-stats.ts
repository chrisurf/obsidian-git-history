/**
 * Counts the added and removed lines of a unified diff.
 *
 * Only lines inside a hunk count. Checking for the `---`/`+++` file headers by
 * prefix instead dropped every removed line that itself began with `--` (a
 * Markdown rule `---` shows up as `----`) and every added line beginning with
 * `++`. Headers are recognised by position: they come before the first `@@`
 * of each file, never inside a hunk.
 */
export function countDiffLines(raw: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

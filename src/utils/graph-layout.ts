import { CommitInfo, GraphNode, GraphEdge, GraphData } from "../types";

const BRANCH_COLORS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

export interface GraphLayoutOptions {
  /**
   * Lays the commits out as one line, each the parent of the one above it.
   *
   * For a file's history: `git log --follow` lists only the commits that
   * touched the file and does not rewrite their parents, so the real parents
   * are almost never in the list. Laid out by those, every commit opened a
   * lane that nothing ever closed — a diagonal staircase of dots without a
   * single edge between them.
   */
  linear?: boolean;
}

/**
 * Assigns each commit a lane and the edges to its parents.
 *
 * A parent that is not in the list — older than the loaded window — keeps its
 * lane to the end, and its edge runs to `commits.length`, one row past the
 * last: the branch continues below what is loaded. Reserving the lane without
 * drawing anything left empty columns that pushed later commits sideways for
 * no visible reason.
 */
export function computeGraphLayout(
  commits: CommitInfo[],
  options: GraphLayoutOptions = {},
): GraphData {
  if (commits.length === 0) return { nodes: [], edges: [], maxColumns: 0 };

  const parentsAt = (row: number): readonly string[] => {
    if (!options.linear) return commits[row].parents;
    return row + 1 < commits.length ? [commits[row + 1].hash] : [];
  };

  const commitIndex = new Map<string, number>();
  commits.forEach((c, i) => commitIndex.set(c.hash, i));

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const activeLanes: (string | null)[] = [];
  /** Reverse index of activeLanes, so lane lookup stays O(1) as the graph grows. */
  const laneOf = new Map<string, number>();
  let colorCounter = 0;
  const commitColors = new Map<string, number>();

  function setLane(index: number, hash: string | null): void {
    const previous = activeLanes[index];
    if (previous !== null && previous !== undefined) laneOf.delete(previous);
    activeLanes[index] = hash;
    if (hash !== null) laneOf.set(hash, index);
  }

  function allocateLane(hash: string): number {
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === null) {
        setLane(i, hash);
        return i;
      }
    }
    activeLanes.push(null);
    setLane(activeLanes.length - 1, hash);
    return activeLanes.length - 1;
  }

  function findLane(hash: string): number {
    return laneOf.get(hash) ?? -1;
  }

  function freeLane(index: number): void {
    setLane(index, null);
  }

  function getColor(hash: string): number {
    if (!commitColors.has(hash)) {
      commitColors.set(hash, BRANCH_COLORS[colorCounter % BRANCH_COLORS.length]);
      colorCounter++;
    }
    return commitColors.get(hash)!;
  }

  for (let row = 0; row < commits.length; row++) {
    const commit = commits[row];

    let col = findLane(commit.hash);
    if (col === -1) {
      col = allocateLane(commit.hash);
    }

    const color = getColor(commit.hash);
    const parentColumns: number[] = [];
    const childColumns: number[] = [];

    freeLane(col);

    const parents = parentsAt(row);
    for (let pi = 0; pi < parents.length; pi++) {
      const parentHash = parents[pi];
      let parentLane = findLane(parentHash);

      if (parentLane === -1) {
        if (pi === 0) {
          setLane(col, parentHash);
          parentLane = col;
          if (!commitColors.has(parentHash)) {
            commitColors.set(parentHash, color);
          }
        } else {
          parentLane = allocateLane(parentHash);
          if (!commitColors.has(parentHash)) {
            commitColors.set(parentHash, getColor(parentHash));
          }
        }
      }

      parentColumns.push(parentLane);

      edges.push({
        fromRow: row,
        fromCol: col,
        // Past the last row when the parent is not loaded: see above.
        toRow: commitIndex.get(parentHash) ?? commits.length,
        toCol: parentLane,
        color: pi === 0 ? color : commitColors.get(parentHash) || color,
      });
    }

    nodes.push({
      commit,
      column: col,
      color,
      childColumns,
      parentColumns,
    });
  }

  let maxColumns = 0;
  for (const node of nodes) {
    if (node.column + 1 > maxColumns) maxColumns = node.column + 1;
  }
  for (const edge of edges) {
    const m = Math.max(edge.fromCol, edge.toCol) + 1;
    if (m > maxColumns) maxColumns = m;
  }

  return { nodes, edges, maxColumns };
}

export function formatRelativeDate(date: Date): string {
  const now = Date.now();
  const diff = now - date.getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const weeks = Math.floor(days / 7);
  const months = Math.floor(days / 30);
  const years = Math.floor(days / 365);

  if (seconds < 60) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  if (weeks < 5) return `${weeks}w ago`;
  if (months < 12) return `${months}mo ago`;
  return `${years}y ago`;
}

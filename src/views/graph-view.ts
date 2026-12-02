import { ItemView, WorkspaceLeaf, setIcon, Menu, Notice } from "obsidian";
import { GRAPH_VIEW_TYPE, CommitInfo, CommitStats, GraphNode, GraphEdge } from "../types";
import { RepoStore } from "../store/repo-store";
import { GitService } from "../git/git-service";
import {
  COLUMNS,
  clampColumnWidth,
  columnCssProps,
  type ResizableColumn,
} from "../utils/column-widths";
import { computeGraphLayout, formatRelativeDate } from "../utils/graph-layout";
import type GitHistoryPlugin from "../main";
import { asVoid } from "../utils/async";
import { confirmChoice, promptText } from "../utils/prompt";
import { supportedFileFilter } from "../utils/file-types";

/** Built at runtime so the key name keeps its capital letter — the UI text
 *  rule lowercases every word after the first, and "Enter" is a key. */
const SEARCH_PLACEHOLDER = `Search commits (press ${"Enter"}, ↑↓ for history)`;
const ROW_HEIGHT = 32;
/** Height reserved for the expanded card before it can be measured. */
const CARD_ESTIMATED_HEIGHT = 130;
/** Breathing room between the card and the rows around it. */
const CARD_GAP = 8;
const COL_WIDTH = 14;
const GRAPH_COL_MIN_WIDTH = 60;
const NODE_RADIUS = 4;
const OVERSCAN = 15;
/** Rows per edge bucket — keeps edge lookup proportional to the viewport, not the graph. */
const EDGE_CHUNK = 64;
/** First paint renders this many commits, the full set follows in the background. */
const INITIAL_LOG_COUNT = 150;
const FULL_LOG_COUNT = 500;

/** A pooled row. Cells are created once and rebound as rows scroll in and out. */
interface RowHandle {
  el: HTMLElement;
  refCell: HTMLElement;
  msgSpan: HTMLElement;
  authorCell: HTMLElement;
  filesCell: HTMLElement;
  dateCell: HTMLElement;
  hashCell: HTMLElement;
  commit: CommitInfo | null;
  key: string;
  /** Visual row the handle is mounted at. Its pixel position cannot stand in
      for this: below an open card, every row sits a card's height lower. */
  visRow: number;
}

/** An edge with its row positions already resolved, ready to draw. */
interface RenderEdge {
  fromVis: number;
  toVis: number;
  fromCol: number;
  toCol: number;
  color: number;
}

const COLORS = [
  "#0ea5e9",
  "#22c55e",
  "#f59e0b",
  "#ef4444",
  "#a855f7",
  "#ec4899",
  "#14b8a6",
  "#f97316",
  "#6366f1",
  "#84cc16",
  "#06b6d4",
  "#e879f9",
];

export class GraphView extends ItemView {
  private plugin: GitHistoryPlugin;
  private store: RepoStore;
  private git: GitService;

  private scrollEl: HTMLElement | null = null;
  private tableBody: HTMLElement | null = null;
  private svgLayer: SVGSVGElement | null = null;
  private spacerEl: HTMLElement | null = null;
  private popupEl: HTMLElement | null = null;
  /** Visual row the expanded card belongs to, and the gap it opens below it. */
  private expandedVisRow: number | null = null;
  private expandedHeight = 0;

  private nodes: GraphNode[] = [];
  private edges: GraphEdge[] = [];
  private maxColumns = 0;
  private selectedHash: string | null = null;
  private filterText = "";
  /** When set, the log is restricted to one file's history (`git log --follow`). */
  private pathFilter: string | null = null;
  private pathChipEl: HTMLElement | null = null;
  /** The file history while `pathFilter` is set; the store's log is not touched. */
  private pathCommits: CommitInfo[] | null = null;
  /** Bumped per log request, so a slower, older answer cannot overwrite a newer one. */
  private logRequest = 0;
  private filteredIndices: number[] | null = null;
  private hasWorkingChanges = false;
  private tooltipEl: HTMLElement | null = null;
  private tooltipTimeout: number | null = null;
  /** The row the shown or pending tooltip belongs to. */
  private tooltipAnchor: HTMLElement | null = null;
  private renderHandle: number | null = null;
  /** Lazily resolved stats for commits git omits from --shortstat (merges, empty commits). */
  private statsFallback = new Map<string, CommitStats>();

  private mountedRows = new Map<number, RowHandle>();
  private rowPool: RowHandle[] = [];
  private wcRow: { el: HTMLElement; filesCell: HTMLElement; key: string } | null = null;
  /** Bumped whenever commits or the filter change, to force a rebind of mounted rows. */
  private generation = 0;

  private edgeChunks = new Map<number, RenderEdge[]>();
  private pathPool: SVGPathElement[] = [];
  private circlePool: SVGCircleElement[] = [];
  private wcRing: SVGCircleElement | null = null;
  private wcDot: SVGCircleElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: GitHistoryPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.store = plugin.store;
    this.git = plugin.git;
  }

  getViewType(): string {
    return GRAPH_VIEW_TYPE;
  }
  getDisplayText(): string {
    return "Git graph";
  }
  getIcon(): string {
    return "git-branch";
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gs-graph-view");

    const isRepo = await this.git.isRepo();
    if (!isRepo) {
      const wrap = contentEl.createDiv("gs-init-view");
      const iconEl = wrap.createDiv("gs-init-icon");
      setIcon(iconEl, "git-branch");
      wrap.createEl("h3", { text: "No Git repository" });
      wrap.createEl("p", {
        text: "Initialize a repository in the source control panel to start tracking history.",
        cls: "gs-init-desc",
      });
      return;
    }

    this.buildToolbar(contentEl);
    this.buildColumnHeaders(contentEl);

    const scrollWrap = contentEl.createDiv("gs-graph-scroll-wrap");
    this.scrollEl = scrollWrap;
    this.scrollEl.addEventListener("scroll", () => this.scheduleRender());

    const inner = this.scrollEl.createDiv("gs-graph-inner");

    this.svgLayer = createSvg("svg");
    this.svgLayer.addClass("gs-graph-svg");
    inner.appendChild(this.svgLayer);

    this.tableBody = inner.createDiv("gs-graph-tbody");
    this.spacerEl = inner.createDiv("gs-graph-spacer");

    // Inside the scrolled content, not next to it: showPopup() positions the
    // popup in scroll-content coordinates (row offset + scrollTop), which only
    // lines up when the containing block is .gs-graph-inner. As a child of
    // contentEl it landed a header's height too high, over unrelated rows, and
    // stayed put while the list scrolled underneath it.
    this.popupEl = inner.createDiv("gs-commit-popup");
    this.popupEl.addClass("gs-hidden");

    this.registerEvent(
      this.store.on("log-changed", () => {
        // The store's log is not what a file history shows.
        if (!this.pathFilter) this.rebuildGraph();
      }),
    );
    this.registerEvent(
      this.store.on("status-changed", () => {
        // The graph layout depends only on the commit list, so a status change
        // never needs computeGraphLayout() — it only affects the working
        // changes row. Vault edits fire this constantly while typing.
        const had = this.hasWorkingChanges;
        this.hasWorkingChanges = this.pathFilter
          ? this.store.status.some((f) => f.path === this.pathFilter)
          : this.store.status.length > 0;
        if (had !== this.hasWorkingChanges) {
          this.syncExpandedRow();
          this.updateLayout();
        }
        this.scheduleRender();
      }),
    );

    // Paint a first screenful quickly, then fill in the rest in the background.
    await this.reloadLog(INITIAL_LOG_COUNT);
    await Promise.all([this.reloadLog(FULL_LOG_COUNT), this.store.refresh()]);
  }

  /**
   * Every log reload goes through here so the path filter is never dropped.
   *
   * A file's history is this view's own list, fetched straight from git. The
   * store's log is shared with the sidebar graph, and keeping one file's
   * history there let each side overwrite the other: a sidebar refresh put
   * the whole log back under a chip still naming the file, and the sidebar
   * showed one file's history while the graph was filtered.
   */
  private async reloadLog(maxCount = FULL_LOG_COUNT, all = true): Promise<void> {
    // Answers arrive in any order; only the latest request may draw. A switch
    // back to the full log has to outrank a file history still on its way.
    const request = ++this.logRequest;
    const path = this.pathFilter;
    if (!path) {
      this.pathCommits = null;
      await this.store.refreshLog({ all, maxCount });
      return;
    }
    let commits: CommitInfo[];
    try {
      commits = await this.git.log({ maxCount, file: path });
    } catch {
      commits = [];
    }
    if (request !== this.logRequest) return;
    this.pathCommits = commits;
    this.rebuildGraph();
  }

  /** The commits the graph shows: one file's history, or the store's log. */
  private get shownCommits(): CommitInfo[] {
    return this.pathFilter ? (this.pathCommits ?? []) : this.store.commits;
  }

  /**
   * Narrows the graph to a single file, the "file history" of that note. Pass
   * null to go back to the full repository log.
   */
  setPathFilter(path: string | null): void {
    this.pathFilter = path;
    this.pathCommits = null;
    this.syncPathChip();
    void this.reloadLog();
    void this.store.refresh();
  }

  private syncPathChip(): void {
    const chip = this.pathChipEl;
    if (!chip) return;
    chip.empty();
    chip.style.display = this.pathFilter ? "" : "none";
    if (!this.pathFilter) return;

    const icon = chip.createSpan("gs-path-chip-icon");
    setIcon(icon, "file-clock");
    chip.createSpan("gs-path-chip-name").setText(this.pathFilter);
    const clear = chip.createEl("button", { cls: "gs-path-chip-clear" });
    setIcon(clear, "x");
    clear.setAttribute("aria-label", "Show all commits");
    clear.addEventListener("click", () => this.setPathFilter(null));
  }

  private buildToolbar(el: HTMLElement): void {
    const bar = el.createDiv("gs-graph-toolbar");

    const left = bar.createDiv("gs-toolbar-left");
    const searchWrap = left.createDiv("gs-search-wrap");
    const searchIcon = searchWrap.createSpan("gs-search-icon");
    setIcon(searchIcon, "search");
    const searchInput = searchWrap.createEl("input", {
      cls: "gs-search-input",
      attr: { type: "text", placeholder: SEARCH_PLACEHOLDER },
    });
    searchInput.addEventListener("input", () => {
      this.filterText = searchInput.value.toLowerCase();
      this.applyFilter();
    });

    this.pathChipEl = left.createDiv("gs-path-chip");
    this.syncPathChip();

    const right = bar.createDiv("gs-toolbar-right");

    const allBtn = right.createEl("button", { cls: "gs-tbtn" });
    setIcon(allBtn, "list");
    allBtn.setAttribute("aria-label", "All");
    allBtn.addClass("gs-tbtn-active");

    const branchFilterBtn = right.createEl("button", { cls: "gs-tbtn" });
    setIcon(branchFilterBtn, "filter");
    branchFilterBtn.setAttribute("aria-label", "Filter branches");

    let showAll = true;
    branchFilterBtn.addEventListener("click", () => {
      showAll = !showAll;
      branchFilterBtn.toggleClass("gs-tbtn-active", !showAll);
      allBtn.toggleClass("gs-tbtn-active", showAll);
      void this.reloadLog(FULL_LOG_COUNT, showAll);
    });
    allBtn.addEventListener("click", () => {
      showAll = true;
      allBtn.addClass("gs-tbtn-active");
      branchFilterBtn.removeClass("gs-tbtn-active");
      void this.reloadLog(FULL_LOG_COUNT);
    });

    const termBtn = right.createEl("button", { cls: "gs-tbtn" });
    setIcon(termBtn, "terminal");
    termBtn.setAttribute("aria-label", "Open terminal");
    termBtn.addEventListener("click", () => {
      void this.plugin.openTerminalView();
    });

    const refreshBtn = right.createEl("button", { cls: "gs-tbtn" });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.setAttribute("aria-label", "Refresh");
    refreshBtn.addEventListener("click", () => {
      void this.reloadLog(FULL_LOG_COUNT, showAll);
      void this.store.refresh();
    });
  }

  private buildColumnHeaders(el: HTMLElement): void {
    const header = el.createDiv("gs-graph-header");
    const ref = header.createDiv("gs-col gs-col-ref");
    ref.setText("Branch / tag");
    header.createDiv("gs-col gs-col-graph").setText("GRAPH");
    header.createDiv("gs-col gs-col-msg").setText("Commit message");
    const author = header.createDiv("gs-col gs-col-author");
    author.setText("AUTHOR");
    const files = header.createDiv("gs-col gs-col-files");
    setIcon(files, "files");
    const date = header.createDiv("gs-col gs-col-date");
    setIcon(date, "calendar");
    const hash = header.createDiv("gs-col gs-col-hash");
    hash.setText("SHA");

    this.contentEl.setCssProps(columnCssProps(this.plugin.settings.graphColumnWidths));
    for (const [column, cell] of [
      ["ref", ref],
      ["author", author],
      ["files", files],
      ["date", date],
      ["hash", hash],
    ] as const) {
      this.addColumnResizer(cell, column);
    }
  }

  /**
   * A handle on the right edge of a header cell. Dragging sets the column's
   * CSS width for the header and every row at once; letting go saves it.
   * Double-click goes back to the default width.
   */
  private addColumnResizer(cell: HTMLElement, column: ResizableColumn): void {
    const handle = cell.createDiv("gs-col-resizer");
    handle.setAttribute("aria-label", "Drag to resize, double-click to reset");
    const { cssVar } = COLUMNS[column];

    handle.addEventListener("pointerdown", (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = cell.getBoundingClientRect().width;
      let width = startWidth;
      handle.setPointerCapture(e.pointerId);
      this.contentEl.addClass("gs-col-resizing");

      const onMove = (ev: PointerEvent): void => {
        width = clampColumnWidth(column, startWidth + ev.clientX - startX);
        this.contentEl.setCssProps({ [cssVar]: `${width}px` });
      };
      const onUp = (): void => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        this.contentEl.removeClass("gs-col-resizing");
        if (width !== startWidth) void this.saveColumnWidth(column, width);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });

    handle.addEventListener("click", (e) => e.stopPropagation());
    handle.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      this.contentEl.setCssProps({ [cssVar]: `${COLUMNS[column].initial}px` });
      void this.saveColumnWidth(column, null);
    });
  }

  /** Saves one column's width, or forgets it (null) so the default applies. */
  private async saveColumnWidth(column: ResizableColumn, width: number | null): Promise<void> {
    // A new object, not a mutation: the settings may still share the default's.
    const widths = { ...this.plugin.settings.graphColumnWidths };
    if (width === null) delete widths[column];
    else widths[column] = width;
    this.plugin.settings.graphColumnWidths = widths;
    await this.plugin.saveSettings();
  }

  private applyFilter(): void {
    this.filteredIndices = this.matchFilter();
    this.syncExpandedRow();
    this.generation++;
    this.updateLayout();
    this.scheduleRender();
  }

  /** Node indices matching the search text, or null when there is none. */
  private matchFilter(): number[] | null {
    if (!this.filterText) return null;
    const matches: number[] = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const c = this.nodes[i].commit;
      if (
        c.message.toLowerCase().includes(this.filterText) ||
        c.author.toLowerCase().includes(this.filterText) ||
        c.shortHash.toLowerCase().includes(this.filterText)
      ) {
        matches.push(i);
      }
    }
    return matches;
  }

  /**
   * Keeps the open card on its commit when the rows move under it.
   *
   * The card is anchored by visual row, and a reload, a filter or the working
   * changes row appearing all shift which commit sits at that row — the card
   * would then describe one commit while sitting under another. It follows
   * the selected commit instead, and closes when that commit is no longer in
   * the list.
   */
  private syncExpandedRow(): void {
    if (this.expandedVisRow === null || !this.selectedHash) return;
    const rows = this.getVisibleRows();
    const index = rows.findIndex((i) => this.nodes[i]?.commit.hash === this.selectedHash);
    if (index === -1) {
      this.selectedHash = null;
      this.hidePopup();
      return;
    }
    this.expandedVisRow = index + this.getRowOffset();
    if (this.popupEl) this.popupEl.style.top = this.expandedVisRow * ROW_HEIGHT + ROW_HEIGHT + "px";
  }

  private rebuildGraph(): void {
    // A file's history lists only the commits that touched the file, not their
    // parents, so it is drawn as the single line it is.
    const result = computeGraphLayout(this.shownCommits, { linear: this.pathFilter !== null });
    this.nodes = result.nodes;
    this.edges = result.edges;
    this.maxColumns = result.maxColumns;
    // The search stays applied: the log is reloaded right after the view opens
    // (a first screenful, then the rest) and on every refresh, and each of
    // those used to bring back the full list under a search still typed in.
    this.filteredIndices = this.matchFilter();
    this.syncExpandedRow();
    this.generation++;
    this.updateLayout();
    this.scheduleRender();
  }

  private getVisibleRows(): number[] {
    return this.filteredIndices ?? this.nodes.map((_, i) => i);
  }

  private getRowOffset(): number {
    return this.hasWorkingChanges ? 1 : 0;
  }

  /**
   * Y position of a visual row. The expanded commit card is not an overlay —
   * it pushes everything below it down, so the rows stay readable and the lane
   * stretches across the gap instead of running behind the card.
   */
  private yOf(visRow: number): number {
    const gap =
      this.expandedVisRow !== null && visRow > this.expandedVisRow ? this.expandedHeight : 0;
    return visRow * ROW_HEIGHT + gap;
  }

  /** Height of the whole list including the open card. */
  private contentHeight(totalRows: number): number {
    return totalRows * ROW_HEIGHT + this.expandedHeight;
  }

  private updateLayout(): void {
    const rows = this.getVisibleRows();
    const offset = this.getRowOffset();
    const totalRows = rows.length + offset;
    const totalHeight = this.contentHeight(totalRows);
    if (this.spacerEl) this.spacerEl.style.height = totalHeight + "px";

    const graphWidth = Math.max(GRAPH_COL_MIN_WIDTH, (this.maxColumns + 1) * COL_WIDTH + 20);
    if (this.svgLayer) {
      this.svgLayer.style.height = totalHeight + "px";
      this.svgLayer.setAttribute("height", String(totalHeight));
    }
    this.contentEl.style.setProperty("--gs-graph-col-width", graphWidth + "px");

    this.buildEdgeIndex(rows, offset);
  }

  /**
   * Buckets edges by row range so a render only walks the edges near the
   * viewport instead of the whole graph. Rebuilt whenever row positions change.
   */
  private buildEdgeIndex(visibleRows: number[], offset: number): void {
    this.edgeChunks.clear();

    const visRowOf = new Map<number, number>();
    for (let i = 0; i < visibleRows.length; i++) visRowOf.set(visibleRows[i], i + offset);

    // An edge to a parent beyond the loaded commits ends one row past the last
    // one, so the lane visibly runs off the bottom. Under a search the rows in
    // between are gone and there is no bottom to run to.
    const pastEnd = this.filteredIndices ? undefined : visibleRows.length + offset;
    for (const edge of this.edges) {
      const fromVis = visRowOf.get(edge.fromRow);
      const toVis = edge.toRow >= this.nodes.length ? pastEnd : visRowOf.get(edge.toRow);
      if (fromVis === undefined || toVis === undefined) continue;

      const renderEdge: RenderEdge = {
        fromVis,
        toVis,
        fromCol: edge.fromCol,
        toCol: edge.toCol,
        color: edge.color,
      };
      const first = Math.floor(Math.min(fromVis, toVis) / EDGE_CHUNK);
      const last = Math.floor(Math.max(fromVis, toVis) / EDGE_CHUNK);
      for (let chunk = first; chunk <= last; chunk++) {
        const bucket = this.edgeChunks.get(chunk);
        if (bucket) bucket.push(renderEdge);
        else this.edgeChunks.set(chunk, [renderEdge]);
      }
    }
  }

  /** Coalesces scroll bursts (~120/s on a trackpad) into one render per frame. */
  private scheduleRender(): void {
    if (this.renderHandle !== null) return;
    this.renderHandle = window.requestAnimationFrame(() => {
      this.renderHandle = null;
      this.renderVisible();
    });
  }

  private renderVisible(): void {
    if (!this.scrollEl || !this.svgLayer || !this.tableBody) return;

    const visibleRows = this.getVisibleRows();
    const offset = this.getRowOffset();
    const scrollTop = this.scrollEl.scrollTop;
    const viewHeight = this.scrollEl.clientHeight;

    // Below the open card every row sits `expandedHeight` lower, so the scroll
    // offset has to be mapped back to row indices before slicing the window.
    const gapAbove = (y: number): number =>
      this.expandedVisRow !== null && y > this.yOf(this.expandedVisRow + 1)
        ? this.expandedHeight
        : 0;
    const top = scrollTop - gapAbove(scrollTop);
    const bottom = scrollTop + viewHeight - gapAbove(scrollTop + viewHeight);

    const startVisRow = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
    const endVisRow = Math.min(
      visibleRows.length + offset - 1,
      Math.ceil(bottom / ROW_HEIGHT) + OVERSCAN,
    );

    this.renderSvg(visibleRows, startVisRow, endVisRow, offset);
    this.renderRows(visibleRows, startVisRow, endVisRow, offset);
  }

  private takePath(index: number): SVGPathElement {
    let path = this.pathPool[index];
    if (!path) {
      // Built through the layer itself, so it belongs to the layer's document —
      // a popout window has its own.
      path = this.svgLayer!.createSvg("path");
      path.setAttribute("fill", "none");
      path.setAttribute("stroke-width", "2");
      this.pathPool[index] = path;
    }
    path.removeClass("gs-hidden");
    return path;
  }

  private takeCircle(index: number): SVGCircleElement {
    let circle = this.circlePool[index];
    if (!circle) {
      circle = this.svgLayer!.createSvg("circle");
      this.circlePool[index] = circle;
    }
    circle.removeClass("gs-hidden");
    return circle;
  }

  private renderSvg(visibleRows: number[], startVis: number, endVis: number, offset: number): void {
    if (!this.svgLayer) return;

    const graphWidth = Math.max(GRAPH_COL_MIN_WIDTH, (this.maxColumns + 1) * COL_WIDTH + 20);
    const totalHeight = this.contentHeight(visibleRows.length + offset);
    this.svgLayer.setAttribute("viewBox", `0 0 ${graphWidth} ${totalHeight}`);
    this.svgLayer.setAttribute("width", String(graphWidth));

    // Edges: walk only the buckets overlapping the viewport.
    let pathCount = 0;
    const drawn = new Set<RenderEdge>();
    const firstChunk = Math.floor(Math.max(0, startVis - 5) / EDGE_CHUNK);
    const lastChunk = Math.floor((endVis + 5) / EDGE_CHUNK);

    for (let chunk = firstChunk; chunk <= lastChunk; chunk++) {
      const bucket = this.edgeChunks.get(chunk);
      if (!bucket) continue;
      for (const edge of bucket) {
        if (drawn.has(edge)) continue;
        drawn.add(edge);

        const minVis = Math.min(edge.fromVis, edge.toVis);
        const maxVis = Math.max(edge.fromVis, edge.toVis);
        if (maxVis < startVis - 5 || minVis > endVis + 5) continue;

        const x1 = edge.fromCol * COL_WIDTH + 10;
        const y1 = this.yOf(edge.fromVis) + ROW_HEIGHT / 2;
        const x2 = edge.toCol * COL_WIDTH + 10;
        const y2 = this.yOf(edge.toVis) + ROW_HEIGHT / 2;

        const path = this.takePath(pathCount++);
        if (x1 === x2) {
          path.setAttribute("d", `M${x1},${y1} L${x2},${y2}`);
        } else {
          const cy1 = y1 + Math.min(ROW_HEIGHT * 1.5, Math.abs(y2 - y1) * 0.4);
          const cy2 = y2 - Math.min(ROW_HEIGHT * 1.5, Math.abs(y2 - y1) * 0.4);
          path.setAttribute("d", `M${x1},${y1} C${x1},${cy1} ${x2},${cy2} ${x2},${y2}`);
        }
        path.setAttribute("stroke", COLORS[edge.color % COLORS.length]);
      }
    }
    for (let i = pathCount; i < this.pathPool.length; i++) this.pathPool[i].addClass("gs-hidden");

    // Nodes: index straight into the visible range instead of scanning all rows.
    let circleCount = 0;
    const firstNode = Math.max(offset, startVis - 2);
    const lastNode = Math.min(visibleRows.length + offset - 1, endVis + 2);

    for (let visRow = firstNode; visRow <= lastNode; visRow++) {
      const origIdx = visibleRows[visRow - offset];
      if (origIdx === undefined || origIdx >= this.nodes.length) continue;
      const node = this.nodes[origIdx];
      const color = COLORS[node.color % COLORS.length];
      const isMerge = node.commit.parents.length > 1;

      const circle = this.takeCircle(circleCount++);
      circle.setAttribute("cx", String(node.column * COL_WIDTH + 10));
      circle.setAttribute("cy", String(this.yOf(visRow) + ROW_HEIGHT / 2));
      circle.setAttribute("r", String(isMerge ? NODE_RADIUS + 1 : NODE_RADIUS));
      circle.setAttribute("fill", isMerge ? "var(--background-primary, #1e1e2e)" : color);
      circle.setAttribute("stroke", color);
      circle.setAttribute("stroke-width", isMerge ? "2" : "0");
    }
    for (let i = circleCount; i < this.circlePool.length; i++) {
      this.circlePool[i].addClass("gs-hidden");
    }

    this.renderWorkingChangesNode(startVis);
  }

  /** The dashed working-changes marker lives outside the pool to keep its dash pattern. */
  private renderWorkingChangesNode(startVis: number): void {
    const show = this.hasWorkingChanges && startVis === 0;
    if (!show) {
      this.wcRing?.addClass("gs-hidden");
      this.wcDot?.addClass("gs-hidden");
      return;
    }

    if (!this.wcRing) {
      this.wcRing = this.svgLayer!.createSvg("circle");
      this.wcRing.setAttribute("cx", "10");
      this.wcRing.setAttribute("cy", String(ROW_HEIGHT / 2));
      this.wcRing.setAttribute("r", String(NODE_RADIUS + 2));
      this.wcRing.setAttribute("fill", "none");
      this.wcRing.setAttribute("stroke", "#22c55e");
      this.wcRing.setAttribute("stroke-width", "2");
      this.wcRing.setAttribute("stroke-dasharray", "3 2");

      this.wcDot = this.svgLayer!.createSvg("circle");
      this.wcDot.setAttribute("cx", "10");
      this.wcDot.setAttribute("cy", String(ROW_HEIGHT / 2));
      this.wcDot.setAttribute("r", "2");
      this.wcDot.setAttribute("fill", "#22c55e");
    }
    this.wcRing.removeClass("gs-hidden");
    this.wcDot?.removeClass("gs-hidden");
  }

  /**
   * Mounts only the rows entering the viewport and rebinds the ones whose
   * content actually changed. Rows leaving the viewport go back into a pool,
   * so scrolling allocates no DOM and re-parses no icons.
   */
  private renderRows(
    visibleRows: number[],
    startVis: number,
    endVis: number,
    offset: number,
  ): void {
    if (!this.tableBody) return;

    this.syncWorkingChangesRow(startVis);

    // Rows below `offset` belong to the working changes row, so they must be
    // released when it appears — otherwise a commit row would sit underneath it.
    const firstRow = Math.max(startVis, offset);

    for (const [visRow, handle] of this.mountedRows) {
      if (visRow < firstRow || visRow > endVis) {
        // Leaving the DOM fires no mouseleave, so its tooltip goes here.
        if (this.tooltipAnchor === handle.el) this.cancelCommitTooltip();
        handle.el.remove();
        handle.commit = null;
        handle.key = "";
        this.mountedRows.delete(visRow);
        this.rowPool.push(handle);
      }
    }

    for (let visRow = firstRow; visRow <= endVis; visRow++) {
      const origIdx = visibleRows[visRow - offset];
      if (origIdx === undefined || origIdx >= this.nodes.length) continue;

      const commit = this.nodes[origIdx].commit;
      const selected = commit.hash === this.selectedHash;
      const key = `${this.generation}:${commit.hash}:${selected ? 1 : 0}`;

      let handle = this.mountedRows.get(visRow);
      if (!handle) {
        handle = this.rowPool.pop() ?? this.createRowShell();
        this.mountedRows.set(visRow, handle);
        this.tableBody.appendChild(handle.el);
      }
      handle.visRow = visRow;
      // Recycled rows used to keep the position they were mounted at, which was
      // safe while a visual row always sat at the same y. Opening a card moves
      // everything below it, so the position is written whenever it changed —
      // the comparison keeps the write out of the common case.
      const top = this.yOf(visRow) + "px";
      if (handle.el.style.top !== top) handle.el.style.top = top;
      if (handle.key !== key) {
        // A row rebound to another commit would otherwise keep showing the
        // tooltip of the one it held before.
        if (this.tooltipAnchor === handle.el && handle.commit?.hash !== commit.hash) {
          this.cancelCommitTooltip();
        }
        this.bindRow(handle, commit, selected);
        handle.key = key;
      }
    }
  }

  /** Builds the row skeleton once; listeners read the currently bound commit. */
  private createRowShell(): RowHandle {
    const el = createDiv("gs-graph-row");
    el.style.height = ROW_HEIGHT + "px";

    const refCell = el.createDiv("gs-cell gs-cell-ref");
    el.createDiv("gs-cell gs-cell-graph");
    const msgSpan = el.createDiv("gs-cell gs-cell-msg").createSpan("gs-commit-msg");
    const authorCell = el.createDiv("gs-cell gs-cell-author");
    const filesCell = el.createDiv("gs-cell gs-cell-files");
    const dateCell = el.createDiv("gs-cell gs-cell-date");
    const hashCell = el.createDiv("gs-cell gs-cell-hash");

    const handle: RowHandle = {
      el,
      refCell,
      msgSpan,
      authorCell,
      filesCell,
      dateCell,
      hashCell,
      commit: null,
      key: "",
      visRow: -1,
    };

    el.addEventListener("click", () => {
      if (handle.commit) void this.onRowClick(handle.commit, handle.visRow);
    });
    el.addEventListener("contextmenu", (e) => {
      if (handle.commit) this.showCommitMenu(e, handle.commit);
    });
    el.addEventListener("mouseenter", () => {
      this.cancelCommitTooltip();
      this.tooltipAnchor = el;
      this.tooltipTimeout = window.setTimeout(() => {
        this.tooltipTimeout = null;
        if (handle.commit && el.isConnected) this.showCommitTooltip(handle.commit, el);
      }, 400);
    });
    el.addEventListener("mouseleave", () => this.cancelCommitTooltip());

    return handle;
  }

  private bindRow(handle: RowHandle, commit: CommitInfo, selected: boolean): void {
    handle.commit = commit;
    handle.el.toggleClass("gs-row-selected", selected);

    handle.refCell.empty();
    for (const ref of commit.refs) {
      const pill = handle.refCell.createSpan("gs-ref-pill");
      const icon = pill.createSpan("gs-ref-icon");
      if (ref.type === "head") {
        pill.addClass("gs-ref-head");
        setIcon(icon, "check");
      } else if (ref.type === "remote") {
        pill.addClass("gs-ref-remote");
        setIcon(icon, "cloud");
      } else if (ref.type === "tag") {
        pill.addClass("gs-ref-tag");
        setIcon(icon, "tag");
      } else {
        pill.addClass("gs-ref-branch");
        setIcon(icon, "git-branch");
      }
      pill.createSpan("gs-ref-name").setText(ref.name);
    }

    handle.msgSpan.setText(commit.message);
    handle.authorCell.setText(commit.author);
    handle.dateCell.setText(formatRelativeDate(commit.date));
    handle.hashCell.setText(commit.shortHash);

    handle.filesCell.empty();
    this.renderFileStats(commit, handle.filesCell);
  }

  private syncWorkingChangesRow(startVis: number): void {
    if (!this.tableBody) return;
    const show = this.hasWorkingChanges && startVis === 0;

    if (!show) {
      this.wcRow?.el.remove();
      return;
    }

    if (!this.wcRow) {
      const el = createDiv("gs-graph-row gs-row-wc");
      el.style.height = ROW_HEIGHT + "px";
      el.createDiv("gs-cell gs-cell-ref");
      el.createDiv("gs-cell gs-cell-graph");
      el.createDiv("gs-cell gs-cell-msg").createSpan("gs-wc-label").setText("Working changes");
      el.createDiv("gs-cell gs-cell-author").setText("You");
      const filesCell = el.createDiv("gs-cell gs-cell-files");
      el.createDiv("gs-cell gs-cell-date");
      el.createDiv("gs-cell gs-cell-hash");
      el.addEventListener("click", () => {
        void this.plugin.openSourceControlView();
      });

      this.wcRow = { el, filesCell, key: "" };
    }

    const changed = this.store.changedFiles.length + this.store.untrackedFiles.length;
    const staged = this.store.stagedFiles.length;
    const key = `${staged}/${changed}`;
    if (this.wcRow.key !== key) {
      this.wcRow.filesCell.empty();
      const statsEl = this.wcRow.filesCell.createSpan("gs-file-stats");
      if (staged > 0) statsEl.createSpan("gs-stat-staged").setText(`+${staged}`);
      if (changed > 0)
        statsEl.createSpan("gs-stat-changed").setText(`${staged > 0 ? " / " : ""}${changed}`);
      this.wcRow.key = key;
    }

    if (!this.wcRow.el.isConnected) this.tableBody.appendChild(this.wcRow.el);
  }

  /**
   * Renders the file/changes column. Stats normally arrive with the commit log,
   * so this is synchronous and costs no git process. Only commits git omits
   * from --shortstat fall back to a one-off lookup, cached per hash.
   */
  private renderFileStats(commit: CommitInfo, cell: HTMLElement): void {
    cell.dataset.hash = commit.hash;

    const stats = commit.stats ?? this.statsFallback.get(commit.hash);
    if (stats) {
      this.paintFileStats(stats, cell);
      return;
    }
    if (this.statsFallback.has(commit.hash)) return;

    void this.git
      .showCommitFiles(commit.hash)
      .then((files) => {
        const resolved: CommitStats = {
          filesChanged: files.length,
          additions: files.reduce((s, f) => s + f.additions, 0),
          deletions: files.reduce((s, f) => s + f.deletions, 0),
        };
        this.statsFallback.set(commit.hash, resolved);
        // The row may have scrolled away or been rebound to another commit.
        if (cell.isConnected && cell.dataset.hash === commit.hash) {
          this.paintFileStats(resolved, cell);
        }
      })
      .catch(() => {
        // leave the column empty for commits we cannot stat
      });
  }

  private paintFileStats(stats: CommitStats, cell: HTMLElement): void {
    // No per-row file glyph: the column header already carries one, and in the
    // full-width graph it only repeated itself down every row.
    cell.createSpan("gs-files-count").setText(String(stats.filesChanged));

    const total = stats.additions + stats.deletions;
    if (total > 0) {
      const bar = cell.createDiv("gs-sg-changes-bar");
      const addPct = Math.round((stats.additions / total) * 100);
      bar.createDiv("gs-sg-changes-add").style.width = addPct + "%";
      bar.createDiv("gs-sg-changes-del").style.width = 100 - addPct + "%";
    }
  }

  private async onRowClick(commit: CommitInfo, visRow: number): Promise<void> {
    if (this.selectedHash === commit.hash) {
      this.selectedHash = null;
      this.hidePopup();
      this.renderVisible();
      return;
    }

    this.selectedHash = commit.hash;
    this.expandedVisRow = visRow;
    await this.showPopup(commit);
    void this.plugin.showCommitChangesInSidebar(commit);
  }

  private async showPopup(commit: CommitInfo): Promise<void> {
    if (!this.popupEl || !this.scrollEl) return;
    this.popupEl.empty();
    this.popupEl.removeClass("gs-hidden");

    // Subject first: it is what the row was clicked for. The identifiers come
    // after it, not before.
    const header = this.popupEl.createDiv("gs-popup-header");
    const avatar = header.createDiv("gs-popup-avatar");
    avatar.setText(
      commit.author
        .split(" ")
        .map((w) => w[0] || "")
        .join("")
        .substring(0, 2)
        .toUpperCase(),
    );

    const info = header.createDiv("gs-popup-info");
    info.createDiv("gs-popup-msg").setText(commit.message);

    const authorLine = info.createDiv("gs-popup-author-line");
    authorLine.createSpan("gs-popup-author-name").setText(commit.author);
    authorLine.createSpan("gs-popup-time").setText(formatRelativeDate(commit.date));
    authorLine.createSpan("gs-popup-fulldate").setText(commit.date.toLocaleString());

    const metaLine = info.createDiv("gs-popup-meta");
    metaLine.createSpan("gs-popup-parent-label").setText(commit.shortHash);
    if (commit.parents.length > 0) {
      metaLine
        .createSpan("gs-popup-parent-hash")
        .setText(`← ${commit.parents.map((p) => p.substring(0, 7)).join(", ")}`);
    }

    try {
      const files = await this.git.showCommitFiles(commit.hash);
      const totalAdd = files.reduce((sum, f) => sum + f.additions, 0);
      const totalDel = files.reduce((sum, f) => sum + f.deletions, 0);
      const statsLine = metaLine.createSpan("gs-popup-stats");
      statsLine.setText(`${files.length} file${files.length !== 1 ? "s" : ""} changed`);
      if (totalAdd > 0) statsLine.createSpan("gs-stat-add").setText(`+${totalAdd}`);
      if (totalDel > 0) statsLine.createSpan("gs-stat-del").setText(`-${totalDel}`);
    } catch {
      // The card is still useful without the stats.
    }

    if (commit.body) {
      this.popupEl.createDiv("gs-popup-body").setText(commit.body);
    }

    const actions = this.popupEl.createDiv("gs-popup-actions");
    const copyBtn = actions.createEl("button", { cls: "gs-popup-btn", text: "Copy SHA" });
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void navigator.clipboard.writeText(commit.hash);
      new Notice("SHA copied");
    });
    const filePath = this.pathFilter;
    if (filePath) {
      const openAtBtn = actions.createEl("button", {
        cls: "gs-popup-btn",
        text: "Open file at this commit",
      });
      openAtBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.plugin.openFileAtCommit(filePath, commit.hash);
      });
    }
    const diffBtn = actions.createEl("button", { cls: "gs-popup-btn", text: "View changes" });
    diffBtn.addEventListener(
      "click",
      asVoid(async (e) => {
        e.stopPropagation();
        try {
          const keep = supportedFileFilter(this.app, this.plugin.settings.onlySupportedFileTypes);
          const files = (await this.git.showCommitFiles(commit.hash)).filter((f) => keep(f.path));
          if (files.length > 0) {
            void this.plugin.openDiff(files[0].path, commit.hash);
          }
        } catch {
          new Notice("Could not load changes");
        }
      }),
    );
    const branchBtn = actions.createEl("button", { cls: "gs-popup-btn", text: "Create branch" });
    branchBtn.addEventListener(
      "click",
      asVoid(async (e) => {
        e.stopPropagation();
        await this.createBranchAt(commit);
      }),
    );

    this.placeCard();
  }

  /**
   * Creates a branch at a commit. `createBranch` is `git checkout -b`, so the
   * worktree moves to the new branch as well — the notice says so, since a
   * vault whose notes just changed under a message reading only "created"
   * looks like something went wrong.
   */
  private async createBranchAt(commit: CommitInfo): Promise<void> {
    const name = await promptText(this.app, "New branch name:");
    if (!name) return;
    try {
      await this.git.createBranch(name, commit.hash);
      await this.store.refresh();
      await this.reloadLog();
      new Notice(`Created and switched to branch '${name}'`);
    } catch (err: unknown) {
      new Notice(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Reserves the room the card needs and puts it in the gap. The height has to
   * be measured after the content exists — a commit with a long body is taller
   * than a one-liner — and the estimate is the fallback for the frame before
   * layout has happened.
   */
  private placeCard(): void {
    if (!this.popupEl || this.expandedVisRow === null) return;
    const measured = this.popupEl.offsetHeight;
    this.expandedHeight = (measured > 0 ? measured : CARD_ESTIMATED_HEIGHT) + CARD_GAP;
    this.popupEl.style.top = this.expandedVisRow * ROW_HEIGHT + ROW_HEIGHT + "px";
    this.updateLayout();
    this.renderVisible();
  }

  private hidePopup(): void {
    this.popupEl?.addClass("gs-hidden");
    this.expandedVisRow = null;
    this.expandedHeight = 0;
    this.updateLayout();
  }

  private showCommitMenu(event: MouseEvent, commit: CommitInfo): void {
    const menu = new Menu();
    // In a file's history the commit stands for a version of that file.
    const path = this.pathFilter;
    if (path) {
      menu.addItem((i) =>
        i
          .setTitle("Open file at this commit")
          .setIcon("history")
          .onClick(() => this.plugin.openFileAtCommit(path, commit.hash)),
      );
      menu.addSeparator();
    }
    menu.addItem((i) =>
      i
        .setTitle("Copy SHA")
        .setIcon("copy")
        .onClick(() => {
          void navigator.clipboard.writeText(commit.hash);
          new Notice("SHA copied");
        }),
    );
    menu.addSeparator();
    menu.addItem((i) =>
      i
        .setTitle("Create branch here...")
        .setIcon("git-branch-plus")
        .onClick(() => this.createBranchAt(commit)),
    );
    menu.addItem((i) =>
      i
        .setTitle("Checkout")
        .setIcon("log-in")
        .onClick(async () => {
          try {
            await this.git.checkout(commit.hash);
            await this.store.refresh();
            new Notice("Checked out " + commit.shortHash);
          } catch (e: unknown) {
            new Notice(`Error: ${e instanceof Error ? e.message : String(e)}`);
          }
        }),
    );
    menu.addSeparator();
    menu.addItem((i) =>
      i
        .setTitle("Cherry-pick")
        .setIcon("cherry")
        .onClick(async () => {
          try {
            await this.git.cherryPick(commit.hash);
            await this.store.refresh();
            new Notice("Cherry-picked " + commit.shortHash);
          } catch (e: unknown) {
            new Notice(`Error: ${e instanceof Error ? e.message : String(e)}`);
          }
        }),
    );
    menu.addItem((i) =>
      i
        .setTitle("Revert")
        .setIcon("undo")
        .onClick(async () => {
          const choice = await confirmChoice(
            this.app,
            "Revert commit",
            `Create a new commit that undoes "${commit.message}" (${commit.shortHash})?`,
            [
              { label: "Revert", value: "revert" },
              { label: "Cancel", value: "cancel" },
            ],
          );
          if (choice !== "revert") return;
          try {
            await this.git.revert(commit.hash);
            await this.store.refresh();
            await this.reloadLog();
            new Notice("Reverted " + commit.shortHash);
          } catch (e: unknown) {
            new Notice(`Error: ${e instanceof Error ? e.message : String(e)}`);
          }
        }),
    );
    menu.showAtMouseEvent(event);
  }

  private el(tag: keyof HTMLElementTagNameMap, cls: string, text?: string): HTMLElement {
    const e = createEl(tag);
    e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  private showCommitTooltip(commit: CommitInfo, anchor: HTMLElement): void {
    this.hideCommitTooltip();
    const tip = this.el("div", "gs-sg-tooltip");

    const initials = commit.author
      .split(" ")
      .map((w) => w[0] || "")
      .join("")
      .substring(0, 2)
      .toUpperCase();
    tip.appendChild(this.el("div", "gs-sg-tip-avatar", initials || "?"));

    const body = this.el("div", "gs-sg-tip-body");
    tip.appendChild(body);

    const authorLine = this.el("div", "gs-sg-tip-author-line");
    authorLine.appendChild(this.el("span", "gs-sg-tip-author", commit.author));
    authorLine.appendChild(this.el("span", "gs-sg-tip-date-rel", formatRelativeDate(commit.date)));
    body.appendChild(authorLine);

    const dateStr = commit.date.toLocaleString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    body.appendChild(this.el("div", "gs-sg-tip-date-full", dateStr));

    const shaLine = this.el("div", "gs-sg-tip-sha-line");
    shaLine.appendChild(this.el("span", "gs-sg-tip-sha-icon", "◇"));
    shaLine.appendChild(this.el("span", "gs-sg-tip-sha", commit.shortHash));
    if (commit.parents.length > 0) {
      shaLine.appendChild(
        this.el(
          "span",
          "gs-sg-tip-parents-label",
          ` (${commit.parents.length} parent${commit.parents.length > 1 ? "s" : ""})`,
        ),
      );
    }
    body.appendChild(shaLine);

    body.appendChild(this.el("div", "gs-sg-tip-email", commit.authorEmail));

    const statsPlaceholder = this.el("div", "gs-sg-tip-stats");
    body.appendChild(statsPlaceholder);
    void this.loadTooltipStats(commit, statsPlaceholder);

    const msgEl = this.el("div", "gs-sg-tip-msg", commit.message);
    body.appendChild(msgEl);
    if (commit.body) {
      body.appendChild(this.el("div", "gs-sg-tip-msg-body", commit.body));
    }

    // Into the window the row is in: in a popout, the main window's body is
    // somewhere else entirely.
    anchor.doc.body.appendChild(tip);
    this.tooltipEl = tip;

    const win = anchor.win;
    win.requestAnimationFrame(() => {
      const rect = anchor.getBoundingClientRect();
      const tipRect = tip.getBoundingClientRect();
      let top = rect.top - tipRect.height - 6;
      if (top < 8) top = rect.bottom + 6;
      let left = rect.left + 20;
      if (left + tipRect.width > win.innerWidth - 8) left = win.innerWidth - tipRect.width - 8;
      tip.style.top = top + "px";
      tip.style.left = left + "px";
      tip.addClass("gs-tooltip-visible");
    });
  }

  private async loadTooltipStats(commit: CommitInfo, container: HTMLElement): Promise<void> {
    try {
      let stats = commit.stats ?? this.statsFallback.get(commit.hash);
      if (!stats) {
        const files = await this.git.showCommitFiles(commit.hash);
        stats = {
          filesChanged: files.length,
          additions: files.reduce((s, f) => s + f.additions, 0),
          deletions: files.reduce((s, f) => s + f.deletions, 0),
        };
        this.statsFallback.set(commit.hash, stats);
        if (!this.tooltipEl) return;
      }
      if (stats.filesChanged === 0) return;

      container.appendChild(
        this.el(
          "span",
          "gs-sg-tip-stats-files",
          `${stats.filesChanged} file${stats.filesChanged !== 1 ? "s" : ""} changed`,
        ),
      );
      if (stats.additions > 0)
        container.appendChild(this.el("span", "gs-stat-add", `  ${stats.additions} additions`));
      if (stats.deletions > 0)
        container.appendChild(this.el("span", "gs-stat-del", `  ${stats.deletions} deletions`));
    } catch {
      // ignore
    }
  }

  private hideCommitTooltip(): void {
    if (this.tooltipEl) {
      this.tooltipEl.remove();
      this.tooltipEl = null;
    }
  }

  /** Drops the tooltip that is shown and the one that is about to be. */
  private cancelCommitTooltip(): void {
    if (this.tooltipTimeout !== null) {
      window.clearTimeout(this.tooltipTimeout);
      this.tooltipTimeout = null;
    }
    this.tooltipAnchor = null;
    this.hideCommitTooltip();
  }

  async onClose(): Promise<void> {
    if (this.renderHandle !== null) {
      window.cancelAnimationFrame(this.renderHandle);
      this.renderHandle = null;
    }
    this.cancelCommitTooltip();
    this.mountedRows.clear();
    this.rowPool = [];
    this.wcRow = null;
    this.edgeChunks.clear();
    this.pathPool = [];
    this.circlePool = [];
    this.wcRing = null;
    this.wcDot = null;
    this.statsFallback.clear();
    this.hidePopup();
    this.hideCommitTooltip();
  }
}

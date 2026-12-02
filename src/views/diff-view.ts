import { execFile } from "../utils/node-api";
import { ItemView, WorkspaceLeaf, Notice, setIcon } from "obsidian";
import { DIFF_VIEW_TYPE, FileDiff, DiffHunk, DiffLine } from "../types";
import { GitService } from "../git/git-service";
import type GitHistoryPlugin from "../main";
import { asVoid } from "../utils/async";
import { openCurrentFile, vaultFile } from "../utils/vault-file";
import { pairLines, wordDiff } from "../utils/word-diff";
import type { LinePair, Segment } from "../utils/word-diff";

/**
 * What to say about a diff that has no lines to show. git still reports such a
 * file — a new note that is still empty, a rename, a changed file mode — and
 * rendering it as a diff drew two blank panes marked +0 -0, which read as
 * "no changes" for a file the panel had just listed as new.
 */
export function withoutHunks(fileDiff: FileDiff): string {
  const mode =
    fileDiff.oldMode && fileDiff.newMode
      ? `mode changed from ${fileDiff.oldMode} to ${fileDiff.newMode}`
      : undefined;
  if (fileDiff.oldPath) {
    return `Renamed from ${fileDiff.oldPath}, content unchanged${mode ? `, ${mode}` : ""}`;
  }
  if (fileDiff.change === "added") return "New empty file";
  if (fileDiff.change === "deleted") return "Empty file deleted";
  if (mode) return `File ${mode}`;
  return "No differences found";
}

/**
 * A diff line as the parser may hand it over: `noEol` marks the line that
 * git followed with `\ No newline at end of file`, i.e. the last line of a
 * file that does not end in a newline, on the side the line belongs to.
 */
type PatchLine = DiffLine & { noEol?: boolean };

/**
 * One hunk as a patch `git apply` accepts.
 *
 * The no-newline marker has to come back after the lines that carried it.
 * Without it the patch claims the file ends in a newline, git finds a file
 * that does not, and staging or reverting the last hunk of such a file —
 * every note whose last line was typed without pressing Enter — failed with
 * "patch does not apply".
 */
export function buildHunkPatch(path: string, hunk: DiffHunk): string {
  let patch = `--- a/${path}\n+++ b/${path}\n`;
  patch += `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n`;
  for (const line of hunk.lines as PatchLine[]) {
    const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
    patch += `${sign}${line.content}\n`;
    if (line.noEol) patch += "\\ No newline at end of file\n";
  }
  return patch;
}

type TokenType =
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "function"
  | "type"
  | "property"
  | "punctuation"
  | "operator"
  | "tag"
  | "attribute"
  | "text";

interface Token {
  type: TokenType;
  value: string;
}

const JS_KEYWORDS = new Set([
  "var",
  "let",
  "const",
  "function",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "new",
  "delete",
  "typeof",
  "instanceof",
  "in",
  "of",
  "try",
  "catch",
  "finally",
  "throw",
  "class",
  "extends",
  "super",
  "this",
  "import",
  "export",
  "from",
  "default",
  "async",
  "await",
  "yield",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "static",
  "get",
  "set",
]);

const TS_EXTRAS = new Set([
  "interface",
  "type",
  "enum",
  "namespace",
  "module",
  "declare",
  "abstract",
  "implements",
  "readonly",
  "private",
  "protected",
  "public",
  "as",
  "is",
  "keyof",
  "infer",
  "never",
  "unknown",
  "any",
  "string",
  "number",
  "boolean",
  "object",
  "symbol",
  "bigint",
]);

const CSS_KEYWORDS = new Set([
  "display",
  "flex",
  "grid",
  "none",
  "block",
  "inline",
  "position",
  "relative",
  "absolute",
  "fixed",
  "sticky",
  "top",
  "left",
  "right",
  "bottom",
  "width",
  "height",
  "margin",
  "padding",
  "border",
  "background",
  "color",
  "font",
  "overflow",
  "opacity",
  "z-index",
  "transition",
  "transform",
  "animation",
  "important",
  "auto",
  "inherit",
  "initial",
  "unset",
]);

function tokenizeJS(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const comment = end === -1 ? text.slice(i) : text.slice(i, end);
      tokens.push({ type: "comment", value: comment });
      i += comment.length;
      continue;
    }

    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const comment = end === -1 ? text.slice(i) : text.slice(i, end + 2);
      tokens.push({ type: "comment", value: comment });
      i += comment.length;
      continue;
    }

    if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
      const quote = text[i];
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") j++;
        j++;
      }
      const str = text.slice(i, j + 1);
      tokens.push({ type: "string", value: str });
      i = j + 1;
      continue;
    }

    if (/[0-9]/.test(text[i]) && (i === 0 || !/[a-zA-Z_$]/.test(text[i - 1]))) {
      let j = i;
      while (j < text.length && /[0-9.xXa-fA-F_eEn]/.test(text[j])) j++;
      tokens.push({ type: "number", value: text.slice(i, j) });
      i = j;
      continue;
    }

    if (/[a-zA-Z_$]/.test(text[i])) {
      let j = i;
      while (j < text.length && /[a-zA-Z0-9_$]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (JS_KEYWORDS.has(word) || TS_EXTRAS.has(word)) {
        tokens.push({ type: "keyword", value: word });
      } else if (j < text.length && text[j] === "(") {
        tokens.push({ type: "function", value: word });
      } else if (word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase()) {
        tokens.push({ type: "type", value: word });
      } else {
        tokens.push({ type: "text", value: word });
      }
      i = j;
      continue;
    }

    if (/[{}()[\];,.]/.test(text[i])) {
      tokens.push({ type: "punctuation", value: text[i] });
      i++;
      continue;
    }

    if (/[+\-*/%=<>!&|^~?:]/.test(text[i])) {
      let j = i;
      while (j < text.length && /[+\-*/%=<>!&|^~?:]/.test(text[j])) j++;
      tokens.push({ type: "operator", value: text.slice(i, j) });
      i = j;
      continue;
    }

    tokens.push({ type: "text", value: text[i] });
    i++;
  }

  return tokens;
}

function tokenizeCSS(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const comment = end === -1 ? text.slice(i) : text.slice(i, end + 2);
      tokens.push({ type: "comment", value: comment });
      i += comment.length;
      continue;
    }

    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") j++;
        j++;
      }
      tokens.push({ type: "string", value: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }

    if (/[0-9]/.test(text[i])) {
      let j = i;
      while (j < text.length && /[0-9.%a-zA-Z]/.test(text[j])) j++;
      tokens.push({ type: "number", value: text.slice(i, j) });
      i = j;
      continue;
    }

    if (text[i] === "." || text[i] === "#") {
      let j = i + 1;
      while (j < text.length && /[a-zA-Z0-9_-]/.test(text[j])) j++;
      if (j > i + 1) {
        tokens.push({ type: "tag", value: text.slice(i, j) });
        i = j;
        continue;
      }
    }

    if (/[a-zA-Z_-]/.test(text[i])) {
      let j = i;
      while (j < text.length && /[a-zA-Z0-9_-]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (CSS_KEYWORDS.has(word)) {
        tokens.push({ type: "keyword", value: word });
      } else if (j < text.length && text[j] === "(") {
        tokens.push({ type: "function", value: word });
      } else {
        tokens.push({ type: "property", value: word });
      }
      i = j;
      continue;
    }

    if (/[{}();:,]/.test(text[i])) {
      tokens.push({ type: "punctuation", value: text[i] });
      i++;
      continue;
    }

    tokens.push({ type: "text", value: text[i] });
    i++;
  }

  return tokens;
}

function tokenizeJSON(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") j++;
        j++;
      }
      const str = text.slice(i, j + 1);
      if (j + 1 < text.length && /\s*:/.test(text.slice(j + 1, j + 3))) {
        tokens.push({ type: "property", value: str });
      } else {
        tokens.push({ type: "string", value: str });
      }
      i = j + 1;
      continue;
    }

    if (/[0-9-]/.test(text[i]) && (i === 0 || !/[a-zA-Z]/.test(text[i - 1]))) {
      let j = i;
      if (text[j] === "-") j++;
      while (j < text.length && /[0-9.eE+-]/.test(text[j])) j++;
      tokens.push({ type: "number", value: text.slice(i, j) });
      i = j;
      continue;
    }

    if (
      text.slice(i, i + 4) === "true" ||
      text.slice(i, i + 5) === "false" ||
      text.slice(i, i + 4) === "null"
    ) {
      const word = text.slice(i, i + (text[i] === "f" ? 5 : 4));
      tokens.push({ type: "keyword", value: word });
      i += word.length;
      continue;
    }

    if (/[{}[\]:,]/.test(text[i])) {
      tokens.push({ type: "punctuation", value: text[i] });
      i++;
      continue;
    }

    tokens.push({ type: "text", value: text[i] });
    i++;
  }

  return tokens;
}

function tokenizeMarkdown(text: string): Token[] {
  const tokens: Token[] = [];

  if (/^#{1,6}\s/.test(text)) {
    const match = text.match(/^(#{1,6}\s)/);
    if (match) {
      tokens.push({ type: "keyword", value: match[1] });
      tokens.push({ type: "type", value: text.slice(match[1].length) });
      return tokens;
    }
  }

  if (/^>\s/.test(text)) {
    tokens.push({ type: "comment", value: text });
    return tokens;
  }

  if (/^[-*+]\s|^\d+\.\s/.test(text)) {
    const match = text.match(/^([-*+]\s|\d+\.\s)/);
    if (match) {
      tokens.push({ type: "keyword", value: match[1] });
      tokens.push({ type: "text", value: text.slice(match[1].length) });
      return tokens;
    }
  }

  tokens.push({ type: "text", value: text });
  return tokens;
}

function tokenizePlain(text: string): Token[] {
  return [{ type: "text", value: text }];
}

function getTokenizer(filePath: string): (text: string) => Token[] {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return tokenizeJS;
    case "css":
    case "scss":
    case "less":
      return tokenizeCSS;
    case "json":
    case "jsonc":
    case "json5":
      return tokenizeJSON;
    case "md":
    case "markdown":
      return tokenizeMarkdown;
    default:
      return tokenizePlain;
  }
}

const TOKEN_COLORS: Record<TokenType, string> = {
  keyword: "#569cd6",
  string: "#ce9178",
  comment: "#6a9955",
  number: "#b5cea8",
  function: "#dcdcaa",
  type: "#4ec9b0",
  property: "#9cdcfe",
  punctuation: "#d4d4d4",
  operator: "#d4d4d4",
  tag: "#d7ba7d",
  attribute: "#92c5f7",
  text: "#d4d4d4",
};

/**
 * What a diff on screen compares: the worktree against the index, the index
 * against HEAD, a file git does not track yet, or a commit against its parent.
 */
type DiffSide = "worktree" | "index" | "untracked" | "commit";

export class DiffView extends ItemView {
  private plugin: GitHistoryPlugin;
  private git: GitService;
  private filePath = "";
  private ref: string | null = null;
  /** Show the index against HEAD instead of the worktree against the index. */
  private staged = false;
  private untracked = false;
  /** Old path of an uncommitted rename; the diff needs it to show a rename. */
  private renamedFrom: string | undefined;
  private mode: "side-by-side" | "inline" = "side-by-side";
  private diffContainer: HTMLElement | null = null;
  private breadcrumbEl: HTMLElement | null = null;
  private openFileBtn: HTMLElement | null = null;
  private minimapCanvas: HTMLCanvasElement | null = null;
  private minimapViewport: HTMLElement | null = null;
  private minimapWrap: HTMLElement | null = null;
  private codeScrollEl: HTMLElement | null = null;
  private allLines: DiffLine[] = [];
  private tokenize: (text: string) => Token[] = tokenizePlain;
  /** Bumped per load; an older load that finishes late draws nothing. */
  private loadGeneration = 0;
  /** What the diff on screen compares; decides which hunk actions apply. */
  private shownSide: DiffSide = "worktree";

  constructor(leaf: WorkspaceLeaf, plugin: GitHistoryPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.git = plugin.git;
    this.mode = plugin.settings.diffViewMode;
  }

  getViewType(): string {
    return DIFF_VIEW_TYPE;
  }
  getDisplayText(): string {
    return this.filePath ? `Diff: ${this.filePath}` : "Diff";
  }
  getIcon(): string {
    return "file-diff";
  }

  setFile(
    path: string,
    ref?: string,
    staged = false,
    untracked = false,
    renamedFrom?: string,
  ): void {
    this.filePath = path;
    this.ref = ref ?? null;
    this.staged = staged;
    this.untracked = untracked;
    this.renamedFrom = renamedFrom;
    this.tokenize = getTokenizer(path);
    (this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
    // The toolbar is built in onOpen(), which runs before the leaf is told
    // which file it is showing — without this it kept saying "No file
    // selected" over a diff that was right there on screen.
    this.renderBreadcrumb();
    if (this.diffContainer) void this.loadDiff();
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("git-history-diff-view");

    const toolbar = contentEl.createDiv("git-diff-toolbar");
    this.buildToolbar(toolbar);

    const body = contentEl.createDiv("git-diff-body");
    this.diffContainer = body.createDiv("git-diff-container");

    this.minimapWrap = body.createDiv("git-diff-minimap");
    this.minimapCanvas = this.minimapWrap.createEl("canvas", { cls: "git-diff-minimap-canvas" });
    this.minimapViewport = this.minimapWrap.createDiv("git-diff-minimap-viewport");

    this.setupMinimapInteraction();

    if (this.filePath) {
      this.tokenize = getTokenizer(this.filePath);
      await this.loadDiff();
    }
  }

  private buildToolbar(el: HTMLElement): void {
    const left = el.createDiv("git-diff-toolbar-left");

    this.breadcrumbEl = left.createDiv("git-diff-breadcrumb");

    // Next to the path it belongs to, because that is what it opens. The diff
    // answers "what changed"; this answers "let me read the note", which is
    // where reading a diff usually leads, and it was the one thing this view
    // could not do without going back to the panel it was opened from.
    const openBtn = left.createEl("button", { cls: "git-diff-open-btn" });
    setIcon(openBtn.createSpan("git-diff-open-btn-icon"), "file");
    openBtn.createSpan("git-diff-open-btn-label").setText("Open current file");
    openBtn.setAttribute("aria-label", "Open current file");
    openBtn.addEventListener(
      "click",
      asVoid(() => openCurrentFile(this.app, this.filePath)),
    );
    this.openFileBtn = openBtn;

    this.renderBreadcrumb();

    const right = el.createDiv("git-diff-toolbar-right");

    const syncEl = right.createSpan("git-diff-sync");
    syncEl.createSpan("git-diff-sync-label").setText("Sync:");
    syncEl.createSpan("git-diff-sync-stat git-diff-sync-up").setText("↑ 0");
    syncEl.createSpan("git-diff-sync-stat git-diff-sync-down").setText("↓ 0");

    const sxsBtn = right.createEl("button", { cls: "git-diff-mode-btn", text: "Side-by-side" });
    const inlineBtn = right.createEl("button", { cls: "git-diff-mode-btn", text: "Inline" });

    const updateMode = (): void => {
      sxsBtn.toggleClass("git-diff-mode-active", this.mode === "side-by-side");
      inlineBtn.toggleClass("git-diff-mode-active", this.mode === "inline");
    };
    updateMode();

    sxsBtn.addEventListener("click", () => {
      this.mode = "side-by-side";
      updateMode();
      void this.loadDiff();
    });
    inlineBtn.addEventListener("click", () => {
      this.mode = "inline";
      updateMode();
      void this.loadDiff();
    });
  }

  /**
   * Paints the path into the toolbar. Whether the vault still holds the file is
   * left to the click, the way the file rows in the panel do it — a button that
   * comes and goes as the diff is reloaded is harder to aim at than one that is
   * always in the same place.
   */
  private renderBreadcrumb(): void {
    const breadcrumb = this.breadcrumbEl;
    if (!breadcrumb) return;
    breadcrumb.empty();

    // Offered only where there is something to open. The panel keeps its button
    // in place on every row so it does not move around under the pointer; here
    // there is one button and one file, and a button that cannot work — a file
    // the diff deleted, a config file the vault does not index — is worse than
    // no button at all. That was the "does not exist in this vault" the button
    // answered with when it was always shown.
    const openable = Boolean(this.filePath) && vaultFile(this.app, this.filePath) !== null;
    this.openFileBtn?.toggleClass("gs-hidden", !openable);

    const parts = this.filePath ? this.filePath.split("/") : ["No file selected"];
    parts.forEach((part, idx) => {
      if (idx > 0) {
        breadcrumb.createSpan("git-diff-breadcrumb-sep").setText("›");
      }
      breadcrumb
        .createSpan(
          idx === parts.length - 1 ? "git-diff-breadcrumb-file" : "git-diff-breadcrumb-dir",
        )
        .setText(part);
    });
  }

  /**
   * The raw diff of whatever the view is currently pointed at, and which side
   * it turned out to be. A file opened from the Changes section whose changes
   * are all staged falls back to the staged diff, and the hunk buttons have to
   * act on what is shown, not on what was asked for.
   */
  private async fetchRawDiff(): Promise<{ raw: string; side: DiffSide }> {
    if (this.ref) {
      return {
        raw: await this.git.diffCommitAgainstParent(this.ref, this.filePath),
        side: "commit",
      };
    }
    // Giving git a path the side does not have is harmless for a diff, so
    // both halves can be asked with the same paths.
    const paths = this.renamedFrom ? [this.filePath, this.renamedFrom] : [this.filePath];
    const raw = await this.git.diff(paths, this.staged);
    if (raw) return { raw, side: this.staged ? "index" : "worktree" };
    if (!this.staged) {
      const staged = await this.git.diff(paths, true);
      if (staged) return { raw: staged, side: "index" };
    }
    if (this.untracked) {
      return { raw: await this.git.diffUntracked(this.filePath), side: "untracked" };
    }
    return { raw: "", side: this.staged ? "index" : "worktree" };
  }

  /**
   * Loads and draws the diff.
   *
   * Several loads can overlap — a layout switch, a staged hunk, another file
   * arriving while the first is still loading. Each used to clear the
   * container before its await and append after it, so two of them drew the
   * diff twice. Now each load carries a generation, the container is cleared
   * only after the await, and a load that is no longer the latest draws
   * nothing.
   */
  private async loadDiff(): Promise<void> {
    if (!this.diffContainer) return;
    const generation = ++this.loadGeneration;

    let diffs: FileDiff[] = [];
    let side: DiffSide = "commit";
    let failure: string | null = null;
    try {
      const fetched = await this.fetchRawDiff();
      side = fetched.side;
      if (fetched.raw) diffs = await this.git.parseDiff(fetched.raw);
    } catch (e: unknown) {
      failure = e instanceof Error ? e.message : String(e);
    }

    const container = this.diffContainer;
    if (generation !== this.loadGeneration || !container) return;
    this.shownSide = side;
    container.empty();
    this.allLines = [];

    if (failure !== null) {
      container.createDiv("git-diff-error").setText(`Error loading diff: ${failure}`);
      return;
    }

    try {
      if (diffs.length === 0) {
        container.createDiv("git-diff-empty").setText("No differences found");
        this.clearMinimap();
        return;
      }

      for (const fileDiff of diffs) {
        if (fileDiff.binary) {
          container.createDiv("git-diff-binary").setText("Binary file changed");
          continue;
        }
        if (fileDiff.hunks.length === 0) {
          container.createDiv("git-diff-empty").setText(withoutHunks(fileDiff));
          continue;
        }

        for (const hunk of fileDiff.hunks) {
          this.allLines.push(...hunk.lines);
        }

        if (this.mode === "side-by-side") {
          this.renderSideBySide(fileDiff);
        } else {
          this.renderInline(fileDiff);
        }
      }

      this.updateSyncStats(diffs);
      window.requestAnimationFrame(() => this.renderMinimap());
    } catch (e: unknown) {
      container
        .createDiv("git-diff-error")
        .setText(`Error loading diff: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private updateSyncStats(diffs: FileDiff[]): void {
    let totalAdd = 0,
      totalDel = 0;
    for (const d of diffs) {
      totalAdd += d.additions;
      totalDel += d.deletions;
    }
    const upEl = this.contentEl.querySelector(".git-diff-sync-up");
    const downEl = this.contentEl.querySelector(".git-diff-sync-down");
    if (upEl) upEl.textContent = `↑ ${totalAdd}`;
    if (downEl) downEl.textContent = `↓ ${totalDel}`;
  }

  private highlightContent(container: HTMLElement, text: string): void {
    const tokens = this.tokenize(text);
    for (const token of tokens) {
      const span = createSpan();
      span.style.color = TOKEN_COLORS[token.type];
      span.textContent = token.value;
      container.appendChild(span);
    }
  }

  private renderSideBySide(fileDiff: FileDiff): void {
    if (!this.diffContainer) return;

    const wrapper = this.diffContainer.createDiv("git-diff-sbs");
    const leftPane = wrapper.createDiv("git-diff-pane git-diff-left");
    const rightPane = wrapper.createDiv("git-diff-pane git-diff-right");

    const leftHeader = leftPane.createDiv("git-diff-pane-header");
    leftHeader.setText(fileDiff.oldPath || fileDiff.path);
    const rightHeader = rightPane.createDiv("git-diff-pane-header");
    const rhPath = rightHeader.createSpan();
    rhPath.setText(fileDiff.path);
    const statsEl = rightHeader.createSpan("git-diff-stats");
    statsEl.createSpan("git-stat-add").setText(`+${fileDiff.additions}`);
    statsEl.createSpan("git-stat-del").setText(` -${fileDiff.deletions}`);

    const leftCode = leftPane.createDiv("git-diff-code");
    const rightCode = rightPane.createDiv("git-diff-code");
    this.codeScrollEl = leftCode;

    const allPaired: LinePair[] = [];

    for (const hunk of fileDiff.hunks) {
      const leftHunkHeader = leftCode.createDiv("git-diff-hunk-header");
      leftHunkHeader.setText(
        hunk.header ||
          `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      );
      const rightHunkHeader = rightCode.createDiv("git-diff-hunk-header");
      rightHunkHeader.setText(
        hunk.header ||
          `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      );

      this.addHunkActions(rightHunkHeader, fileDiff.path, hunk, true);

      allPaired.push(...pairLines(hunk.lines));
    }

    const CHUNK = 500;
    const renderChunk = (start: number): void => {
      const end = Math.min(start + CHUNK, allPaired.length);
      for (let i = start; i < end; i++) {
        const pair = allPaired[i];
        const leftLine = leftCode.createDiv(
          `git-diff-line ${pair.type === "modify" || pair.type === "del" ? "git-diff-del" : pair.type === "add" ? "git-diff-empty" : "git-diff-context"}`,
        );
        const rightLine = rightCode.createDiv(
          `git-diff-line ${pair.type === "modify" || pair.type === "add" ? "git-diff-add" : pair.type === "del" ? "git-diff-empty" : "git-diff-context"}`,
        );

        const leftNo = leftLine.createSpan("git-diff-linenum");
        leftNo.setText(pair.left ? String(pair.left.oldLineNo ?? "") : "");
        const rightNo = rightLine.createSpan("git-diff-linenum");
        rightNo.setText(pair.right ? String(pair.right.newLineNo ?? "") : "");

        const leftSign = leftLine.createSpan("git-diff-sign");
        leftSign.setText(pair.left?.type === "del" ? "−" : pair.left?.type === "add" ? "+" : " ");
        const rightSign = rightLine.createSpan("git-diff-sign");
        rightSign.setText(
          pair.right?.type === "add" ? "+" : pair.right?.type === "del" ? "−" : " ",
        );

        const leftContent = leftLine.createSpan("git-diff-content");
        const rightContent = rightLine.createSpan("git-diff-content");

        const words =
          pair.type === "modify" && pair.left && pair.right
            ? wordDiff(pair.left.content, pair.right.content)
            : null;
        if (words) {
          this.renderSegments(leftContent, words.old, "git-diff-char-del");
          this.renderSegments(rightContent, words.new, "git-diff-char-add");
        } else {
          if (pair.left) this.highlightContent(leftContent, pair.left.content);
          if (pair.right) this.highlightContent(rightContent, pair.right.content);
        }
      }
      if (end < allPaired.length) {
        window.requestAnimationFrame(() => renderChunk(end));
      }
    };
    if (allPaired.length > 0) {
      renderChunk(0);
    }

    leftCode.addEventListener("scroll", () => {
      rightCode.scrollTop = leftCode.scrollTop;
      rightCode.scrollLeft = leftCode.scrollLeft;
      this.updateMinimapViewport();
    });
    rightCode.addEventListener("scroll", () => {
      leftCode.scrollTop = rightCode.scrollTop;
      leftCode.scrollLeft = rightCode.scrollLeft;
      this.updateMinimapViewport();
    });
  }

  /**
   * The buttons on a hunk header, matching the side on screen: a worktree
   * hunk can be staged or reverted, a staged hunk unstaged. A commit's diff
   * and a new file's have nothing a hunk could be applied to.
   */
  private addHunkActions(
    header: HTMLElement,
    path: string,
    hunk: DiffHunk,
    withRevert: boolean,
  ): void {
    const side = this.shownSide;
    if (side !== "worktree" && side !== "index") return;
    const actions = header.createDiv("git-diff-hunk-actions");
    const button = (text: string, run: () => Promise<void>): void => {
      const btn = actions.createEl("button", { cls: "git-diff-hunk-btn", text });
      btn.addEventListener("click", () => {
        void run();
      });
    };
    if (side === "index") {
      button(withRevert ? "Unstage hunk" : "Unstage", () => this.unstageHunk(path, hunk));
      return;
    }
    button(withRevert ? "Stage hunk" : "Stage", () => this.stageHunk(path, hunk));
    if (withRevert) button("Revert", () => this.revertHunk(path, hunk));
  }

  private renderInline(fileDiff: FileDiff): void {
    if (!this.diffContainer) return;

    const wrapper = this.diffContainer.createDiv("git-diff-inline");
    const header = wrapper.createDiv("git-diff-pane-header");
    header.createSpan().setText(fileDiff.path);

    const stats = header.createSpan("git-diff-stats");
    stats.createSpan("git-stat-add").setText(`+${fileDiff.additions}`);
    stats.createSpan("git-stat-del").setText(` -${fileDiff.deletions}`);

    const code = wrapper.createDiv("git-diff-code");
    this.codeScrollEl = code;

    const allLines: DiffLine[] = [];
    // A removed line and the added line that replaced it are listed apart here,
    // but paired the same way the side-by-side view pairs them, so the words
    // that changed are marked in both views. Worked out when the first of the
    // two is rendered and kept for the second.
    const partner = new Map<DiffLine, LinePair>();
    const wordsOf = new Map<LinePair, Segment[][] | null>();

    for (const hunk of fileDiff.hunks) {
      const hunkHeader = code.createDiv("git-diff-hunk-header");
      hunkHeader.setText(
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.header}`,
      );

      this.addHunkActions(hunkHeader, fileDiff.path, hunk, false);

      allLines.push(...hunk.lines);
      for (const pair of pairLines(hunk.lines)) {
        if (pair.type !== "modify" || !pair.left || !pair.right) continue;
        partner.set(pair.left, pair);
        partner.set(pair.right, pair);
      }
    }

    const segmentsFor = (line: DiffLine): Segment[] | null => {
      const pair = partner.get(line);
      if (!pair?.left || !pair.right) return null;
      if (!wordsOf.has(pair)) {
        const words = wordDiff(pair.left.content, pair.right.content);
        wordsOf.set(pair, words ? [words.old, words.new] : null);
      }
      const words = wordsOf.get(pair);
      return words ? words[line === pair.left ? 0 : 1] : null;
    };

    const CHUNK = 500;
    const renderChunk = (start: number): void => {
      const end = Math.min(start + CHUNK, allLines.length);
      for (let i = start; i < end; i++) {
        const line = allLines[i];
        const cls =
          line.type === "add"
            ? "git-diff-add"
            : line.type === "del"
              ? "git-diff-del"
              : "git-diff-context";
        const lineEl = code.createDiv(`git-diff-line ${cls}`);
        const lineNo = lineEl.createSpan("git-diff-linenum");

        if (line.type === "del") {
          lineNo.setText(String(line.oldLineNo ?? ""));
        } else if (line.type === "add") {
          lineNo.setText(String(line.newLineNo ?? ""));
        } else {
          lineNo.setText(String(line.oldLineNo ?? ""));
        }

        const sign = lineEl.createSpan("git-diff-sign");
        sign.setText(line.type === "add" ? "+" : line.type === "del" ? "−" : " ");

        const content = lineEl.createSpan("git-diff-content");
        const segments = segmentsFor(line);
        if (segments) {
          this.renderSegments(
            content,
            segments,
            line.type === "del" ? "git-diff-char-del" : "git-diff-char-add",
          );
        } else {
          this.highlightContent(content, line.content);
        }
      }
      if (end < allLines.length) {
        window.requestAnimationFrame(() => renderChunk(end));
      }
    };
    if (allLines.length > 0) {
      renderChunk(0);
    }

    code.addEventListener("scroll", () => this.updateMinimapViewport());
  }

  /**
   * A changed line with the words that changed marked, each stretch still
   * coloured as code.
   */
  private renderSegments(container: HTMLElement, segments: Segment[], markCls: string): void {
    for (const seg of segments) {
      this.highlightContent(seg.changed ? container.createSpan(markCls) : container, seg.value);
    }
  }

  private renderMinimap(): void {
    const canvas = this.minimapCanvas;
    const wrap = this.minimapWrap;
    if (!canvas || !wrap || this.allLines.length === 0) {
      this.clearMinimap();
      return;
    }

    wrap.removeClass("gs-hidden");
    const height = wrap.clientHeight || 400;
    const width = 80;
    const dpr = window.devicePixelRatio || 1;

    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    ctx.fillStyle = "#1e1e1e";
    ctx.fillRect(0, 0, width, height);

    const lineH = Math.min(3, Math.max(1.2, height / this.allLines.length));
    const visibleLines = Math.floor(height / lineH);
    const totalLines = this.allLines.length;

    for (let i = 0; i < Math.min(totalLines, visibleLines); i++) {
      const line = this.allLines[i];
      const y = i * lineH;

      if (line.type === "add") {
        ctx.fillStyle = "rgba(35, 134, 54, 0.5)";
        ctx.fillRect(0, y, width, lineH);
        ctx.fillStyle = "rgba(35, 134, 54, 0.9)";
        ctx.fillRect(width - 3, y, 3, lineH);
      } else if (line.type === "del") {
        ctx.fillStyle = "rgba(248, 81, 73, 0.4)";
        ctx.fillRect(0, y, width, lineH);
        ctx.fillStyle = "rgba(248, 81, 73, 0.9)";
        ctx.fillRect(width - 3, y, 3, lineH);
      }

      const content = line.content || "";
      const indent = content.match(/^(\s*)/)?.[1]?.length ?? 0;
      const textLen = content.trimEnd().length - indent;

      if (textLen > 0) {
        const x = 4 + Math.min(indent, 20) * 0.8;
        const w = Math.min(textLen * 0.6, width - x - 6);
        ctx.fillStyle =
          line.type === "add"
            ? "rgba(100, 200, 120, 0.35)"
            : line.type === "del"
              ? "rgba(220, 100, 100, 0.35)"
              : "rgba(180, 180, 180, 0.15)";
        ctx.fillRect(x, y + lineH * 0.15, Math.max(w, 3), lineH * 0.7);
      }
    }

    this.updateMinimapViewport();
  }

  private updateMinimapViewport(): void {
    const viewport = this.minimapViewport;
    const scrollEl = this.codeScrollEl;
    const wrap = this.minimapWrap;
    if (!viewport || !scrollEl || !wrap) return;

    const wrapH = wrap.clientHeight || 1;
    const scrollH = scrollEl.scrollHeight || 1;
    const clientH = scrollEl.clientHeight || 1;
    const scrollTop = scrollEl.scrollTop;

    const vpTop = (scrollTop / scrollH) * wrapH;
    const vpHeight = Math.max(20, (clientH / scrollH) * wrapH);

    viewport.style.top = vpTop + "px";
    viewport.style.height = vpHeight + "px";
  }

  private clearMinimap(): void {
    this.minimapWrap?.addClass("gs-hidden");
  }

  private setupMinimapInteraction(): void {
    const wrap = this.minimapWrap;
    if (!wrap) return;

    let dragging = false;

    const jumpToPosition = (clientY: number): void => {
      const scrollEl = this.codeScrollEl;
      if (!scrollEl) return;
      const rect = wrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      scrollEl.scrollTop = ratio * (scrollEl.scrollHeight - scrollEl.clientHeight);
    };

    wrap.addEventListener("mousedown", (e: MouseEvent) => {
      dragging = true;
      jumpToPosition(e.clientY);
      e.preventDefault();
    });

    // On the document the view lives in — a popout window has its own — and
    // registered with the view, so closing it removes them. Added straight to
    // the global document they outlived every diff view ever opened, and a
    // drag in a popout never reached them.
    const doc = wrap.doc;
    this.registerDomEvent(doc, "mousemove", (e: MouseEvent) => {
      if (!dragging) return;
      jumpToPosition(e.clientY);
      e.preventDefault();
    });

    this.registerDomEvent(doc, "mouseup", () => {
      dragging = false;
    });
  }

  private stageHunk(path: string, hunk: DiffHunk): Promise<void> {
    return this.applyHunk(path, hunk, ["--cached"], "Hunk staged", "Stage hunk");
  }

  /** Takes a staged hunk back out of the index; the worktree keeps it. */
  private unstageHunk(path: string, hunk: DiffHunk): Promise<void> {
    return this.applyHunk(path, hunk, ["--cached", "-R"], "Hunk unstaged", "Unstage hunk");
  }

  private revertHunk(path: string, hunk: DiffHunk): Promise<void> {
    return this.applyHunk(path, hunk, ["-R"], "Hunk reverted", "Revert hunk");
  }

  private async applyHunk(
    path: string,
    hunk: DiffHunk,
    args: string[],
    done: string,
    action: string,
  ): Promise<void> {
    try {
      const patch = this.buildPatch(path, hunk);
      const repoRoot = await this.git.getRepoRoot();
      await new Promise<void>((resolve, reject) => {
        const proc = execFile("git", ["apply", ...args, "-"], { cwd: repoRoot }, (err) => {
          if (err) reject(err instanceof Error ? err : new Error("git apply failed"));
          else resolve();
        });
        proc.stdin?.write(patch);
        proc.stdin?.end();
      });
      await this.plugin.store.refresh();
      new Notice(done);
      await this.loadDiff();
    } catch (e: unknown) {
      new Notice(`${action} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private buildPatch(path: string, hunk: DiffHunk): string {
    return buildHunkPatch(path, hunk);
  }

  async onClose(): Promise<void> {
    this.breadcrumbEl = null;
    this.openFileBtn = null;
    this.minimapCanvas = null;
    this.minimapViewport = null;
    this.minimapWrap = null;
    this.codeScrollEl = null;
  }
}

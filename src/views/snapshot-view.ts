import {
  Component,
  ItemView,
  MarkdownRenderer,
  setIcon,
  type ViewStateResult,
  type WorkspaceLeaf,
} from "obsidian";
import { SNAPSHOT_VIEW_TYPE } from "../types";
import type GitHistoryPlugin from "../main";

interface SnapshotState {
  path: string;
  ref: string;
}

/**
 * A file as it was at one commit, read-only, in its own tab.
 *
 * The other ways to look at an old version either show only what changed
 * (the diff) or overwrite the note ("Restore this file"). This one reads the
 * blob with `git show <commit>:<path>` and leaves the working copy alone.
 * Markdown is rendered the way Obsidian renders a note, with a switch to the
 * raw text; other text files are shown as text.
 *
 * Links and embeds resolve against the vault as it is now — an image that
 * changed since is shown in its current version. The header says which
 * commit this is so that is never mistaken for the live note.
 */
export class SnapshotView extends ItemView {
  private path = "";
  private ref = "";
  private raw = false;
  private bodyEl: HTMLElement | null = null;
  private headerEl: HTMLElement | null = null;
  /** Bumped per load, so a slow answer for an older commit is dropped. */
  private generation = 0;
  /** Owns what the Markdown renderer adds, so a re-render drops the last one. */
  private rendered: Component | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: GitHistoryPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return SNAPSHOT_VIEW_TYPE;
  }

  getDisplayText(): string {
    if (!this.path) return "File at commit";
    const name = this.path.split("/").pop() ?? this.path;
    return `${name} @ ${this.ref.substring(0, 7)}`;
  }

  getIcon(): string {
    return "history";
  }

  getState(): Record<string, unknown> {
    return { path: this.path, ref: this.ref };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const s = state as Partial<SnapshotState> | null;
    if (s?.path && s.ref) {
      this.path = s.path;
      this.ref = s.ref;
      (this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
      await this.loadSnapshot();
    }
    await super.setState(state, result);
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("gs-snapshot-view");
    this.headerEl = this.contentEl.createDiv("gs-snapshot-header");
    this.bodyEl = this.contentEl.createDiv("gs-snapshot-body");
    if (this.path) await this.loadSnapshot();
  }

  private async loadSnapshot(): Promise<void> {
    const header = this.headerEl;
    const body = this.bodyEl;
    if (!header || !body) return;
    const gen = ++this.generation;
    const git = this.plugin.git;

    const [file, summary] = await Promise.all([
      git.fileAtCommit(this.ref, this.path),
      git.commitSummary(this.ref).catch(() => null),
    ]);
    if (gen !== this.generation) return;

    header.empty();
    body.empty();
    if (this.rendered) this.removeChild(this.rendered);
    this.rendered = null;

    const title = header.createDiv("gs-snapshot-title");
    const icon = title.createSpan("gs-snapshot-icon");
    setIcon(icon, "history");
    title.createSpan({ cls: "gs-snapshot-path", text: this.path });
    title.createSpan({ cls: "gs-snapshot-readonly", text: "Read-only" });

    const meta = header.createDiv("gs-snapshot-meta");
    if (summary) {
      meta.createSpan({ cls: "gs-snapshot-hash", text: summary.shortHash });
      meta.createSpan({ cls: "gs-snapshot-subject", text: summary.subject });
      meta.createSpan({
        cls: "gs-snapshot-author",
        text: `${summary.author} · ${summary.date.toLocaleString()}`,
      });
    }

    // Small icons on the right of the title line, labels in the tooltips.
    const actions = title.createDiv("gs-snapshot-actions");
    const button = (icon: string, label: string, onClick: () => void): void => {
      const btn = actions.createEl("button", { cls: "gs-action-btn" });
      setIcon(btn, icon);
      btn.setAttribute("aria-label", label);
      btn.addEventListener("click", onClick);
    };
    const isMarkdown = /\.md$/i.test(this.path);
    if (file && !file.binary && isMarkdown) {
      button(this.raw ? "eye" : "code", this.raw ? "Show rendered" : "Show raw", () => {
        this.raw = !this.raw;
        void this.loadSnapshot();
      });
    }
    button("file-diff", "Changes in this commit", () => {
      void this.plugin.openDiff(this.path, this.ref);
    });
    button("file", "Open current version", () => {
      void this.app.workspace.openLinkText(this.path, "", "tab");
    });

    if (!file) {
      body.createDiv({
        cls: "gs-snapshot-empty",
        text: "This file did not exist under this name at this commit.",
      });
      return;
    }
    if (file.beforeDeletion) {
      body.createDiv({
        cls: "gs-snapshot-note",
        text: "This commit deleted the file. Shown is the version just before it.",
      });
    }
    if (file.binary) {
      body.createDiv({
        cls: "gs-snapshot-empty",
        text: "This is a binary file and cannot be shown as text.",
      });
      return;
    }

    if (isMarkdown && !this.raw) {
      const rendered = body.createDiv("gs-snapshot-markdown markdown-rendered");
      this.rendered = this.addChild(new Component());
      await MarkdownRenderer.render(this.app, file.content, rendered, this.path, this.rendered);
    } else {
      body.createEl("pre", { cls: "gs-snapshot-raw" }).createEl("code", { text: file.content });
    }
  }
}

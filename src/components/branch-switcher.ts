import {
  App,
  Notice,
  SuggestModal,
  prepareFuzzySearch,
  renderMatches,
  setIcon,
  type SearchMatches,
} from "obsidian";
import type { BranchInfo } from "../types";
import {
  branchNameProblem,
  groupOf,
  relativeAge,
  suggestBranchName,
  type BranchEntry,
  type BranchGroup,
} from "../utils/branch-list";

/** What picking an entry does; the plugin supplies the git side. */
export interface BranchSwitcherActions {
  switchTo(branch: BranchInfo): Promise<void>;
  create(name: string, from?: string): Promise<void>;
  /** Asks for a new branch's name, then creates it from `from` (or HEAD). */
  promptAndCreate(from?: string): Promise<void>;
  /** Lets the user pick the branch a new one starts from. */
  pickBase(): void;
}

const GROUP_LABEL: Record<BranchGroup, string> = {
  actions: "",
  local: "Local branches",
  remote: "Remote branches",
};

/**
 * A quick pick for branches, opened from the branch name in the status bar.
 *
 * One input does everything: type to filter local and remote branches by
 * fuzzy match, or type a name that does not exist and press Enter to create
 * it. Local branches come first, ordered by when you last worked on them;
 * remote branches without a local counterpart follow, and picking one
 * checks it out as a tracking branch.
 */
export class BranchSwitcherModal extends SuggestModal<BranchEntry> {
  private matches = new Map<BranchEntry, SearchMatches>();
  private lastGroup: BranchGroup | null = null;

  constructor(
    app: App,
    private readonly entries: BranchEntry[],
    private readonly actions: BranchSwitcherActions,
    private readonly mode: "switch" | "base" = "switch",
  ) {
    super(app);
    this.modalEl.addClass("gs-branch-switcher");
    this.limit = 500;
    this.emptyStateText = "No branch matches";
    this.setPlaceholder(
      mode === "base"
        ? "Pick the branch the new one starts from"
        : "Switch to a branch, or type a new name to create one",
    );
    this.setInstructions(
      mode === "base"
        ? [
            { command: "↑↓", purpose: "to navigate" },
            { command: "↵", purpose: "to start from it" },
            { command: "esc", purpose: "to dismiss" },
          ]
        : [
            { command: "↑↓", purpose: "to navigate" },
            { command: "↵", purpose: "to switch or create" },
            { command: "esc", purpose: "to dismiss" },
          ],
    );
  }

  getSuggestions(query: string): BranchEntry[] {
    this.lastGroup = null;
    this.matches.clear();
    const branchEntries = this.entries.filter((e) => e.kind === "local" || e.kind === "remote");
    const actionEntries =
      this.mode === "base" ? [] : this.entries.filter((e) => groupOf(e) === "actions");

    const q = query.trim();
    if (!q) return [...actionEntries, ...branchEntries];

    const search = prepareFuzzySearch(q);
    const scored: { entry: BranchEntry; score: number }[] = [];
    for (const entry of branchEntries) {
      if (entry.kind !== "local" && entry.kind !== "remote") continue;
      const result = search(entry.branch.name);
      if (!result) continue;
      this.matches.set(entry, result.matches);
      scored.push({ entry, score: result.score });
    }
    // Keep local before remote, best match first inside each group.
    scored.sort((a, b) => {
      const ga = groupOf(a.entry) === "local" ? 0 : 1;
      const gb = groupOf(b.entry) === "local" ? 0 : 1;
      return ga - gb || b.score - a.score;
    });

    const result = scored.map((s) => s.entry);
    if (this.mode === "base") return result;

    const name = suggestBranchName(q);
    const isLocal = (e: BranchEntry): boolean => e.kind === "local" && e.branch.name === name;
    const isRemote = (e: BranchEntry): boolean =>
      e.kind === "remote" && e.branch.name.substring((e.branch.remote ?? "").length + 1) === name;
    // The branch exists: picking it is what was meant, not a second one.
    if (branchEntries.some(isLocal)) return result;
    const create: BranchEntry = { kind: "create", name };
    // It exists on a remote: offer checking that out first, a fresh one after.
    if (branchEntries.some(isRemote)) return [...result, create];
    return [create, ...result];
  }

  renderSuggestion(entry: BranchEntry, el: HTMLElement): void {
    el.addClass("gs-bs-item");
    const group = groupOf(entry);
    if (group !== this.lastGroup) {
      this.lastGroup = group;
      if (GROUP_LABEL[group]) {
        el.addClass("gs-bs-first-in-group");
        el.createDiv({ cls: "gs-bs-group", text: GROUP_LABEL[group] });
      }
    }
    const row = el.createDiv("gs-bs-row");
    const icon = row.createSpan("gs-bs-icon");
    const main = row.createDiv("gs-bs-main");
    const meta = row.createDiv("gs-bs-meta");

    switch (entry.kind) {
      case "create": {
        setIcon(icon, "plus");
        const problem = branchNameProblem(entry.name);
        const title = main.createDiv("gs-bs-name");
        title.appendText("Create branch ");
        title.createEl("strong", { text: entry.name });
        if (problem) {
          el.addClass("gs-bs-invalid");
          main.createDiv({ cls: "gs-bs-sub gs-bs-error", text: problem });
        } else {
          main.createDiv({ cls: "gs-bs-sub", text: "from the current branch, and switch to it" });
        }
        break;
      }
      case "create-prompt":
        setIcon(icon, "plus");
        main.createDiv({ cls: "gs-bs-name", text: "Create new branch…" });
        break;
      case "create-from":
        setIcon(icon, "git-branch-plus");
        main.createDiv({ cls: "gs-bs-name", text: "Create new branch from…" });
        break;
      case "local":
      case "remote": {
        const b = entry.branch;
        if (entry.kind === "remote") setIcon(icon, "cloud");
        else if (b.current) setIcon(icon, "check");
        else setIcon(icon, "git-branch");
        if (b.current) el.addClass("gs-bs-current");

        const name = main.createDiv("gs-bs-name");
        renderMatches(name, b.name, this.matches.get(entry) ?? null);
        if (b.current) name.createSpan({ cls: "gs-bs-badge", text: "current" });

        if (b.tracking) meta.createSpan({ cls: "gs-bs-tracking", text: b.tracking });
        if (b.ahead > 0 || b.behind > 0) {
          const sync = meta.createSpan("gs-bs-sync");
          if (b.ahead > 0) sync.createSpan({ text: `↑${b.ahead}` });
          if (b.behind > 0) sync.createSpan({ text: `↓${b.behind}` });
        }
        const age = relativeAge(b.lastCommit);
        if (age) meta.createSpan({ cls: "gs-bs-age", text: age });
        break;
      }
    }
  }

  onChooseSuggestion(entry: BranchEntry): void {
    void this.choose(entry);
  }

  private async choose(entry: BranchEntry): Promise<void> {
    switch (entry.kind) {
      case "create": {
        const problem = branchNameProblem(entry.name);
        if (problem) {
          new Notice(`“${entry.name}”: ${problem}`);
          return;
        }
        await this.actions.create(entry.name);
        return;
      }
      case "create-prompt":
        await this.actions.promptAndCreate();
        return;
      case "create-from":
        this.actions.pickBase();
        return;
      case "local":
      case "remote":
        if (this.mode === "base") await this.actions.promptAndCreate(entry.branch.name);
        else if (!entry.branch.current) await this.actions.switchTo(entry.branch);
        return;
    }
  }
}

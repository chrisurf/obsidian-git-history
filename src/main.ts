import { Plugin, WorkspaceLeaf, Notice, Platform } from "obsidian";
import {
  SOURCE_CONTROL_VIEW_TYPE,
  GRAPH_VIEW_TYPE,
  DIFF_VIEW_TYPE,
  TERMINAL_VIEW_TYPE,
  SNAPSHOT_VIEW_TYPE,
  GitHistorySettings,
  DEFAULT_SETTINGS,
  CommitInfo,
  FileListMode,
} from "./types";
import { GitService } from "./git/git-service";
import { RepoStore } from "./store/repo-store";
import { SourceControlView } from "./views/source-control-view";
import { GraphView } from "./views/graph-view";
import { DiffView } from "./views/diff-view";
import { TerminalView } from "./views/terminal-view";
import { SnapshotView } from "./views/snapshot-view";
import { TerminalSessionManager } from "./terminal/session-manager";
import { StatusBarController } from "./components/status-bar";
import { WhatsNewModal } from "./components/whats-new-modal";
import { TerminalSetupModal } from "./components/terminal-setup-modal";
import { GitIdentityModal } from "./components/git-identity-modal";
import { BranchSwitcherModal } from "./components/branch-switcher";
import {
  buildBranchEntries,
  branchNameProblem,
  explainSwitchError,
  suggestBranchName,
} from "./utils/branch-list";
import { promptText } from "./utils/prompt";
import type { IdentityPromptReason } from "./components/git-identity-modal";
import { isComplete, isMissingIdentityError } from "./git/git-identity";
import { GitHistorySettingTab } from "./settings";
import { asVoid } from "./utils/async";
import { canAutoPull } from "./store/auto-pull";
import { AutoFetchTimer } from "./store/auto-fetch";
import { ExecEnvironment } from "./utils/exec-env";
import { resolveTemplate } from "./utils/template";
import { shouldShowWhatsNew } from "./utils/whats-new";

/** View type of the removed history panel, kept only to clean up old workspaces. */
const LEGACY_HISTORY_VIEW_TYPE = "git-history-history";

export default class GitHistoryPlugin extends Plugin {
  settings: GitHistorySettings = DEFAULT_SETTINGS;
  git!: GitService;
  execEnv!: ExecEnvironment;
  store!: RepoStore;
  terminals!: TerminalSessionManager;
  private statusBar: StatusBarController | null = null;
  private autoFetch = new AutoFetchTimer(() => this.autoFetchTick());
  /** Set once the vault is a repository, so a settings change may start auto-fetch. */
  private autoFetchArmed = false;
  private refreshTriggersRegistered = false;
  /** Last auto-pull failure shown, so a persistent one is not repeated every tick. */
  private lastAutoPullError: string | null = null;
  private debounceTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    // Built before anything can spawn a process: git and the terminal both
    // resolve what they run through it, and both used to trust a bare name.
    this.execEnv = new ExecEnvironment({
      isWindows: Platform.isWin,
      configuredGit: () => this.settings.gitPath || undefined,
      configuredPython: () => this.settings.terminalPython || undefined,
    });
    this.git = new GitService(this.vaultPath(), this.execEnv);
    this.store = new RepoStore(this.git);
    this.terminals = new TerminalSessionManager(this);
    this.store.showNestedRepos = this.settings.showNestedRepos;

    const isRepo = await this.git.isRepo();
    if (!isRepo) {
      new Notice(
        "Git history: This vault is not a Git repository. Use the init command to create one.",
      );
    }

    this.registerView(SOURCE_CONTROL_VIEW_TYPE, (leaf) => new SourceControlView(leaf, this));
    this.registerView(GRAPH_VIEW_TYPE, (leaf) => new GraphView(leaf, this));
    this.registerView(DIFF_VIEW_TYPE, (leaf) => new DiffView(leaf, this));
    this.registerView(TERMINAL_VIEW_TYPE, (leaf) => new TerminalView(leaf, this));
    this.registerView(SNAPSHOT_VIEW_TYPE, (leaf) => new SnapshotView(leaf, this));

    // The standalone history panel was replaced by the Graph tab. A workspace
    // saved by an older version still restores its leaf, which would now open
    // as an empty pane nobody can close from inside the plugin.
    this.app.workspace.detachLeavesOfType(LEGACY_HISTORY_VIEW_TYPE);

    this.addRibbonIcon("git-branch", "Git history", () => {
      void this.openSourceControlView();
    });

    this.addRibbonIcon("terminal", "Open terminal", () => {
      void this.openTerminalView();
    });

    this.registerCommands();

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new StatusBarController(statusBarEl, this);

    this.addSettingTab(new GitHistorySettingTab(this.app, this));

    if (isRepo) {
      await this.store.refresh();
      this.setupAutoRefresh();
      this.registerRefreshTriggers();
    }

    // Once the workspace is up, surface the "what's new" note — a modal during
    // layout restore would fight with Obsidian for the screen.
    this.app.workspace.onLayoutReady(() => this.runStartupPrompts());
  }

  /**
   * The two things the plugin may want to say on launch, one after the other.
   *
   * A fresh install triggers both, and two modals opening at once means one of
   * them is behind the other with no way to know it is there.
   */
  private runStartupPrompts(): void {
    const askForIdentity = (): void => void this.maybeAskForIdentity();
    if (!this.maybeShowWhatsNew(askForIdentity)) askForIdentity();
  }

  /** Opens the "what's new" note for the installed version. */
  private showWhatsNew(onClosed: () => void = () => {}): void {
    new WhatsNewModal(
      this.app,
      this.manifest.version,
      this,
      () => void this.openSourceControlView(),
      onClosed,
    ).open();
  }

  /**
   * Shows the note once per install or update, then records the version so the
   * same one is never shown twice. Answers whether it did.
   */
  private maybeShowWhatsNew(onClosed: () => void = () => {}): boolean {
    const current = this.manifest.version;
    if (!shouldShowWhatsNew(current, this.settings.lastWhatsNewVersion)) return false;
    this.settings.lastWhatsNewVersion = current;
    void this.saveSettings();
    this.showWhatsNew(onClosed);
    return true;
  }

  /**
   * Asks for a Git identity on launch, if there is nothing to ask about.
   *
   * Only when git has neither half and the vault is a repository: someone with
   * a global name and email is already set up, and a vault that is not a
   * repository has a more basic problem the plugin already mentions. Waved
   * away once, it stays away — the failed commit is what asks after that.
   */
  private async maybeAskForIdentity(): Promise<void> {
    if (this.settings.identityPromptDismissed) return;
    if (!(await this.git.isRepo())) return;
    await this.ensureIdentity();
  }

  /**
   * Asks for an identity if git has none.
   *
   * Separate from the launch check because it is also what a freshly created
   * repository needs: at that moment the user has just asked for version
   * control and has never been told that git wants a name before it will use
   * it — which is the state this whole feature exists for.
   */
  async ensureIdentity(): Promise<void> {
    try {
      if (isComplete(await this.git.identity())) return;
    } catch {
      // No usable git. The panel and the setup report both say so already,
      // and an identity prompt on top of that explains nothing.
      return;
    }
    await this.promptForIdentity("startup");
  }

  /**
   * Reports a git command that failed, and answers the one failure that has an
   * answer rather than only a message.
   *
   * Every path that writes a commit goes through here, because "please tell me
   * who you are" is not a message a user can act on from a notice that
   * disappears — and it is the first thing a new vault runs into.
   */
  async reportGitFailure(action: string, e: unknown): Promise<void> {
    const detail = e instanceof Error ? e.message : String(e);
    if (isMissingIdentityError(detail)) {
      await this.promptForIdentity("commit");
      return;
    }
    new Notice(`${action} failed: ${detail}`);
  }

  /**
   * The identity prompt, wherever it is asked from: launch, the command
   * palette, or a commit that git refused to write.
   */
  async promptForIdentity(reason: IdentityPromptReason): Promise<void> {
    const [identity, isRepo] = await Promise.all([this.git.identity(), this.git.isRepo()]);
    // The identity is written for this vault, so without a repository there is
    // nothing to write it to. Creating one is the panel's offer, not a dialog's.
    if (!isRepo) {
      new Notice(
        "This vault is not a Git repository yet. Initialize it from the source control panel.",
      );
      return;
    }
    new GitIdentityModal(this.app, {
      reason,
      identity,
      onSave: async (name, email) => {
        await this.git.setIdentity("name", name);
        await this.git.setIdentity("email", email);
        this.settings.identityPromptDismissed = false;
        await this.saveSettings();
        new Notice("Git identity saved");
      },
      onDismiss: () => {
        if (reason !== "startup") return;
        this.settings.identityPromptDismissed = true;
        void this.saveSettings();
      },
    }).open();
  }

  private registerCommands(): void {
    this.addCommand({
      id: "open-source-control",
      name: "Open source control",
      callback: () => this.openSourceControlView(),
    });

    this.addCommand({
      id: "switch-branch",
      name: "Switch branch…",
      callback: () => void this.openBranchSwitcher(),
    });

    this.addCommand({
      id: "open-graph",
      name: "Open Git graph",
      callback: () => this.openGraphView(),
    });

    this.addCommand({
      id: "toggle-file-list-mode",
      name: "Toggle changes layout (tree/list)",
      callback: asVoid(async () => {
        await this.setFileListMode(this.settings.fileListMode === "list" ? "tree" : "list");
      }),
    });

    this.addCommand({
      id: "commit",
      name: "Commit",
      callback: () => this.openSourceControlView(),
    });

    this.addCommand({
      id: "push",
      name: "Push",
      callback: async () => {
        try {
          await this.store.runTask("Pushing", () =>
            this.git.push({ setUpstream: true, remote: "origin", branch: this.store.branch }),
          );
          await this.store.refresh();
          new Notice("Pushed successfully");
        } catch (e: unknown) {
          new Notice(`Push failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

    this.addCommand({
      id: "pull",
      name: "Pull",
      callback: async () => {
        try {
          await this.store.runTask("Pulling", () =>
            this.git.pull({ strategy: this.settings.pullStrategy }),
          );
          await this.store.refresh();
          new Notice("Pulled successfully");
        } catch (e: unknown) {
          new Notice(`Pull failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

    this.addCommand({
      id: "fetch",
      name: "Fetch",
      callback: async () => {
        try {
          await this.store.runTask("Fetching", () => this.git.fetch());
          await this.store.refresh();
          new Notice("Fetched");
        } catch (e: unknown) {
          new Notice(`Fetch failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

    this.addCommand({
      id: "backup",
      name: "Backup: Stage all, commit & push",
      callback: async () => {
        try {
          await this.store.runTask("Backing up", async () => {
            await this.git.stageAll();
            const msg = this.settings.commitTemplate
              ? resolveTemplate(this.settings.commitTemplate)
              : `vault backup ${new Date().toISOString().split("T")[0]}`;
            await this.git.commit(msg);
            await this.git.push({ setUpstream: true, remote: "origin", branch: this.store.branch });
          });
          await this.store.refresh();
          new Notice("Backup complete");
        } catch (e: unknown) {
          await this.reportGitFailure("Backup", e);
        }
      },
    });

    this.addCommand({
      id: "show-file-history",
      name: "Show file history",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (checking) return true;
        void this.openFileHistory(file.path);
      },
    });

    this.addCommand({
      id: "show-whats-new",
      name: "Show what's new",
      callback: () => this.showWhatsNew(),
    });

    this.addCommand({
      id: "open-terminal",
      name: "Open terminal",
      // The one command in the plugin that ships with a key on it. Mod+J is
      // free in Obsidian — Mod+T is "New tab", Mod+S saves, Mod+F searches the
      // file — and it is where VS Code keeps the panel the terminal lives in.
      // eslint.config.mjs carries the reasoning and the exception.
      hotkeys: [{ modifiers: ["Mod"], key: "j" }],
      callback: () => this.openTerminalView(),
    });

    this.addCommand({
      id: "check-terminal-setup",
      name: "Check terminal setup",
      callback: () => void this.showTerminalSetup(),
    });

    this.addCommand({
      id: "new-terminal-session",
      name: "New terminal session",
      callback: () => this.newTerminalSession(),
    });

    /**
     * Find in the terminal.
     *
     * No default hotkey on the command: the terminal view carries Mod+F in a
     * scope of its own, which only applies while that view has the focus, so
     * the shortcut is there without being claimed from every other context.
     * The command is what makes it rebindable, and what puts it in the palette.
     *
     * `checkCallback` keeps it honest in both places: with no terminal in
     * front it reports itself unavailable, and Obsidian passes the keystroke
     * on to whatever else is bound to it.
     */
    this.addCommand({
      id: "search-terminal",
      name: "Find in terminal",
      checkCallback: (checking: boolean) => {
        const view = this.activeTerminalView();
        if (!view) return false;
        if (!checking) view.openSearch();
        return true;
      },
    });

    this.addCommand({
      id: "set-git-identity",
      name: "Set Git identity",
      callback: () => void this.promptForIdentity("manual"),
    });

    this.addCommand({
      id: "init-repo",
      name: "Initialize Git repository",
      callback: async () => {
        try {
          await this.git.init();
          this.activatePostInit();
          await this.store.refresh();
          new Notice("Git repository initialized");
        } catch (e: unknown) {
          new Notice(`Init failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });
  }

  activatePostInit(): void {
    this.setupAutoRefresh();
    this.registerRefreshTriggers();
    // The repository exists now, so the identity question is answerable — and
    // asking here is the difference between a working vault and a Commit
    // button that fails on its first use.
    void this.ensureIdentity();
  }

  /**
   * Opens the branch quick pick: switch to a local or remote branch, or
   * create a new one, from wherever you are — the status bar's branch name
   * and the "Switch branch" command both land here.
   */
  async openBranchSwitcher(mode: "switch" | "base" = "switch"): Promise<void> {
    if (!this.store.branch) {
      new Notice("Not a Git repository");
      return;
    }
    const [, recent] = await Promise.all([this.store.refreshBranches(), this.git.recentBranches()]);
    const entries = buildBranchEntries(this.store.branches, recent, {
      allRemotes: mode === "base",
    });
    new BranchSwitcherModal(
      this.app,
      entries,
      {
        switchTo: async (branch) => {
          await this.runBranchChange(`Switching to ${branch.name}`, async () => {
            if (branch.remote) return this.git.checkoutRemoteBranch(branch.name, branch.remote);
            await this.git.switchBranch(branch.name);
            return branch.name;
          });
        },
        create: async (name, from) => {
          await this.runBranchChange(`Creating ${name}`, async () => {
            await this.git.createBranch(name, from);
            return name;
          });
        },
        promptAndCreate: async (from) => {
          const label = from ? `New branch from ${from}` : "New branch name";
          let input = await promptText(this.app, label, "feature/my-change");
          while (input !== null) {
            const name = suggestBranchName(input);
            const problem = branchNameProblem(name);
            if (!problem) {
              await this.runBranchChange(`Creating ${name}`, async () => {
                await this.git.createBranch(name, from);
                return name;
              });
              return;
            }
            new Notice(`“${name}”: ${problem}`);
            input = await promptText(this.app, label, name);
          }
        },
        pickBase: () => void this.openBranchSwitcher("base"),
      },
      mode,
    ).open();
  }

  /** Runs a switch or create, refreshes everything, and says where you are now. */
  private async runBranchChange(label: string, fn: () => Promise<string>): Promise<void> {
    try {
      const name = await this.store.runTask(label, fn);
      await this.store.refresh();
      await this.store.refreshBranches();
      new Notice(`Switched to ${name}`);
    } catch (e: unknown) {
      new Notice(explainSwitchError(e instanceof Error ? e.message : String(e)), 8000);
    }
  }

  async openSourceControlView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(SOURCE_CONTROL_VIEW_TYPE);
    if (existing.length > 0) {
      void this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (leaf) {
      await leaf.setViewState({ type: SOURCE_CONTROL_VIEW_TYPE, active: true });
      void this.app.workspace.revealLeaf(leaf);
    }
  }

  async showCommitChangesInSidebar(commit: CommitInfo): Promise<void> {
    let leaf: WorkspaceLeaf | undefined;
    const existing = this.app.workspace.getLeavesOfType(SOURCE_CONTROL_VIEW_TYPE);
    if (existing.length > 0) {
      leaf = existing[0];
    } else {
      leaf = this.app.workspace.getRightLeaf(false) ?? undefined;
      if (leaf) {
        await leaf.setViewState({ type: SOURCE_CONTROL_VIEW_TYPE, active: true });
      }
    }
    if (leaf) {
      void this.app.workspace.revealLeaf(leaf);
      const view = leaf.view as SourceControlView;
      view.showCommitChanges(commit);
    }
  }

  async openGraphView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(GRAPH_VIEW_TYPE);
    if (existing.length > 0) {
      void this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    if (leaf) {
      await leaf.setViewState({ type: GRAPH_VIEW_TYPE, active: true });
      void this.app.workspace.revealLeaf(leaf);
    }
  }

  /** Opens the graph narrowed to one file — the history of that note. */
  async openFileHistory(path: string): Promise<void> {
    await this.openGraphView();
    const leaf = this.app.workspace.getLeavesOfType(GRAPH_VIEW_TYPE)[0];
    if (leaf) (leaf.view as GraphView).setPathFilter(path);
  }

  /**
   * Opens `path` as it was at `ref`, read-only, in a new tab — reading an
   * old version without restoring it over the note.
   */
  async openFileAtCommit(path: string, ref: string): Promise<void> {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: SNAPSHOT_VIEW_TYPE, active: true, state: { path, ref } });
    void this.app.workspace.revealLeaf(leaf);
  }

  /** `renamedFrom` is the old path of a rename that is not committed yet. */
  async openDiff(
    path: string,
    ref?: string,
    staged = false,
    untracked = false,
    renamedFrom?: string,
  ): Promise<void> {
    const leaf = this.app.workspace.getLeaf("tab");
    if (leaf) {
      await leaf.setViewState({ type: DIFF_VIEW_TYPE, active: true });
      const view = leaf.view as DiffView;
      view.setFile(path, ref, staged, untracked, renamedFrom);
      void this.app.workspace.revealLeaf(leaf);
    }
  }

  /**
   * The terminal the user is in, or null when they are somewhere else.
   *
   * What "in" means is Obsidian's own answer: the active view. Clicking into a
   * terminal makes its leaf the active one, so the find shortcut belongs to
   * the terminal exactly while someone is typing in it.
   */
  private activeTerminalView(): TerminalView | null {
    return this.app.workspace.getActiveViewOfType(TerminalView);
  }

  /**
   * Shows the terminal, opening the panel if it is not up. The ribbon icon
   * means "show me the terminal", never "start another shell" — a second
   * session is the plus button inside the panel, or newTerminalSession().
   */
  async openTerminalView(): Promise<TerminalView | null> {
    const existing = this.app.workspace.getLeavesOfType(TERMINAL_VIEW_TYPE);
    if (existing.length > 0) {
      void this.app.workspace.revealLeaf(existing[0]);
      return existing[0].view instanceof TerminalView ? existing[0].view : null;
    }
    const activeLeaf = this.app.workspace.getMostRecentLeaf();
    if (!activeLeaf) return null;

    const newLeaf = this.app.workspace.createLeafBySplit(activeLeaf, "horizontal");
    await newLeaf.setViewState({ type: TERMINAL_VIEW_TYPE, active: true });
    void this.app.workspace.revealLeaf(newLeaf);
    return newLeaf.view instanceof TerminalView ? newLeaf.view : null;
  }

  /**
   * Reports what the terminal would run and why.
   *
   * The same resolution a session goes through, shown rather than acted on —
   * so working out a broken setup takes a command instead of knowing which
   * binaries on macOS are really stubs.
   */
  async showTerminalSetup(): Promise<void> {
    new TerminalSetupModal(this.app, await this.terminals.setupReport()).open();
  }

  /**
   * Opens this plugin's own settings tab. `app.setting` is not in the public
   * types, so the small part of it that is used is described here rather than
   * asserted away.
   */
  openPluginSettings(): void {
    const setting = (
      this.app as unknown as {
        setting?: { open(): void; openTabById(id: string): void };
      }
    ).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  /** Opens the panel if needed, then starts one more session in it. */
  async newTerminalSession(): Promise<void> {
    const hadPanel = this.app.workspace.getLeavesOfType(TERMINAL_VIEW_TYPE).length > 0;
    const view = await this.openTerminalView();
    // A panel that was just opened already started a session of its own.
    if (hadPanel) await view?.newSession();
  }

  /**
   * Starts auto-fetch for the current settings, replacing whatever ran before.
   *
   * Called on load, after a repository was created, and whenever the
   * auto-fetch settings change — those used to take effect only after a
   * restart. Only once the vault is known to be a repository: before that a
   * fetch has nothing to fetch into.
   */
  setupAutoRefresh(): void {
    this.autoFetchArmed = true;
    this.autoFetch.start(this.settings.autoFetchEnabled, this.settings.autoFetchInterval);
  }

  /** Applies changed auto-fetch settings, if auto-fetch applies at all yet. */
  autoFetchSettingsChanged(): void {
    if (this.autoFetchArmed) this.setupAutoRefresh();
  }

  private async autoFetchTick(): Promise<void> {
    try {
      await this.store.runTask("Auto-fetching", () => this.git.fetch());
      await this.store.refresh();
    } catch {
      // silent fail for auto-fetch
      return;
    }
    await this.autoPull();
  }

  /**
   * Fast-forwards the branch after an auto-fetch, when that cannot touch
   * anything of the user's. Always `--ff-only`, whatever the pull strategy
   * says: a merge or rebase nobody watched is how a background job leaves a
   * vault half-merged.
   *
   * A failure is reported, unlike a failed fetch — but only once per message,
   * or a remote that keeps refusing would raise the same notice every tick.
   */
  private async autoPull(): Promise<void> {
    const store = this.store;
    if (!this.settings.autoPullEnabled) return;
    const repo = {
      // A nested repository shows up in every status and a fast-forward never
      // touches it, so counting it would switch auto-pull off for good.
      changeCount: store.rawStatus.filter((f) => !f.embeddedRepo).length,
      ahead: store.ahead,
      behind: store.behind,
      hasUpstream: store.hasUpstream,
      merging: store.merging,
    };
    if (!canAutoPull(repo)) return;
    try {
      await store.runTask("Auto-pulling", () => this.git.pull({ strategy: "ff-only" }));
      this.lastAutoPullError = null;
      new Notice(`Pulled ${repo.behind} new commit${repo.behind === 1 ? "" : "s"}`);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      if (message !== this.lastAutoPullError) new Notice(`Auto-pull failed: ${message}`);
      this.lastAutoPullError = message;
    }
    await store.refresh();
  }

  /** Absolute path of the vault, which git needs as its working directory. */
  private vaultPath(): string {
    const adapter = this.app.vault.adapter as { basePath?: string; getBasePath?: () => string };
    return adapter.getBasePath?.() ?? adapter.basePath ?? "";
  }

  /**
   * Obsidian's own events are the only source of refreshes.
   *
   * There used to be an fs.watch on the config folder, because Obsidian does
   * not report writes to appearance.json or workspace.json and those show up
   * as changes in the panel. It cost more than it was worth: workspace.json is
   * rewritten on every layout change, so dragging a pane around scheduled a
   * `git status` two seconds later. Those changes now surface on the next
   * refresh — a note edit, window focus, any git action, or the toolbar
   * button — and the plugin no longer reaches into the filesystem at all.
   */
  private registerRefreshTriggers(): void {
    // Once only: "Initialize Git repository" on a vault that already was one
    // comes through here again, and every second registration doubled the
    // refreshes each edit set off.
    if (this.refreshTriggersRegistered) return;
    this.refreshTriggersRegistered = true;
    this.registerEvent(this.app.vault.on("modify", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("create", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("delete", () => this.debouncedRefresh()));
    this.registerEvent(this.app.vault.on("rename", () => this.debouncedRefresh()));
  }

  private debouncedRefresh(): void {
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      void this.store.refresh();
    }, this.settings.debounceMs);
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<GitHistorySettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    // A changed git or python path has to take effect now, not after a reload:
    // the resolver caches what it found, and this is the moment that answer
    // stopped being the current one.
    this.execEnv.invalidate();
  }

  /**
   * Switches the changes list between the folder tree and the flat list. The
   * layout is a setting rather than view state so it survives a restart and so
   * every open source control panel shows the same thing.
   */
  async setFileListMode(mode: FileListMode): Promise<void> {
    if (this.settings.fileListMode === mode) return;
    this.settings.fileListMode = mode;
    await this.saveSettings();
    this.refreshFileLists();
  }

  refreshFileLists(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(SOURCE_CONTROL_VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof SourceControlView) view.refreshFileList();
    }
  }

  onunload(): void {
    this.autoFetch.stop();
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.statusBar?.destroy();
    // The only place that ends a shell without the user asking: once the plugin
    // is gone there is nothing left to reattach the sessions to.
    this.terminals?.disposeAll();
  }
}

import { App, Modal, Setting, getIconIds, setIcon } from "obsidian";
import {
  CUSTOM_COLOR_CLASS,
  DEFAULT_SESSION_ICON,
  SESSION_COLORS,
  availableIcons,
  colorClass,
  colorProps,
  isCustomColor,
  normalizeHexColor,
  searchIcons,
} from "../terminal/session-appearance";

export interface SessionAppearance {
  icon: string;
  color?: string;
}

/**
 * Picks the icon and colour of one terminal session.
 *
 * VS Code splits this across two commands and two pickers; here both live in
 * one sheet, because the two choices are made together — you pick a colour
 * *for* an icon, and seeing them side by side is the whole point.
 *
 * Every click applies straight away through `onChange` rather than waiting for
 * a confirmation: the strip is right there behind the modal, and a marker you
 * cannot see while choosing it is a marker chosen blind.
 *
 * The icon section shows the curated pool until something is typed into its
 * search field, and then the matches from every icon Obsidian has — capped,
 * since drawing all of Lucide on every keystroke is what would make the sheet
 * slow, and a query that matches more than a grid wants another word anyway.
 */
export class SessionAppearanceModal extends Modal {
  private current: SessionAppearance;
  private colorRowEl: HTMLElement | null = null;
  private iconLabelEl: HTMLElement | null = null;
  private iconGridEl: HTMLElement | null = null;
  private iconNoteEl: HTMLElement | null = null;
  private query = "";
  private known: string[] = [];
  private swatches: { el: HTMLElement; id: string | undefined }[] = [];
  private custom: { swatch: HTMLElement; picker: HTMLInputElement; hex: HTMLInputElement } | null =
    null;

  constructor(
    app: App,
    private sessionName: string,
    start: SessionAppearance,
    private onChange: (appearance: SessionAppearance) => void,
  ) {
    super(app);
    this.current = { ...start };
  }

  onOpen(): void {
    this.modalEl.addClass("gs-session-appearance-modal");
    this.titleEl.setText(`Appearance of "${this.sessionName}"`);
    this.known = registeredIcons();

    this.contentEl.createEl("h4", { text: "Colour", cls: "gs-appearance-heading" });
    this.colorRowEl = this.contentEl.createDiv("gs-appearance-colors");
    this.renderColors();

    this.contentEl.createEl("h4", { text: "Icon", cls: "gs-appearance-heading" });
    const search = this.contentEl.createEl("input", {
      cls: "gs-appearance-icon-search",
      type: "search",
      placeholder: "Search all icons...",
      attr: { "aria-label": "Search all icons", spellcheck: "false" },
    });
    search.addEventListener("input", () => {
      this.query = search.value;
      this.renderIcons();
    });
    this.iconLabelEl = this.contentEl.createDiv("gs-appearance-icon-label");
    this.iconGridEl = this.contentEl.createDiv("gs-appearance-icons");
    this.iconNoteEl = this.contentEl.createDiv("gs-appearance-icon-note");
    this.renderIcons();

    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Reset").onClick(() => this.reset()))
      .addButton((b) =>
        b
          .setButtonText("Done")
          .setCta()
          .onClick(() => this.close()),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }

  /**
   * The row is built once and only its selection is updated afterwards: the
   * custom colour's picker fires on every movement of the pointer, and a row
   * rebuilt underneath it would close the picker the user is dragging in.
   */
  private renderColors(): void {
    const row = this.colorRowEl;
    if (!row) return;
    row.empty();
    this.swatches = [];

    // "Default" leads the row and is a hollow swatch, so the absence of a
    // colour reads as a choice rather than as a missing one.
    this.colorSwatch(row, undefined, "Default");
    for (const color of SESSION_COLORS) this.colorSwatch(row, color.id, color.label);
    this.customColor(row);
    this.syncColors();
  }

  private colorSwatch(parent: HTMLElement, id: string | undefined, label: string): void {
    const swatch = parent.createEl("button", {
      cls: "gs-appearance-color",
      attr: { type: "button", "aria-label": label, title: label },
    });
    const cls = colorClass(id);
    if (cls) swatch.addClass(cls);
    else swatch.addClass("gs-appearance-color-default");
    swatch.addEventListener("click", () => this.apply({ color: id }));
    this.swatches.push({ el: swatch, id });
  }

  /**
   * Any colour, for the session the eight named ones do not cover: a swatch
   * that opens the system colour picker, and the hex value beside it for
   * typing or pasting one. Stored as `#rrggbb`.
   */
  private customColor(parent: HTMLElement): void {
    const swatch = parent.createEl("label", {
      cls: ["gs-appearance-color", "gs-appearance-color-custom"],
      attr: { title: "Custom colour" },
    });
    const picker = swatch.createEl("input", {
      cls: "gs-appearance-color-picker",
      type: "color",
      attr: { "aria-label": "Custom colour" },
    });
    picker.addEventListener("input", () => this.apply({ color: picker.value }));

    const hex = parent.createEl("input", {
      cls: "gs-appearance-color-hex",
      type: "text",
      placeholder: "#rrggbb",
      attr: { "aria-label": "Custom colour as hex", spellcheck: "false", maxlength: "7" },
    });
    hex.addEventListener("input", () => {
      const color = normalizeHexColor(hex.value);
      hex.toggleClass("gs-appearance-color-hex-invalid", hex.value.trim() !== "" && !color);
      if (color) this.apply({ color });
    });

    this.custom = { swatch, picker, hex };
  }

  /** Marks the colour that is picked, and shows a custom one in its controls. */
  private syncColors(): void {
    const color = this.current.color;
    for (const swatch of this.swatches) {
      swatch.el.toggleClass("gs-appearance-selected", swatch.id === color);
    }

    const custom = this.custom;
    if (!custom) return;
    const isCustom = isCustomColor(color) && color !== undefined;
    custom.swatch.toggleClass("gs-appearance-selected", isCustom);
    custom.swatch.toggleClass(CUSTOM_COLOR_CLASS, isCustom);
    custom.swatch.setCssProps(colorProps(color));
    if (isCustom) custom.picker.value = color;
    // Never rewrite the field the user is typing in: "#ab" would become "".
    if (activeDocument.activeElement !== custom.hex) custom.hex.value = isCustom ? color : "";
  }

  /** The pool while the search is empty, the matches from everything once it is not. */
  private renderIcons(): void {
    const grid = this.iconGridEl;
    if (!grid) return;
    grid.empty();

    const searching = this.query.trim() !== "";
    const found = searching ? searchIcons(this.query, this.known) : null;
    const icons = found ? found.matches : availableIcons(this.known);

    this.iconLabelEl?.setText(searching ? "Matches" : "Suggested");
    for (const name of icons) this.iconCell(grid, name);
    this.iconNoteEl?.setText(found ? searchNote(found.matches.length, found.total) : "");
  }

  private iconCell(grid: HTMLElement, name: string): void {
    const cell = grid.createEl("button", {
      cls: "gs-appearance-icon",
      attr: { type: "button", "aria-label": name, title: name },
    });
    const cls = colorClass(this.current.color);
    if (cls) cell.addClass(cls);
    cell.setCssProps(colorProps(this.current.color));
    cell.toggleClass("gs-appearance-selected", this.current.icon === name);
    setIcon(cell, name);
    cell.addEventListener("click", () => this.apply({ icon: name }));
  }

  private reset(): void {
    this.apply({ icon: DEFAULT_SESSION_ICON, color: undefined });
  }

  /**
   * Stores the change, tells the caller, and redraws. The icon grid is redrawn
   * on a colour change too — the grid is tinted with the current colour, so
   * picking one previews every icon in it before you commit to a glyph.
   */
  private apply(change: Partial<SessionAppearance>): void {
    this.current = { ...this.current, ...change };
    if (change.color === undefined && "color" in change) delete this.current.color;
    this.onChange({ ...this.current });
    this.syncColors();
    this.renderIcons();
  }
}

/** What is said under the results: that nothing matched, or that typing narrows them. */
function searchNote(shown: number, total: number): string {
  if (total === 0) return "No icon matches. Try a shorter or a different word.";
  if (shown < total) return `Showing ${shown} of ${total}. Type more to narrow it down.`;
  return "";
}

/**
 * Icon ids the running Obsidian knows about, or nothing on a build without the
 * function — `availableIcons` and `resolveIcon` treat an empty list as "no
 * registry to check against" and trust the stored id.
 */
export function registeredIcons(): string[] {
  try {
    return getIconIds();
  } catch {
    return [];
  }
}

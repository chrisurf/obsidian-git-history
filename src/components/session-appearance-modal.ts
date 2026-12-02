import { App, Modal, Setting, getIconIds, setIcon } from "obsidian";
import {
  CUSTOM_COLOR_CLASS,
  DEFAULT_SESSION_ICON,
  SESSION_COLORS,
  allIcons,
  availableIcons,
  colorClass,
  colorProps,
  isCustomColor,
  hexToHsv,
  hsvToHex,
  normalizeHexColor,
  searchIcons,
  type Hsv,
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
 * The icon section leads with the curated pool and continues with every icon
 * Obsidian has; typing into its search field narrows that to the matches.
 * Long lists are drawn in batches as the grid scrolls.
 */
export class SessionAppearanceModal extends Modal {
  private current: SessionAppearance;
  private colorRowEl: HTMLElement | null = null;
  private iconScrollEl: HTMLElement | null = null;
  private iconNoteEl: HTMLElement | null = null;
  private query = "";
  private known: string[] = [];
  private swatches: { el: HTMLElement; id: string | undefined }[] = [];
  private custom: { swatch: HTMLElement; hex: HTMLInputElement } | null = null;
  private picker: {
    area: HTMLElement;
    hue: HTMLInputElement;
  } | null = null;
  /** Where the picker stands; kept apart from the colour so grey keeps its hue. */
  private hsv: Hsv = { h: 20, s: 0.65, v: 1 };
  /** Icons still to draw into the grid at the end of the list, drawn as it scrolls. */
  private pending: { grid: HTMLElement; icons: string[] } | null = null;

  constructor(
    app: App,
    private sessionName: string,
    start: SessionAppearance,
    private onChange: (appearance: SessionAppearance) => void,
  ) {
    super(app);
    this.current = { ...start };
    const hsv = isCustomColor(start.color) && start.color ? hexToHsv(start.color) : null;
    if (hsv) this.hsv = hsv;
  }

  onOpen(): void {
    this.modalEl.addClass("gs-session-appearance-modal");
    this.titleEl.setText(`Appearance of "${this.sessionName}"`);
    this.known = registeredIcons();

    this.contentEl.createEl("h4", { text: "Colour", cls: "gs-appearance-heading" });
    this.colorRowEl = this.contentEl.createDiv("gs-appearance-colors");
    this.renderColors();
    this.colorPicker(this.contentEl);
    this.syncColors();

    this.contentEl.createEl("h4", { text: "Icon", cls: "gs-appearance-heading" });
    const search = this.contentEl.createEl("input", {
      cls: "gs-appearance-icon-search",
      type: "search",
      placeholder: `Search ${allIcons(this.known).length || "all"} icons...`,
      attr: { "aria-label": "Search all icons", spellcheck: "false" },
    });
    search.addEventListener("input", () => {
      this.query = search.value;
      this.renderIcons();
    });
    this.iconScrollEl = this.contentEl.createDiv("gs-appearance-icon-scroll");
    this.iconScrollEl.addEventListener("scroll", () => this.drawMore());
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
   * The row is built once and only its selection is updated afterwards, so a
   * drag in the picker below never rebuilds the controls under the pointer.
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
    const swatch = row.createEl("button", {
      cls: ["gs-appearance-color", "gs-appearance-color-custom"],
      attr: { type: "button", "aria-label": "Custom colour", title: "Custom colour" },
    });
    swatch.addEventListener("click", () => this.apply({ color: hsvToHex(this.hsv) }));
    const hex = row.createEl("input", {
      cls: "gs-appearance-color-hex",
      type: "text",
      placeholder: "#rrggbb",
      attr: { "aria-label": "Custom colour as hex", spellcheck: "false", maxlength: "7" },
    });
    hex.addEventListener("input", () => {
      const color = normalizeHexColor(hex.value);
      hex.toggleClass("gs-appearance-color-hex-invalid", hex.value.trim() !== "" && !color);
      if (!color) return;
      const hsv = hexToHsv(color);
      if (hsv) this.hsv = { ...hsv, h: hsv.s === 0 ? this.hsv.h : hsv.h };
      this.apply({ color });
    });
    this.custom = { swatch, hex };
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
   * Any colour, picked by eye: a field of saturation and brightness for the
   * hue on the slider beside it. Dragging in either applies the colour as it
   * goes, so the session strip and the icons below follow the pointer.
   */
  private colorPicker(parent: HTMLElement): void {
    const wrap = parent.createDiv("gs-cp");
    const area = wrap.createDiv({
      cls: "gs-cp-area",
      attr: { "aria-label": "Saturation and brightness" },
    });
    area.createDiv("gs-cp-thumb");
    const hue = wrap.createEl("input", {
      cls: "gs-cp-hue",
      type: "range",
      attr: { min: "0", max: "360", step: "1", "aria-label": "Hue" },
    });
    this.picker = { area, hue };

    const pickAt = (e: PointerEvent): void => {
      const box = area.getBoundingClientRect();
      const x = box.width ? (e.clientX - box.left) / box.width : 0;
      const y = box.height ? (e.clientY - box.top) / box.height : 0;
      this.hsv = {
        h: this.hsv.h,
        s: Math.min(1, Math.max(0, x)),
        v: 1 - Math.min(1, Math.max(0, y)),
      };
      this.apply({ color: hsvToHex(this.hsv) });
    };
    area.addEventListener("pointerdown", (e: PointerEvent) => {
      e.preventDefault();
      area.setPointerCapture?.(e.pointerId);
      pickAt(e);
      const move = (ev: PointerEvent): void => pickAt(ev);
      const up = (): void => {
        area.removeEventListener("pointermove", move);
        area.removeEventListener("pointerup", up);
        area.removeEventListener("pointercancel", up);
      };
      area.addEventListener("pointermove", move);
      area.addEventListener("pointerup", up);
      area.addEventListener("pointercancel", up);
    });
    hue.addEventListener("input", () => {
      this.hsv = { ...this.hsv, h: Number(hue.value) };
      this.apply({ color: hsvToHex(this.hsv) });
    });
  }

  /** Marks the colour that is picked, and shows a custom one in its controls. */
  private syncColors(): void {
    const color = this.current.color;
    for (const swatch of this.swatches) {
      swatch.el.toggleClass("gs-appearance-selected", swatch.id === color);
    }

    const isCustom = isCustomColor(color) && color !== undefined;
    const custom = this.custom;
    if (custom) {
      custom.swatch.toggleClass("gs-appearance-selected", isCustom);
      custom.swatch.toggleClass(CUSTOM_COLOR_CLASS, isCustom);
      custom.swatch.setCssProps(colorProps(color));
      // Never rewrite the field the user is typing in: "#ab" would become "".
      if (activeDocument.activeElement !== custom.hex) custom.hex.value = isCustom ? color : "";
    }

    const picker = this.picker;
    if (picker) {
      picker.area.setCssProps({
        "--gs-cp-hue": hsvToHex({ h: this.hsv.h, s: 1, v: 1 }),
        "--gs-cp-x": `${this.hsv.s * 100}%`,
        "--gs-cp-y": `${(1 - this.hsv.v) * 100}%`,
      });
      picker.area.toggleClass("gs-cp-active", isCustom);
      picker.hue.value = String(Math.round(this.hsv.h));
    }

    // The icons are tinted from their container, so a colour change — every
    // pointer move in the picker — repaints them without redrawing a glyph.
    const scroll = this.iconScrollEl;
    if (scroll) {
      for (const c of SESSION_COLORS) scroll.removeClass(colorClass(c.id) ?? "");
      scroll.removeClass(CUSTOM_COLOR_CLASS);
      const cls = colorClass(color);
      if (cls) scroll.addClass(cls);
      scroll.setCssProps(colorProps(color));
    }
  }

  /**
   * The suggestions and then the whole library while the search is empty, the
   * matches once it is not. Long lists are drawn a screenful at a time as the
   * grid scrolls, so well over a thousand icons open without a pause.
   */
  private renderIcons(): void {
    const scroll = this.iconScrollEl;
    if (!scroll) return;
    scroll.empty();
    scroll.scrollTop = 0;
    this.pending = null;

    if (this.query.trim() !== "") {
      const found = searchIcons(this.query, this.known, Number.POSITIVE_INFINITY);
      if (found.total > 0) this.section(scroll, `Matches (${found.total})`, found.matches);
      this.iconNoteEl?.setText(searchNote(found.total));
    } else {
      this.section(scroll, "Suggested", [...availableIcons(this.known)]);
      const all = allIcons(this.known);
      if (all.length > 0) this.section(scroll, `All icons (${all.length})`, all);
      this.iconNoteEl?.setText("");
    }
    this.syncColors();
  }

  private section(scroll: HTMLElement, label: string, icons: string[]): void {
    scroll.createDiv({ cls: "gs-appearance-icon-label", text: label });
    const grid = scroll.createDiv("gs-appearance-icons");
    this.pending = { grid, icons };
    this.drawMore();
  }

  /** Draws the next batch of the list at the end, once the grid nears its bottom. */
  private drawMore(): void {
    const scroll = this.iconScrollEl;
    const pending = this.pending;
    if (!scroll || !pending) return;
    const nearEnd = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 200;
    if (pending.grid.childElementCount > 0 && !nearEnd) return;
    const batch = pending.icons.splice(0, ICON_BATCH);
    for (const name of batch) this.iconCell(pending.grid, name);
    if (pending.icons.length === 0) this.pending = null;
  }

  private iconCell(grid: HTMLElement, name: string): void {
    const cell = grid.createEl("button", {
      cls: "gs-appearance-icon",
      attr: { type: "button", "aria-label": name, title: name, "data-icon": name },
    });
    cell.toggleClass("gs-appearance-selected", this.current.icon === name);
    setIcon(cell, name);
    cell.addEventListener("click", () => this.apply({ icon: name }));
  }

  private syncIconSelection(): void {
    const scroll = this.iconScrollEl;
    if (!scroll) return;
    for (const cell of Array.from(scroll.querySelectorAll<HTMLElement>(".gs-appearance-icon"))) {
      cell.toggleClass("gs-appearance-selected", cell.dataset.icon === this.current.icon);
    }
  }

  private reset(): void {
    this.apply({ icon: DEFAULT_SESSION_ICON, color: undefined });
  }

  /** Stores the change, tells the caller, and updates what shows it. */
  private apply(change: Partial<SessionAppearance>): void {
    this.current = { ...this.current, ...change };
    if (change.color === undefined && "color" in change) delete this.current.color;
    this.onChange({ ...this.current });
    this.syncColors();
    if ("icon" in change) this.syncIconSelection();
  }
}

/** How many icons are drawn at a time as the grid scrolls. */
const ICON_BATCH = 160;

/** What is said under the results: that nothing matched, or that typing narrows them. */
function searchNote(total: number): string {
  return total === 0 ? "No icon matches. Try a shorter or a different word." : "";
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

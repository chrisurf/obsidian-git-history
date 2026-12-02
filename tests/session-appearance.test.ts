// @vitest-environment node
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import {
  CUSTOM_COLOR_CLASS,
  CUSTOM_COLOR_VAR,
  DEFAULT_SESSION_ICON,
  colorProps,
  isCustomColor,
  isPresetColor,
  normalizeHexColor,
  sessionColor,
  ICONS_PER_ROW,
  SESSION_COLORS,
  SESSION_ICONS,
  allIcons,
  availableIcons,
  colorClass,
  iconId,
  isKnownIcon,
  isSessionColor,
  nextColor,
  resolveIcon,
  searchIcons,
} from "../src/terminal/session-appearance";

const css = readFileSync(fileURLToPath(new URL("../styles.css", import.meta.url)), "utf8");

describe("session palette", () => {
  it("offers the default icon as one of the choices", () => {
    expect(SESSION_ICONS).toContain(DEFAULT_SESSION_ICON);
  });

  it("has no duplicate icons", () => {
    expect(new Set(SESSION_ICONS).size).toBe(SESSION_ICONS.length);
  });

  /**
   * The pool is grouped by subject, eight to a line, and the picker's grid is
   * eight columns wide. A pool that is not a whole number of lines — or a grid
   * that is not eight wide — breaks the grouping into a run of glyphs again,
   * silently, because nothing about it looks wrong.
   */
  it("fills whole lines of the picker's grid", () => {
    expect(SESSION_ICONS.length % ICONS_PER_ROW).toBe(0);
    expect(css).toContain(`grid-template-columns: repeat(${ICONS_PER_ROW}, 1fr)`);
  });

  /**
   * A session is named after the work in it, and that work is rarely about the
   * terminal. One icon from each area the pool is meant to cover, so a pool
   * that quietly drifts back to one subject fails here.
   */
  it("covers the areas the work comes from, not just the shell", () => {
    for (const icon of [
      "terminal",
      "bot",
      "mail",
      "calendar",
      "file-spreadsheet",
      "folder",
      "presentation",
      "headphones",
      "briefcase",
      "banknote",
      "globe",
      "plane",
    ]) {
      expect(SESSION_ICONS, `${icon} is missing from the pool`).toContain(icon);
    }
  });

  it("names a class only for a colour the stylesheet knows", () => {
    expect(colorClass("green")).toBe("gs-terminal-color-green");
    expect(colorClass("chartreuse")).toBeNull();
    expect(colorClass(undefined)).toBeNull();
  });

  it("recognises exactly the palette", () => {
    expect(isSessionColor("pink")).toBe(true);
    expect(isSessionColor("")).toBe(false);
    expect(isSessionColor(undefined)).toBe(false);
  });

  /**
   * The tint reaches the strip through a class, so a colour without a rule is
   * a colour that silently does nothing. Both places the class is used have to
   * carry it: the strip tab and the modal's swatch.
   */
  it("has a stylesheet rule for every colour", () => {
    for (const color of SESSION_COLORS) {
      expect(css).toContain(`.gs-terminal-tab.gs-terminal-color-${color.id}`);
      expect(css).toContain(`.gs-appearance-color.gs-terminal-color-${color.id}`);
      expect(css).toContain(
        `.gs-appearance-icon-scroll.gs-terminal-color-${color.id} .gs-appearance-icon`,
      );
    }
  });

  it("uses Obsidian's own theme variables so both themes stay right", () => {
    for (const color of SESSION_COLORS) {
      expect(css).toContain(`var(--color-${color.id})`);
    }
  });
});

describe("automatic colours", () => {
  it("hands out the first colour to the first session", () => {
    expect(nextColor([])).toBe(SESSION_COLORS[0].id);
  });

  it("skips colours already on screen", () => {
    expect(nextColor([SESSION_COLORS[0].id])).toBe(SESSION_COLORS[1].id);
    expect(nextColor([SESSION_COLORS[1].id])).toBe(SESSION_COLORS[0].id);
  });

  it("ignores sessions left at the default colour", () => {
    expect(nextColor([undefined, undefined])).toBe(SESSION_COLORS[0].id);
  });

  it("ignores a stored value that is not in the palette", () => {
    expect(nextColor(["chartreuse"])).toBe(SESSION_COLORS[0].id);
  });

  it("wraps around once every colour is taken instead of running out", () => {
    const all = SESSION_COLORS.map((c) => c.id);
    expect(isSessionColor(nextColor(all))).toBe(true);
  });

  it("gives eight sessions eight distinct colours", () => {
    const used: string[] = [];
    for (let i = 0; i < SESSION_COLORS.length; i++) used.push(nextColor(used));
    expect(new Set(used).size).toBe(SESSION_COLORS.length);
  });
});

describe("icons the running Obsidian knows", () => {
  it("keeps the whole pool when there is no registry to check against", () => {
    expect(availableIcons()).toEqual(SESSION_ICONS);
    expect(availableIcons([])).toEqual(SESSION_ICONS);
  });

  it("accepts both the bare and the lucide-prefixed spelling", () => {
    expect(availableIcons(["terminal", "lucide-bug"])).toEqual(["terminal", "bug"]);
  });

  it("drops an icon the app no longer registers", () => {
    const known = SESSION_ICONS.filter((i) => i !== "palmtree").map((i) => `lucide-${i}`);
    expect(availableIcons(known)).not.toContain("palmtree");
    expect(availableIcons(known)).toContain("terminal");
  });

  /**
   * A registry that matches nothing is a naming change on Obsidian's side, not
   * forty deleted icons — an empty picker would be the worse guess.
   */
  it("falls back to the pool when the registry matches nothing at all", () => {
    expect(availableIcons(["something-else-entirely"])).toEqual(SESSION_ICONS);
  });
});

describe("custom colours", () => {
  it("accepts a hex colour however it is typed, and stores one spelling", () => {
    expect(normalizeHexColor("#A1B2C3")).toBe("#a1b2c3");
    expect(normalizeHexColor("a1b2c3")).toBe("#a1b2c3");
    expect(normalizeHexColor(" #abc ")).toBe("#aabbcc");
  });

  it("refuses what is not a colour", () => {
    for (const value of ["", "#12345", "#1234567", "#ggg000", "red", "rgb(1,2,3)", undefined]) {
      expect(normalizeHexColor(value), String(value)).toBeNull();
    }
  });

  it("stores a palette colour as it is, a hex normalised, and nothing else", () => {
    expect(sessionColor("green")).toBe("green");
    expect(sessionColor("#FF8800")).toBe("#ff8800");
    expect(sessionColor("chartreuse")).toBeUndefined();
    expect(sessionColor(undefined)).toBeUndefined();
  });

  it("knows the stored form of both kinds", () => {
    expect(isSessionColor("#ff8800")).toBe(true);
    expect(isCustomColor("#ff8800")).toBe(true);
    expect(isCustomColor("#FF8800")).toBe(false);
    expect(isPresetColor("#ff8800")).toBe(false);
  });

  /** The tint stays a class; only the value travels, in a CSS variable. */
  it("paints a custom colour through one class and a variable", () => {
    expect(colorClass("#ff8800")).toBe(CUSTOM_COLOR_CLASS);
    expect(colorProps("#ff8800")).toEqual({ [CUSTOM_COLOR_VAR]: "#ff8800" });
    expect(colorProps("red")).toEqual({ [CUSTOM_COLOR_VAR]: "" });
    expect(colorProps(undefined)).toEqual({ [CUSTOM_COLOR_VAR]: "" });
  });

  it("has stylesheet rules that read the variable wherever a tint is shown", () => {
    for (const where of [
      ".gs-terminal-tab",
      ".gs-appearance-color",
      ".gs-appearance-icon-scroll",
    ]) {
      expect(css).toContain(`${where}.${CUSTOM_COLOR_CLASS}`);
    }
    expect(css).toContain(`var(${CUSTOM_COLOR_VAR})`);
  });

  it("does not count a custom colour as taking a palette colour", () => {
    expect(nextColor(["#ff0000"])).toBe(SESSION_COLORS[0].id);
  });
});

describe("the full icon library", () => {
  const known = ["lucide-rocket", "lucide-bar-chart", "lucide-flowchart", "custom-icon", "rocket"];

  it("stores Lucide icons by their bare name, and others as they are", () => {
    expect(iconId("lucide-rocket")).toBe("rocket");
    expect(iconId("custom-icon")).toBe("custom-icon");
    expect(allIcons(known)).toEqual(["bar-chart", "custom-icon", "flowchart", "rocket"]);
  });

  it("finds names that contain every word typed, the closest first", () => {
    expect(searchIcons("chart", known).matches).toEqual(["bar-chart", "flowchart"]);
    expect(searchIcons("bar chart", known).matches).toEqual(["bar-chart"]);
    expect(searchIcons("ROCKET", known).matches).toEqual(["rocket"]);
    expect(searchIcons("   ", known)).toEqual({ matches: [], total: 0 });
  });

  it("caps what it hands back but counts everything that matched", () => {
    const many = Array.from({ length: 10 }, (_, i) => `lucide-chart-${i}`);
    const found = searchIcons("chart", many, 4);
    expect(found.matches).toHaveLength(4);
    expect(found.total).toBe(10);
  });

  it("accepts any icon the running Obsidian registers, not just the pool", () => {
    expect(isKnownIcon("rocket", known)).toBe(true);
    expect(isKnownIcon("custom-icon", known)).toBe(true);
    expect(isKnownIcon("missing", known)).toBe(false);
    expect(isKnownIcon("", known)).toBe(false);
  });

  it("trusts a stored icon when there is no registry to ask", () => {
    expect(isKnownIcon("anything", [])).toBe(true);
  });

  /** A release that renames or drops an icon leaves an empty box otherwise. */
  it("falls back to the default for an icon that disappeared", () => {
    expect(resolveIcon("rocket", known)).toBe("rocket");
    expect(resolveIcon("gone-in-a-later-release", known)).toBe(DEFAULT_SESSION_ICON);
  });
});

import { hexToHsv, hsvToHex } from "../src/terminal/session-appearance";

describe("the colour picker's colour model", () => {
  it("turns a point in the picker into hex", () => {
    expect(hsvToHex({ h: 0, s: 1, v: 1 })).toBe("#ff0000");
    expect(hsvToHex({ h: 120, s: 1, v: 1 })).toBe("#00ff00");
    expect(hsvToHex({ h: 240, s: 1, v: 0.5 })).toBe("#000080");
    expect(hsvToHex({ h: 200, s: 0, v: 1 })).toBe("#ffffff");
    expect(hsvToHex({ h: 360, s: 1, v: 1 })).toBe("#ff0000");
  });

  it("finds a hex colour in the picker again", () => {
    for (const hex of ["#ff7a59", "#3366ff", "#12ab34", "#808080", "#000000"]) {
      const hsv = hexToHsv(hex);
      expect(hsv && hsvToHex(hsv)).toBe(hex);
    }
    expect(hexToHsv("#0f0")).toEqual({ h: 120, s: 1, v: 1 });
    expect(hexToHsv("nope")).toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The appearance sheet against a registry the size of Obsidian's: the pool
 * while nothing is typed, matches from everything once something is, and never
 * more than a grid's worth drawn at once.
 */

const registry = vi.hoisted(() => ({ ids: [] as string[] }));

vi.mock("obsidian", async (importOriginal) => {
  const original = await importOriginal<typeof import("./mocks/obsidian")>();
  return {
    ...original,
    getIconIds: () => registry.ids,
    // The shared mock's Modal has no modalEl; the sheet puts its class on it.
    Modal: class extends original.Modal {
      modalEl = document.createElement("div");
    },
  };
});

import { SessionAppearanceModal } from "../src/components/session-appearance-modal";
import type { SessionAppearance } from "../src/components/session-appearance-modal";
import { ICON_SEARCH_LIMIT, SESSION_ICONS } from "../src/terminal/session-appearance";

/** A registry shaped like Obsidian's: every Lucide icon, prefixed. */
const LUCIDE = [
  ...SESSION_ICONS,
  "rocket",
  "bar-chart-3",
  "line-chart",
  "flowchart",
  "pie-chart",
  ...Array.from({ length: 300 }, (_, i) => `shape-${i}`),
].map((id) => `lucide-${id}`);

function open(start: SessionAppearance = { icon: "terminal" }) {
  const changes: SessionAppearance[] = [];
  const modal = new SessionAppearanceModal({} as never, "zsh", start, (a) => changes.push(a));
  modal.open();
  const root = modal.contentEl;
  const search = root.querySelector<HTMLInputElement>(".gs-appearance-icon-search");
  if (!search) throw new Error("no search field");
  const type = (text: string): void => {
    search.value = text;
    search.dispatchEvent(new Event("input"));
  };
  const icons = (): string[] =>
    Array.from(root.querySelectorAll(".gs-appearance-icon")).map(
      (el) => el.getAttribute("aria-label") ?? "",
    );
  const text = (cls: string): string => root.querySelector(cls)?.textContent ?? "";
  return { root, type, icons, text, changes };
}

beforeEach(() => {
  registry.ids = LUCIDE;
});

describe("the icon search", () => {
  it("shows the curated pool as suggestions while nothing is typed", () => {
    const sheet = open();
    expect(sheet.text(".gs-appearance-icon-label")).toBe("Suggested");
    expect(sheet.icons()).toEqual([...SESSION_ICONS]);
  });

  it("finds an icon from the full library that is not in the pool", () => {
    const sheet = open();
    sheet.type("rocket");
    expect(sheet.text(".gs-appearance-icon-label")).toBe("Matches");
    expect(sheet.icons()).toEqual(["rocket"]);
  });

  it("matches on the words of a name, best first", () => {
    const sheet = open();
    sheet.type("chart");
    const found = sheet.icons();
    expect(found).toContain("flowchart");
    expect(found.indexOf("bar-chart")).toBeLessThan(found.indexOf("flowchart"));
  });

  /** Drawing every icon on a keystroke is what would make the sheet slow. */
  it("draws at most a grid's worth and says that typing narrows it", () => {
    const sheet = open();
    sheet.type("shape");
    expect(sheet.icons()).toHaveLength(ICON_SEARCH_LIMIT);
    expect(sheet.text(".gs-appearance-icon-note")).toContain(`of 300`);
  });

  it("says so when nothing matches", () => {
    const sheet = open();
    sheet.type("no-such-glyph");
    expect(sheet.icons()).toEqual([]);
    expect(sheet.text(".gs-appearance-icon-note")).toMatch(/no icon matches/i);
  });

  it("goes back to the suggestions once the field is cleared", () => {
    const sheet = open();
    sheet.type("rocket");
    sheet.type("  ");
    expect(sheet.icons()).toEqual([...SESSION_ICONS]);
  });

  it("hands a picked icon from the full library to the session", () => {
    const sheet = open();
    sheet.type("rocket");
    sheet.root.querySelector<HTMLElement>(".gs-appearance-icon")?.click();
    expect(sheet.changes.at(-1)).toEqual({ icon: "rocket" });
  });
});

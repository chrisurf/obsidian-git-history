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
import { SESSION_ICONS } from "../src/terminal/session-appearance";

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
  const labels = (): string[] =>
    Array.from(root.querySelectorAll(".gs-appearance-icon-label")).map(
      (el) => el.textContent ?? "",
    );
  const scroll = root.querySelector<HTMLElement>(".gs-appearance-icon-scroll");
  if (!scroll) throw new Error("no icon scroll box");
  return { root, type, icons, text, labels, scroll, changes };
}

beforeEach(() => {
  registry.ids = LUCIDE;
});

describe("the custom colour", () => {
  const controls = (root: HTMLElement) => {
    const hue = root.querySelector<HTMLInputElement>(".gs-cp-hue");
    const area = root.querySelector<HTMLElement>(".gs-cp-area");
    const hex = root.querySelector<HTMLInputElement>(".gs-appearance-color-hex");
    const swatch = root.querySelector<HTMLElement>(".gs-appearance-color-custom");
    if (!hue || !area || !hex || !swatch) throw new Error("no custom colour controls");
    return { hue, area, hex, swatch };
  };

  it("applies a colour from the hue slider, stored as hex", () => {
    const sheet = open({ icon: "terminal", color: "#ff0000" });
    const { hue, swatch } = controls(sheet.root);
    hue.value = "240";
    hue.dispatchEvent(new Event("input"));
    expect(sheet.changes.at(-1)).toEqual({ icon: "terminal", color: "#0000ff" });
    expect(swatch.hasClass("gs-appearance-selected")).toBe(true);
    expect(swatch.style.getPropertyValue("--gs-session-color")).toBe("#0000ff");
  });

  it("picks saturation and brightness where the field is clicked", () => {
    const sheet = open({ icon: "terminal", color: "#ff0000" });
    const { area } = controls(sheet.root);
    area.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
    area.dispatchEvent(new PointerEvent("pointerdown", { clientX: 0, clientY: 0, bubbles: true }));
    expect(sheet.changes.at(-1)?.color).toBe("#ffffff");
    area.dispatchEvent(
      new PointerEvent("pointermove", { clientX: 100, clientY: 50, bubbles: true }),
    );
    expect(sheet.changes.at(-1)?.color).toBe("#800000");
    expect(area.style.getPropertyValue("--gs-cp-y")).toBe("50%");
  });

  it("applies a typed hex once it is one, and flags one that is not", () => {
    const sheet = open();
    const { hex } = controls(sheet.root);
    hex.value = "#36";
    hex.dispatchEvent(new Event("input"));
    expect(sheet.changes).toEqual([]);
    expect(hex.hasClass("gs-appearance-color-hex-invalid")).toBe(true);

    hex.value = "#36f";
    hex.dispatchEvent(new Event("input"));
    expect(sheet.changes.at(-1)?.color).toBe("#3366ff");
    expect(hex.hasClass("gs-appearance-color-hex-invalid")).toBe(false);
  });

  it("tints the icon grid with the custom colour", () => {
    const sheet = open({ icon: "terminal", color: "#3366ff" });
    expect(sheet.scroll.hasClass("gs-terminal-color-custom")).toBe(true);
    expect(sheet.scroll.style.getPropertyValue("--gs-session-color")).toBe("#3366ff");
    expect(controls(sheet.root).hex.value).toBe("#3366ff");
  });

  it("lets go of the custom colour when a palette colour is picked", () => {
    const sheet = open({ icon: "terminal", color: "#3366ff" });
    sheet.root.querySelector<HTMLElement>('[aria-label="Green"]')?.click();
    const { swatch, hex } = controls(sheet.root);
    expect(sheet.changes.at(-1)?.color).toBe("green");
    expect(swatch.hasClass("gs-appearance-selected")).toBe(false);
    expect(hex.value).toBe("");
  });
});

describe("the icon search", () => {
  it("shows the curated pool, then every icon, while nothing is typed", () => {
    const sheet = open();
    expect(sheet.labels()).toEqual(["Suggested", `All icons (${LUCIDE.length})`]);
    expect(sheet.icons().slice(0, SESSION_ICONS.length)).toEqual([...SESSION_ICONS]);
    expect(sheet.icons().length).toBeGreaterThan(SESSION_ICONS.length);
  });

  /** Drawing the whole library at once is what would make the sheet slow. */
  it("draws the library a batch at a time as the grid scrolls to its end", () => {
    const sheet = open();
    const first = sheet.icons().length;
    expect(first).toBeLessThan(SESSION_ICONS.length + LUCIDE.length);
    for (let i = 0; i < 10; i++) sheet.scroll.dispatchEvent(new Event("scroll"));
    expect(sheet.icons()).toHaveLength(SESSION_ICONS.length + LUCIDE.length);
  });

  it("finds an icon from the full library that is not in the pool", () => {
    const sheet = open();
    sheet.type("rocket");
    expect(sheet.labels()).toEqual(["Matches (1)"]);
    expect(sheet.icons()).toEqual(["rocket"]);
  });

  it("matches on the words of a name, best first", () => {
    const sheet = open();
    sheet.type("chart");
    const found = sheet.icons();
    expect(found).toContain("flowchart");
    expect(found.indexOf("bar-chart")).toBeLessThan(found.indexOf("flowchart"));
  });

  it("lists every match, however many", () => {
    const sheet = open();
    sheet.type("shape");
    for (let i = 0; i < 5; i++) sheet.scroll.dispatchEvent(new Event("scroll"));
    expect(sheet.icons()).toHaveLength(300);
    expect(sheet.labels()).toEqual(["Matches (300)"]);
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
    expect(sheet.labels()[0]).toBe("Suggested");
  });

  it("hands a picked icon from the full library to the session", () => {
    const sheet = open();
    sheet.type("rocket");
    sheet.root.querySelector<HTMLElement>(".gs-appearance-icon")?.click();
    expect(sheet.changes.at(-1)).toEqual({ icon: "rocket" });
  });
});

// @vitest-environment node
import { describe, it, expect } from "vitest";
import { clampColumnWidth, columnCssProps, COLUMNS } from "../src/utils/column-widths";

describe("graph column widths", () => {
  it("keeps a dragged width within the column's bounds", () => {
    expect(clampColumnWidth("author", 10)).toBe(COLUMNS.author.min);
    expect(clampColumnWidth("author", 10_000)).toBe(COLUMNS.author.max);
    expect(clampColumnWidth("author", 151.6)).toBe(152);
    expect(clampColumnWidth("author", Number.NaN)).toBe(COLUMNS.author.initial);
  });

  it("turns saved widths into CSS variables and skips what it does not know", () => {
    expect(
      columnCssProps({ ref: 200, author: 5, bogus: 300, hash: "x" as unknown as number }),
    ).toEqual({
      "--gs-ref-col-width": "200px",
      "--gs-author-col-width": `${COLUMNS.author.min}px`,
    });
    expect(columnCssProps(undefined)).toEqual({});
  });
});

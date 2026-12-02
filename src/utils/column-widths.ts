/**
 * The graph table's resizable columns: which there are, how wide they start,
 * and how narrow or wide a drag may make them.
 *
 * Widths live in CSS custom properties on the view, so a header cell and
 * every row cell under it follow one value, and the graph layer — positioned
 * after the branch/tag column — moves with it without a re-render.
 */

export type ResizableColumn = "ref" | "author" | "files" | "date" | "hash";

interface ColumnSpec {
  cssVar: string;
  initial: number;
  min: number;
  max: number;
}

export const COLUMNS: Record<ResizableColumn, ColumnSpec> = {
  ref: { cssVar: "--gs-ref-col-width", initial: 140, min: 60, max: 480 },
  author: { cssVar: "--gs-author-col-width", initial: 100, min: 50, max: 320 },
  files: { cssVar: "--gs-files-col-width", initial: 50, min: 36, max: 160 },
  date: { cssVar: "--gs-date-col-width", initial: 65, min: 44, max: 220 },
  hash: { cssVar: "--gs-hash-col-width", initial: 55, min: 44, max: 360 },
};

export function isResizableColumn(key: string): key is ResizableColumn {
  return Object.prototype.hasOwnProperty.call(COLUMNS, key);
}

/** A width within the column's bounds, in whole pixels. */
export function clampColumnWidth(column: ResizableColumn, width: number): number {
  const { min, max } = COLUMNS[column];
  if (!Number.isFinite(width)) return COLUMNS[column].initial;
  return Math.round(Math.min(max, Math.max(min, width)));
}

/**
 * The CSS properties for saved widths. Unknown keys and nonsense values from
 * an older or hand-edited data.json are skipped rather than trusted.
 */
export function columnCssProps(saved: Record<string, number> | undefined): Record<string, string> {
  const props: Record<string, string> = {};
  for (const [key, value] of Object.entries(saved ?? {})) {
    if (!isResizableColumn(key) || typeof value !== "number") continue;
    props[COLUMNS[key].cssVar] = `${clampColumnWidth(key, value)}px`;
  }
  return props;
}

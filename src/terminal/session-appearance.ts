/**
 * The icons and colours a terminal session can be marked with.
 *
 * VS Code lets a terminal tab pick any codicon and one of the eight non-bright
 * ANSI colours, which is what makes a wall of identical `>_` icons readable
 * again. The same idea here, with the whole of Lucide behind it: Obsidian ships
 * every Lucide icon (ISC licence) and reports them through `getIconIds()`, so
 * any of them can mark a session without the plugin carrying a single glyph.
 *
 * A grid of well over a thousand icons is not a picker, though, so the modal
 * leads with a curated pool — most sessions are marked with one glance at it —
 * and searches the full library by name only once something is typed. What the
 * pool is curated *for* is the work, not the tool — see the list below.
 *
 * Pure data, no DOM — the view turns it into elements, the modal into a grid.
 */

/** Icon a session shows until someone picks another one. */
export const DEFAULT_SESSION_ICON = "terminal";

/**
 * The pool the picker offers, in the five rows the grid draws it in.
 *
 * A terminal session is named after the work in it, and that work is rarely
 * about the terminal: it is the mail run, the month-end spreadsheet, the
 * deployment, the trip. The first pool was two dozen glyphs from one world —
 * bug, flame, ghost — which left everything else to be marked with a bookmark
 * and remembered. These are eight icons from each of five areas instead, so
 * whatever a session is for, something in the grid says it.
 *
 * Eight per line is exactly the picker's grid, so every line of the grid is
 * one subject and the eye can go to the right neighbourhood before it starts
 * looking at glyphs. `SESSION_ICONS.length % 8 === 0` is therefore a rule, not
 * a coincidence.
 *
 * Every name is a Lucide icon, which is the set Obsidian registers in full.
 * `availableIcons()` still filters the list at runtime for the case where a
 * future release renames one — an empty box in the strip is worse than a
 * slightly shorter pool.
 */
export const SESSION_ICONS: readonly string[] = [
  // Shell, builds, automation — including the pipeline and the agent.
  "terminal",
  "code-2",
  "bug",
  "git-branch",
  "workflow",
  "server",
  "database",
  "bot",

  // Mail, meetings, the people on the other end.
  "mail",
  "inbox",
  "send",
  "message-square",
  "calendar",
  "users",
  "phone",
  "video",

  // Documents, and what is done with them.
  "file-text",
  "file-spreadsheet",
  "file-badge-2",
  "clipboard-list",
  "folder",
  "archive",
  "paperclip",
  "printer",

  // Presenting, recording, reporting.
  "presentation",
  "bar-chart",
  "image",
  "headphones",
  "mic",
  "music",
  "megaphone",
  "lightbulb",

  // The business, the world it is in, and being out of the office.
  "briefcase",
  "building-2",
  "landmark",
  "banknote",
  "globe",
  "languages",
  "plane",
  "palmtree",
];

/** How many icons the picker puts on one line; the pool is grouped in these. */
export const ICONS_PER_ROW = 8;

/** A colour a session icon can be tinted with. `id` is what gets stored. */
export interface SessionColor {
  id: string;
  label: string;
}

/**
 * Obsidian's own accent colours rather than VS Code's ANSI names.
 *
 * They are theme variables (`--color-red` and friends), so a session marked
 * "red" follows whatever the vault's theme calls red and keeps working in both
 * light and dark mode — a hardcoded hex would only look right in one of them.
 */
export const SESSION_COLORS: readonly SessionColor[] = [
  { id: "red", label: "Red" },
  { id: "orange", label: "Orange" },
  { id: "yellow", label: "Yellow" },
  { id: "green", label: "Green" },
  { id: "cyan", label: "Cyan" },
  { id: "blue", label: "Blue" },
  { id: "purple", label: "Purple" },
  { id: "pink", label: "Pink" },
];

/** Class for a colour picked freely; the colour itself travels in {@link CUSTOM_COLOR_VAR}. */
export const CUSTOM_COLOR_CLASS = "gs-terminal-color-custom";
/** CSS variable the stylesheet reads a custom colour from. */
export const CUSTOM_COLOR_VAR = "--gs-session-color";

/** One of the palette's named colours. */
export function isPresetColor(id: string | undefined): boolean {
  return SESSION_COLORS.some((c) => c.id === id);
}

/** A custom colour in the one form it is stored in: `#rrggbb`, lower case. */
export function isCustomColor(id: string | undefined): boolean {
  return id !== undefined && /^#[0-9a-f]{6}$/.test(id);
}

/**
 * A colour as typed — `#RRGGBB`, `#rgb`, with or without the `#` — in the form
 * it is stored in, or null for anything that is not a colour.
 */
export function normalizeHexColor(value: string | undefined): string | null {
  const hex = (value ?? "").trim().toLowerCase().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
  if (/^[0-9a-f]{3}$/.test(hex)) return `#${[...hex].map((c) => c + c).join("")}`;
  return null;
}

/**
 * What a session stores for a requested colour: a palette id as it is, a
 * custom colour normalised, and nothing for anything else — the stylesheet has
 * no rule for it, and a stored value that paints nothing is a silent bug.
 */
export function sessionColor(value: string | undefined): string | undefined {
  if (isPresetColor(value)) return value;
  return normalizeHexColor(value) ?? undefined;
}

export function isSessionColor(id: string | undefined): boolean {
  return isPresetColor(id) || isCustomColor(id);
}

/**
 * CSS class carrying a session's tint. Colours never go in as inline styles:
 * a palette colour has a rule of its own, and a custom one a rule that reads
 * the colour from {@link CUSTOM_COLOR_VAR}, which {@link colorProps} sets.
 */
export function colorClass(id: string | undefined): string | null {
  if (isPresetColor(id)) return `gs-terminal-color-${id}`;
  return isCustomColor(id) ? CUSTOM_COLOR_CLASS : null;
}

/**
 * The CSS variable for a custom colour, for `setCssProps`. Every other colour
 * clears it, so an element that changes from custom to a palette colour does
 * not keep the old value around.
 */
export function colorProps(id: string | undefined): Record<string, string> {
  return { [CUSTOM_COLOR_VAR]: isCustomColor(id) && id !== undefined ? id : "" };
}

/**
 * The next colour when sessions are coloured automatically.
 *
 * Walks the palette in order and skips what is already on screen, so opening
 * four shells gives four distinct colours instead of rolling the dice; only
 * once every colour is taken does it wrap around and start repeating.
 */
export function nextColor(used: readonly (string | undefined)[]): string {
  const taken = new Set(used.filter(isPresetColor));
  const free = SESSION_COLORS.find((c) => !taken.has(c.id));
  if (free) return free.id;
  return SESSION_COLORS[used.length % SESSION_COLORS.length].id;
}

/** How many search results the picker draws at most; typing narrows the rest. */
export const ICON_SEARCH_LIMIT = 96;

/**
 * An icon id as the session stores it: Lucide's without the `lucide-` prefix
 * `getIconIds` reports, since `setIcon` takes the bare name and the pool is
 * written that way. Icons other plugins register keep their own id.
 */
export function iconId(id: string): string {
  return id.startsWith("lucide-") ? id.slice("lucide-".length) : id;
}

/** Every icon the running Obsidian offers, once each, in a stable order. */
export function allIcons(known: readonly string[]): string[] {
  return [...new Set(known.map(iconId))].sort();
}

export interface IconSearch {
  /** The matches to draw, best first, at most `limit` of them. */
  matches: string[];
  /** How many icons matched in all. */
  total: number;
}

/**
 * The icons whose name contains every word typed, best first.
 *
 * Icon names are hyphenated words ("bar-chart-3", "file-spreadsheet"), so the
 * query is split the same way and each word has to occur somewhere in the
 * name. An exact name ranks first, then names in which every word starts a
 * part of the name ("chart" in "bar-chart"), then the rest — so "chart" finds
 * the charts before it finds "flowchart", and finds both.
 */
export function searchIcons(
  query: string,
  known: readonly string[],
  limit = ICON_SEARCH_LIMIT,
): IconSearch {
  const words = query
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean);
  if (words.length === 0) return { matches: [], total: 0 };

  const exact = words.join("-");
  const ranked: { id: string; rank: number }[] = [];
  for (const id of allIcons(known)) {
    if (!words.every((word) => id.includes(word))) continue;
    ranked.push({ id, rank: matchRank(id, words, exact) });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.id.length - b.id.length || a.id.localeCompare(b.id));
  return { matches: ranked.slice(0, limit).map((r) => r.id), total: ranked.length };
}

function matchRank(id: string, words: readonly string[], exact: string): number {
  if (id === exact) return 0;
  const parts = id.split("-");
  return words.every((word) => parts.some((part) => part.startsWith(word))) ? 1 : 2;
}

/**
 * Whether the running Obsidian can draw this icon. Without a registry to ask —
 * an empty list — every id is taken on trust, the same way the pool is.
 */
export function isKnownIcon(id: string, known: readonly string[]): boolean {
  if (id.trim() === "") return false;
  if (known.length === 0) return true;
  return known.includes(id) || known.includes(`lucide-${id}`);
}

/**
 * The icon to draw for a stored id: the id itself while Obsidian still has it,
 * the default once a release has renamed or dropped it — an empty box in the
 * strip says nothing about the session.
 */
export function resolveIcon(id: string, known: readonly string[]): string {
  return isKnownIcon(id, known) ? id : DEFAULT_SESSION_ICON;
}

/**
 * The pool minus anything the running Obsidian does not know about.
 *
 * `getIconIds` reports Lucide icons with a `lucide-` prefix; older builds
 * report both spellings, and a build without the function at all gets the
 * whole pool on trust.
 */
export function availableIcons(known?: readonly string[]): readonly string[] {
  if (!known?.length) return SESSION_ICONS;
  const ids = new Set(known);
  const filtered = SESSION_ICONS.filter((i) => ids.has(i) || ids.has(`lucide-${i}`));
  // A registry that matches nothing is a naming change, not two dozen missing
  // icons: fall back to the full pool rather than showing an empty picker.
  return filtered.length ? filtered : SESSION_ICONS;
}

/** A colour as the picker holds it: hue 0–360, saturation and value 0–1. */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

/** The `#rrggbb` for a point in the picker. */
export function hsvToHex({ h, s, v }: Hsv): string {
  const hue = (((h % 360) + 360) % 360) / 60;
  const clamp = (n: number): number => Math.min(1, Math.max(0, n));
  const sat = clamp(s);
  const val = clamp(v);
  const channel = (n: number): string => {
    const k = (n + hue) % 6;
    const c = val - val * sat * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(c * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

/**
 * Where a hex colour sits in the picker, or null for anything that is not one.
 * Grey has no hue of its own; it comes back as 0 and the caller keeps the hue
 * the slider was on.
 */
export function hexToHsv(value: string): Hsv | null {
  const hex = normalizeHexColor(value);
  if (!hex) return null;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: (h * 60 + 360) % 360, s: max === 0 ? 0 : d / max, v: max };
}

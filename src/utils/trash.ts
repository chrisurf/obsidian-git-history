/**
 * Removing new files the way Obsidian removes files.
 *
 * Discarding a file git does not track yet means deleting it. Git can only do
 * that for good (`git clean`), so the plugin hands the file to Obsidian
 * instead: a note goes where the user's "Deleted files" setting sends it —
 * the system trash, the vault's `.trash` folder, or nowhere.
 */
import { normalizePath, TFolder } from "obsidian";
import type { App } from "obsidian";

/**
 * Moves one path to the trash.
 *
 * Files the vault indexes go through `FileManager.trashFile`, which follows
 * the user's setting. Paths outside the index — everything under the config
 * folder — have no `TFile`, so they go to the system trash, and to the
 * vault's own `.trash` folder where the system trash is unavailable. They are
 * never deleted outright.
 */
export async function trashPath(app: App, path: string): Promise<void> {
  const normalized = normalizePath(path);
  const indexed = app.vault.getAbstractFileByPath(normalized);
  if (indexed) {
    await app.fileManager.trashFile(indexed);
    return;
  }
  const adapter = app.vault.adapter;
  if (!(await adapter.trashSystem(normalized))) await adapter.trashLocal(normalized);
}

/** Every folder above a path, nearest first; the vault root is not one. */
function parentDirs(path: string): string[] {
  const dirs: string[] = [];
  let dir = path;
  let slash = dir.lastIndexOf("/");
  while (slash > 0) {
    dir = dir.slice(0, slash);
    dirs.push(dir);
    slash = dir.lastIndexOf("/");
  }
  return dirs;
}

/**
 * Trashes new files, then the folders they leave empty.
 *
 * Git lists a new folder as the files inside it, so discarding "the folder"
 * arrives here as its files. Removing only those would leave a tree of empty
 * folders in the file explorer that git does not show and nothing offers to
 * remove. A folder goes only once it is empty, so a folder that also holds
 * ignored files, or anything else git does not list, stays where it is.
 */
export async function trashNewFiles(app: App, paths: readonly string[]): Promise<void> {
  for (const path of paths) await trashPath(app, path);

  const dirs = [...new Set(paths.flatMap((p) => parentDirs(normalizePath(p))))];
  // Deepest first, so a parent sees its emptied children as gone.
  dirs.sort((a, b) => b.split("/").length - a.split("/").length);
  const adapter = app.vault.adapter;
  for (const dir of dirs) {
    if (!(await adapter.exists(dir))) continue;
    const listed = await adapter.list(dir);
    if (listed.files.length > 0 || listed.folders.length > 0) continue;
    const folder = app.vault.getAbstractFileByPath(dir);
    if (folder instanceof TFolder) await app.fileManager.trashFile(folder);
    else await adapter.rmdir(dir, false);
  }
}

import { describe, it, expect } from "vitest";
import { TFile, TFolder } from "obsidian";
import type { App } from "obsidian";
import { trashNewFiles } from "../src/utils/trash";

/**
 * A disk of plain paths: files and the folders that hold them. Indexed paths
 * are what the vault knows; everything else is reachable only by adapter.
 */
function fakeApp(files: string[], indexed: string[] = []) {
  const disk = new Set(files);
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  const log: string[] = [];
  const remove = (path: string): void => {
    disk.delete(path);
    dirs.delete(path);
  };
  const children = (dir: string): { files: string[]; folders: string[] } => {
    const direct = (p: string): boolean =>
      p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/");
    return { files: [...disk].filter(direct), folders: [...dirs].filter(direct) };
  };
  const app = {
    vault: {
      getAbstractFileByPath: (path: string) => {
        if (!indexed.includes(path)) return null;
        return dirs.has(path) ? new TFolder(path) : new TFile(path);
      },
      adapter: {
        trashSystem: async (path: string) => {
          log.push(`system:${path}`);
          remove(path);
          return true;
        },
        trashLocal: async (path: string) => {
          log.push(`local:${path}`);
          remove(path);
        },
        exists: async (path: string) => disk.has(path) || dirs.has(path),
        list: async (path: string) => children(path),
        rmdir: async (path: string) => {
          log.push(`rmdir:${path}`);
          remove(path);
        },
      },
    },
    fileManager: {
      trashFile: async (f: TFile | TFolder) => {
        log.push(`file:${f.path}`);
        remove(f.path);
      },
    },
  };
  return { app: app as unknown as App, log, dirs };
}

describe("trashNewFiles", () => {
  it("removes the folders a new folder's files leave empty", async () => {
    const { app, log, dirs } = fakeApp(
      ["new/a.md", "new/sub/b.md", "keep/old.md"],
      ["new/a.md", "new/sub/b.md", "new", "new/sub"],
    );

    await trashNewFiles(app, ["new/a.md", "new/sub/b.md"]);

    expect(log).toEqual(["file:new/a.md", "file:new/sub/b.md", "file:new/sub", "file:new"]);
    expect([...dirs]).toEqual(["keep"]);
  });

  it("leaves a folder that still holds something git did not list", async () => {
    const { app, log } = fakeApp(["mixed/new.md", "mixed/ignored.tmp"]);

    await trashNewFiles(app, ["mixed/new.md"]);

    expect(log).toEqual(["system:mixed/new.md"]);
  });

  it("falls back to the vault's trash folder when the system trash refuses", async () => {
    const { app, log } = fakeApp([".obsidian/x.css", ".obsidian/app.json"]);
    (app.vault.adapter as unknown as { trashSystem: () => Promise<boolean> }).trashSystem =
      async () => false;

    await trashNewFiles(app, [".obsidian/x.css"]);

    expect(log).toEqual(["local:.obsidian/x.css"]);
  });
});

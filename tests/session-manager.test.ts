import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * The manager's side of a session closed while it is starting: the startup
 * directory. close() discards it, but a start that was still on its way wrote
 * it again afterwards, and that one was never removed.
 */

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Platform: { isMacOS: true, isWin: false },
}));

const created = vi.hoisted(() => [] as { launch: () => Promise<unknown>; disposed: boolean }[]);
vi.mock("../src/terminal/terminal-session", () => ({
  TerminalSession: class {
    disposed = false;
    exited = false;
    constructor(_id: string, _parent: HTMLElement, opts: { launch: () => Promise<unknown> }) {
      created.push(Object.assign(this, { launch: opts.launch }));
    }
    onStateChange(): void {}
    dispose(): void {
      this.disposed = true;
    }
  },
}));

/** Lets a test hold mkdtemp until it has closed the session. */
const gate = vi.hoisted(() => ({ wait: null as Promise<void> | null, entered: () => {} }));
vi.mock("../src/utils/node-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/utils/node-api")>();
  return {
    ...real,
    mkdtemp: async (prefix: string) => {
      const dir = await real.mkdtemp(prefix);
      gate.entered();
      if (gate.wait) await gate.wait;
      return dir;
    },
  };
});

import { TerminalSessionManager } from "../src/terminal/session-manager";
import type GitHistoryPlugin from "../src/main";

(globalThis as unknown as { activeWindow: Window }).activeWindow = window;

let tmp: string;

function manager(): TerminalSessionManager {
  const plugin = {
    settings: {
      terminalShell: "/bin/zsh",
      terminalStartupScript: "echo hi",
      terminalAutoColor: false,
      terminalPtyBackend: "pipe",
    },
    execEnv: {
      env: () => Promise.resolve({}),
      python: () => Promise.resolve(null),
      perl: () => Promise.resolve(null),
    },
    app: { vault: { adapter: { basePath: "/vault" } } },
  };
  return new TerminalSessionManager(plugin as unknown as GitHistoryPlugin);
}

const ours = (): string[] =>
  readdirSync(tmp).filter((name) => name.startsWith("obsidian-git-history-"));

beforeEach(() => {
  created.length = 0;
  tmp = mkdtempSync(join(tmpdir(), "gh-manager-test-"));
  vi.stubEnv("TMPDIR", tmp);
  return () => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  };
});

describe("a session closed while it is starting", () => {
  it("leaves no startup directory behind when closed before the backend is chosen", async () => {
    const sessions = manager();
    await sessions.create(document.body);
    const launching = created[0].launch();
    sessions.close(sessions.entries[0].id);

    await expect(launching).rejects.toThrow(/closed/);
    expect(ours()).toEqual([]);
  });

  it("removes the directory it was creating when the session was closed", async () => {
    const sessions = manager();
    await sessions.create(document.body);
    let release!: () => void;
    gate.wait = new Promise((r) => (release = r));
    const inside = new Promise<void>((r) => (gate.entered = r));

    const launching = created[0].launch();
    await inside;
    sessions.close(sessions.entries[0].id);
    release();

    await expect(launching).rejects.toThrow(/closed/);
    expect(ours()).toEqual([]);
    gate.wait = null;
    gate.entered = () => {};
  });

  it("still writes one for a session that stays open", async () => {
    const sessions = manager();
    await sessions.create(document.body);
    await created[0].launch();
    const dirs = ours();
    expect(dirs).toHaveLength(1);
    expect(existsSync(join(tmp, dirs[0], "startup.sh"))).toBe(true);
    sessions.disposeAll();
  });
});

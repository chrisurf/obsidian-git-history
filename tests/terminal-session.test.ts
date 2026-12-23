import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The session's lifecycle against a fake shell: when it spawns, which process
 * its events are taken from, and how it ends one.
 *
 * xterm needs a real canvas and layout, which happy-dom has neither of, so it
 * is replaced by a recorder; what is under test is the session's bookkeeping
 * around it, not the drawing.
 */

const platform = vi.hoisted(() => ({ isMacOS: true, isWin: false }));

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Platform: platform,
}));

const terminals = vi.hoisted(() => [] as FakeTerminalShape[]);
interface FakeTerminalShape {
  written: (string | Uint8Array)[];
  callbacks: (() => void)[];
  disposed: boolean;
  options: Record<string, unknown>;
  osc: Map<number, (data: string) => boolean>;
}

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    written: (string | Uint8Array)[] = [];
    callbacks: (() => void)[] = [];
    disposed = false;
    options: Record<string, unknown>;
    unicode = { activeVersion: "" };
    osc = new Map<number, (data: string) => boolean>();
    parser = {
      registerOscHandler: (ident: number, callback: (data: string) => boolean) => {
        this.osc.set(ident, callback);
        return { dispose: () => this.osc.delete(ident) };
      },
    };
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      terminals.push(this);
    }
    loadAddon(): void {}
    attachCustomKeyEventHandler(): void {}
    open(): void {}
    onResize(): void {}
    onData(): void {}
    write(data: string | Uint8Array, callback?: () => void): void {
      if (this.disposed) throw new Error("write on a disposed terminal");
      this.written.push(data);
      if (callback) this.callbacks.push(callback);
    }
    writeln(data: string): void {
      this.write(`${data}\r\n`);
    }
    reset(): void {}
    refresh(): void {}
    focus(): void {}
    getSelection(): string {
      return "";
    }
    dispose(): void {
      this.disposed = true;
    }
  },
}));

const searchCalls = vi.hoisted(() => [] as string[]);
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    dispose(): void {}
    clearDecorations(): void {
      searchCalls.push("clear");
    }
    findNext(term: string, options: { incremental?: boolean; decorations?: unknown }): boolean {
      searchCalls.push(`next:${term}:${options.incremental ? "incremental" : "step"}`);
      return true;
    }
    findPrevious(): boolean {
      return true;
    }
    onDidChangeResults() {
      return { dispose(): void {} };
    }
  },
}));

const spawned = vi.hoisted(() => [] as FakeProcess[]);
vi.mock("../src/utils/node-api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawn: vi.fn(() => {
    const proc = new FakeProcess();
    spawned.push(proc);
    return proc;
  }),
}));

type Listener = (...args: never[]) => void;

class FakeStream {
  listeners: Listener[] = [];
  paused = false;
  on(_event: string, listener: Listener): void {
    this.listeners.push(listener);
  }
  emit(data: Uint8Array | string): void {
    for (const l of this.listeners) (l as (d: Uint8Array | string) => void)(data);
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
}

class FakeProcess {
  stdout = new FakeStream();
  stderr = new FakeStream();
  stdin = {
    written: [] as string[],
    ended: false,
    write(chunk: string): void {
      this.written.push(chunk);
    },
    end(): void {
      this.ended = true;
    },
  };
  signals: (string | undefined)[] = [];
  private handlers = new Map<string, Listener[]>();
  killThrows = false;
  on(event: string, listener: Listener): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener]);
  }
  emit(event: string, value: unknown): void {
    for (const l of this.handlers.get(event) ?? []) (l as (v: unknown) => void)(value);
  }
  kill(signal?: string): boolean {
    if (this.killThrows && signal === "SIGHUP") throw new Error("ENOSYS");
    this.signals.push(signal);
    return true;
  }
}

import { TerminalSession } from "../src/terminal/terminal-session";
import type { SessionLaunch } from "../src/terminal/terminal-session";
import { backendSpec } from "../src/terminal/pty-backend";
import { HANDSHAKE } from "../src/terminal/pty-backend";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function launchWith(id: "python" | "pipe"): SessionLaunch {
  return { spec: backendSpec(id), file: "/bin/zsh", args: ["-il"], attempts: [] };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function makeSession(launch: () => Promise<SessionLaunch>): TerminalSession {
  return new TerminalSession("s1", document.body, {
    cwd: "/tmp",
    theme: { background: "#000000" },
    env: {},
    launch,
    onOpenSettings: () => {},
    onCheckSetup: () => {},
  });
}

beforeEach(() => {
  spawned.length = 0;
  terminals.length = 0;
  searchCalls.length = 0;
  platform.isWin = false;
});

afterEach(() => {
  document.body.empty();
});

describe("a session closed while it is still starting", () => {
  /**
   * Closing a session, "Close others" and unloading the plugin all dispose
   * sessions whose backend may still be resolving. A start that carried on
   * from there spawned a shell nothing would ever end.
   */
  it("never spawns the shell", async () => {
    const pending = deferred<SessionLaunch>();
    const session = makeSession(() => pending.promise);
    session.dispose();
    pending.resolve(launchWith("pipe"));
    await flush();
    expect(spawned).toHaveLength(0);
  });

  it("shows no failure for a launch that gave up because it was closed", async () => {
    let reject!: (e: Error) => void;
    const session = makeSession(() => new Promise<SessionLaunch>((_, r) => (reject = r)));
    session.dispose();
    reject(new Error("closed"));
    await flush();
    expect(document.querySelector(".gs-terminal-error")).toBeNull();
  });

  it("ignores what a process says after the session is gone", async () => {
    const session = makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    const proc = spawned[0];
    session.dispose();
    expect(() => {
      proc.stdout.emit(encode("late output"));
      proc.emit("close", 0);
      proc.emit("error", new Error("late"));
    }).not.toThrow();
  });
});

const shown = (): string =>
  terminals[0].written
    .map((w) => (typeof w === "string" ? w : new TextDecoder().decode(w)))
    .join("");

describe("trying again", () => {
  const retry = (): void => {
    const button = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    if (!button) throw new Error("no retry button");
    button.click();
  };

  /**
   * "Try again" stops the old process but cannot detach what listens to it.
   * Its close arriving late used to be read as the new bridge failing, and
   * killed a handshake that was about to succeed.
   */
  it("does not let the old process's late events reach the new one", async () => {
    makeSession(() => Promise.resolve(launchWith("python")));
    await flush();
    const first = spawned[0];
    first.emit("error", new Error("spawn failed"));
    expect(document.querySelector(".gs-terminal-error")).not.toBeNull();

    retry();
    await flush();
    expect(spawned).toHaveLength(2);
    expect(document.querySelector(".gs-terminal-error")).toBeNull();

    first.emit("close", 1);
    first.stdout.emit(encode("stale"));
    expect(document.querySelector(".gs-terminal-error")).toBeNull();

    spawned[1].stdout.emit(encode(`${HANDSHAKE}prompt$ `));
    expect(shown()).toContain("prompt$ ");
    expect(shown()).not.toContain("stale");
  });
});

/**
 * xterm reads its theme once, at creation; switching Obsidian between light
 * and dark left every open terminal in the old colours, search highlights
 * included.
 */
describe("a theme that changes while the session runs", () => {
  it("reaches the terminal, and repaints a search in place", async () => {
    const session = makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    session.find("needle", { caseSensitive: false, regex: false }, "next");
    searchCalls.length = 0;

    session.setTheme({ background: "hsl(0, 0%, 100%)", foreground: "#000000" });

    expect(terminals[0].options.theme).toEqual({
      background: "hsl(0, 0%, 100%)",
      foreground: "#000000",
    });
    expect(searchCalls).toEqual(["clear", "next:needle:incremental"]);
  });

  it("repaints nothing when nothing is searched", async () => {
    const session = makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    session.setTheme({ background: "#ffffff" });
    expect(searchCalls).toEqual([]);
  });
});

describe("a shell writing faster than the terminal draws", () => {
  it("is paused while xterm has too much waiting, and resumed once it caught up", async () => {
    makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    const proc = spawned[0];
    const terminal = terminals[0];
    terminal.callbacks.length = 0;

    const megabyte = new Uint8Array(1024 * 1024);
    proc.stdout.emit(megabyte);
    expect(proc.stdout.paused).toBe(true);
    expect(proc.stderr.paused).toBe(true);

    for (const done of terminal.callbacks.splice(0)) done();
    expect(proc.stdout.paused).toBe(false);
    expect(proc.stderr.paused).toBe(false);
  });
});

/**
 * libuv has no SIGHUP on Windows and throws for it, which the session used to
 * take for a process that was already gone — leaving cmd or PowerShell
 * running. There the input is closed and the process terminated instead.
 */
describe("ending the shell", () => {
  it("hangs up on macOS and Linux", async () => {
    const session = makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    session.dispose();
    expect(spawned[0].signals).toEqual(["SIGHUP"]);
    expect(spawned[0].stdin.ended).toBe(false);
  });

  it("closes the input and terminates the process on Windows", async () => {
    platform.isWin = true;
    const session = makeSession(() => Promise.resolve(launchWith("pipe")));
    await flush();
    spawned[0].killThrows = true;
    session.dispose();
    expect(spawned[0].stdin.ended).toBe(true);
    expect(spawned[0].signals).toEqual([undefined]);
  });
});

/**
 * Claude Code in fullscreen, vim and tmux take the mouse, so xterm has no
 * selection for Cmd+C; they copy with OSC 52, which the session writes to the
 * clipboard, and Option-drag still selects in the terminal itself.
 */
describe("copying from a program that takes the mouse", () => {
  const copy = (text: string): string => `c;${btoa(text)}`;

  it("lets Option-drag select in the terminal itself", () => {
    makeSession(() => Promise.resolve(launchWith("pipe")));
    expect(terminals[0].options.macOptionClickForcesSelection).toBe(true);
  });

  it("puts what the program copies on the clipboard", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    makeSession(() => Promise.resolve(launchWith("pipe")));
    expect(terminals[0].osc.get(52)?.(copy("git status"))).toBe(true);
    await flush();
    expect(writeText).toHaveBeenCalledWith("git status");
    writeText.mockRestore();
  });

  it("copies nothing while the setting is off, and asks again on every copy", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    let allowed = false;
    new TerminalSession("s1", document.body, {
      cwd: "/tmp",
      theme: { background: "#000000" },
      env: {},
      launch: () => Promise.resolve(launchWith("pipe")),
      onOpenSettings: () => {},
      onCheckSetup: () => {},
      clipboardWriteAllowed: () => allowed,
    });
    const osc = terminals[0].osc.get(52);
    expect(osc?.(copy("first"))).toBe(true);
    allowed = true;
    osc?.(copy("second"));
    await flush();
    expect(writeText.mock.calls).toEqual([["second"]]);
    writeText.mockRestore();
  });
});

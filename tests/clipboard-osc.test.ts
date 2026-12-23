import { describe, it, expect, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import {
  clipboardText,
  handleClipboardWrites,
  MAX_CLIPBOARD_BYTES,
} from "../src/terminal/clipboard-osc";

const b64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("clipboardText", () => {
  it("decodes a write, UTF-8 included", () => {
    expect(clipboardText(`c;${b64("Grüße ✓")}`)).toBe("Grüße ✓");
    expect(clipboardText(`;${b64("no target")}`)).toBe("no target");
    expect(clipboardText(`pc;${b64("two targets")}`)).toBe("two targets");
  });

  it("never answers a read", () => {
    expect(clipboardText("c;?")).toBeNull();
  });

  it("ignores a clear, garbage and oversized requests", () => {
    expect(clipboardText("c;")).toBeNull();
    expect(clipboardText("c")).toBeNull();
    expect(clipboardText("x;aGk=")).toBeNull();
    expect(clipboardText("c;not base64!")).toBeNull();
    expect(clipboardText("c;aGk")).toBeNull();
    expect(clipboardText(`c;${btoa("\xff\xfe")}`)).toBeNull(); // not UTF-8
    expect(clipboardText(`c;${btoa("a".repeat(MAX_CLIPBOARD_BYTES + 3))}`)).toBeNull();
    expect(clipboardText(`c;${btoa("a".repeat(MAX_CLIPBOARD_BYTES))}`)).toHaveLength(
      MAX_CLIPBOARD_BYTES,
    );
  });
});

/**
 * The real xterm, fed what Claude Code sends in fullscreen mode: alternate
 * screen and mouse tracking first, then the selection as OSC 52 on mouse-up.
 * Before the handler existed, the terminal had no selection and the OSC was
 * dropped, so nothing ever reached the clipboard.
 */
describe("a fullscreen program in the real xterm", () => {
  const fullscreen = "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1004h";
  const write = (t: Terminal, data: string): Promise<void> =>
    new Promise((resolve) => t.write(data, resolve));

  function open(): Terminal {
    const t = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    t.open(document.body.createDiv());
    return t;
  }

  it("leaves xterm nothing to select, and copies through OSC 52", async () => {
    const t = open();
    const copied: string[] = [];
    handleClipboardWrites(
      t.parser,
      () => true,
      (text) => {
        copied.push(text);
        return Promise.resolve();
      },
    );
    await write(t, fullscreen + "  ~/vault/notes.md\r\n");
    expect(t.modes.mouseTrackingMode).toBe("any");
    expect(t.hasSelection()).toBe(false);
    await write(t, `\x1b]52;c;${b64("~/vault/notes.md")}\x07`);
    await write(t, `\x1b]52;c;${b64("with ST")}\x1b\\`);
    expect(copied).toEqual(["~/vault/notes.md", "with ST"]);
    t.dispose();
  });

  it("drops the copy without a handler, which is what users saw", async () => {
    const t = open();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await write(t, fullscreen + `\x1b]52;c;${b64("lost")}\x07`);
    expect(writeText).not.toHaveBeenCalled();
    writeText.mockRestore();
    t.dispose();
  });
});

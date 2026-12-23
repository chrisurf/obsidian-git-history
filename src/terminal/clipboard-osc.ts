/**
 * OSC 52: how a program in the terminal puts text on the clipboard.
 *
 * Programs that draw their own selection take the mouse for themselves (Claude
 * Code's fullscreen mode, vim and tmux with the mouse on), so xterm makes no
 * selection and Cmd+C has nothing to copy. They send what was selected as
 * `ESC ] 52 ; <targets> ; <base64> BEL` instead, which iTerm and Terminal.app
 * write to the clipboard and xterm drops unless someone handles it.
 *
 * Writing only. A program asking what is on the clipboard (`?` as the data)
 * gets no answer: that would let anything running in the terminal, including
 * something reached over ssh, read whatever was copied last.
 */

/** The OSC number for clipboard access. */
export const OSC_CLIPBOARD = 52;

/**
 * Above this the request is dropped rather than decoded. Generous for a
 * selection or a copied answer; anything larger is not a copy someone meant.
 */
export const MAX_CLIPBOARD_BYTES = 1024 * 1024;

const TARGETS = /^[cpqs0-7]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The text an OSC 52 payload asks to copy, or null for anything that is not a
 * write: a read request, a malformed one, one that is too large.
 *
 * An empty data part is a request to clear the clipboard, which some programs
 * send before the real write; it is treated as nothing to do.
 */
export function clipboardText(payload: string): string | null {
  const split = payload.indexOf(";");
  if (split < 0) return null;
  const targets = payload.slice(0, split);
  const data = payload.slice(split + 1);
  if (!TARGETS.test(targets)) return null;
  if (data === "" || data === "?") return null;
  if (data.length > Math.ceil(MAX_CLIPBOARD_BYTES / 3) * 4) return null;
  if (data.length % 4 !== 0 || !BASE64.test(data)) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The part of xterm's parser this needs. */
export interface OscParser {
  registerOscHandler(
    ident: number,
    callback: (data: string) => boolean | Promise<boolean>,
  ): {
    dispose(): void;
  };
}

/**
 * Answers OSC 52 writes on a terminal. `allowed` is asked on every request, so
 * switching the setting off takes effect in sessions that are already open;
 * `write` puts the text on the clipboard.
 *
 * Every OSC 52 is reported as handled, also the refused ones, so xterm does not
 * pass it on to a handler that might answer a read.
 */
export function handleClipboardWrites(
  parser: OscParser,
  allowed: () => boolean,
  write: (text: string) => Promise<void>,
): { dispose(): void } {
  return parser.registerOscHandler(OSC_CLIPBOARD, (payload) => {
    if (!allowed()) return true;
    const text = clipboardText(payload);
    if (text !== null) write(text).catch(() => undefined);
    return true;
  });
}

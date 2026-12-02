// @vitest-environment node
import { describe, it, expect } from "vitest";
import { spawn, spawnSync } from "child_process";
import { HANDSHAKE, backendSpec } from "../src/terminal/pty-backend";

/**
 * The bridges, run for real: an interpreter with a pty, a program on the other
 * end that reports exactly what reached it, and the window size it ended up
 * with.
 *
 * What these tests are about is the resize escape the session sends on stdin.
 * The bridges read stdin 4096 bytes at a time, and an escape that straddles
 * that boundary used to reach the shell as text — the half before the split,
 * or the numbers after it. A paste of a few kilobytes and a resized pane at the
 * same moment is all it takes.
 */

const READ = 4096;
const ES = "\x1b]7770;";

const installed = (bin: string): boolean =>
  spawnSync("/bin/sh", ["-c", `command -v ${bin}`]).status === 0;

/**
 * Raw mode so the line discipline leaves the bytes alone; READY once it is set,
 * so nothing is written before; then exactly `count` bytes as hex, and the size
 * the terminal has by then.
 */
const reporter = (count: number): string =>
  `stty raw -echo; printf READY; head -c ${count} | od -An -v -tx1 | tr -d ' \\n'; printf ' SIZE '; stty size`;

async function through(id: "python" | "perl", input: string, count: number): Promise<string> {
  const interpreter = id === "python" ? "python3" : "perl";
  const { file, args } = backendSpec(id).command(interpreter, {
    file: "/bin/sh",
    args: ["-c", reporter(count)],
  });
  const child = spawn(file, args, { env: { ...process.env, LINES: "24", COLUMNS: "80" } });

  return new Promise((resolve, reject) => {
    let out = "";
    let sent = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`bridge timed out, output so far: ${JSON.stringify(out)}`));
    }, 10000);
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("latin1");
      if (!sent && out.includes("READY")) {
        sent = true;
        // One write, so the split happens where the bridge reads, not here.
        child.stdin.write(Buffer.from(input, "latin1"));
      }
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.split(HANDSHAKE).join(""));
    });
  });
}

const hex = (text: string): string => Buffer.from(text, "latin1").toString("hex");

for (const id of ["python", "perl"] as const) {
  const runnable = installed(id === "python" ? "python3" : "perl") && process.platform !== "win32";
  const supported = id === "python" || process.platform === "darwin";

  describe.skipIf(!runnable || !supported)(`the ${id} bridge`, () => {
    it("resizes for an escape split inside its prefix at the read boundary", async () => {
      const before = "a".repeat(READ - 3);
      const out = await through(id, `${before}${ES}30;100\x07b`, before.length + 1);
      expect(out).toContain(`${hex(before)}${hex("b")} SIZE 30 100`);
    });

    it("resizes for an escape split right after its prefix", async () => {
      const before = "a".repeat(READ - ES.length);
      const out = await through(id, `${before}${ES}31;101\x07b`, before.length + 1);
      expect(out).toContain(`${hex(before)}${hex("b")} SIZE 31 101`);
    });

    it("starts the shell at the size it was given", async () => {
      const out = await through(id, "x", 1);
      expect(out).toContain(`${hex("x")} SIZE 24 80`);
    });

    it("passes a lone escape key straight through", async () => {
      const out = await through(id, "x\x1b", 2);
      expect(out).toContain(`${hex("x\x1b")} SIZE `);
    });
  });
}

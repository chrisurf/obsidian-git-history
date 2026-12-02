// @vitest-environment node
import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

/**
 * The release bump. package-lock.json carries the version twice, and a bump
 * that left it out kept it at whatever release last ran `npm install`.
 */

const script = resolve(__dirname, "../scripts/version-bump.mjs");
const read = (dir: string, file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "version-bump-"));
  const write = (file: string, data: unknown) =>
    writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + "\n");
  write("package.json", { name: "p", version: "1.0.0" });
  write("manifest.json", { id: "p", version: "1.0.0", minAppVersion: "1.5.0" });
  write("versions.json", { "1.0.0": "1.5.0" });
  write("package-lock.json", {
    name: "p",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: { "": { name: "p", version: "1.0.0" }, "node_modules/x": { version: "1.0.0" } },
  });
  return dir;
}

describe("version-bump", () => {
  it("bumps the lockfile along with package.json and the manifest", () => {
    const dir = project();
    execFileSync("node", [script, "2.3.4"], { cwd: dir, stdio: "pipe" });

    const lock = read(dir, "package-lock.json") as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    expect(lock.version).toBe("2.3.4");
    expect(lock.packages[""].version).toBe("2.3.4");
    // A dependency's version is not the project's.
    expect(lock.packages["node_modules/x"].version).toBe("1.0.0");
    expect(read(dir, "package.json").version).toBe("2.3.4");
    expect(read(dir, "manifest.json").version).toBe("2.3.4");
  });

  it("is committed by the release, or the bump never reaches the repository", () => {
    const config = JSON.parse(readFileSync(resolve(__dirname, "../.releaserc.json"), "utf8")) as {
      plugins: unknown[];
    };
    const git = config.plugins.find(
      (p): p is [string, { assets: string[] }] =>
        Array.isArray(p) && p[0] === "@semantic-release/git",
    );
    expect(git?.[1].assets).toContain("package-lock.json");
  });

  it("matches the version that was released last", () => {
    const root = resolve(__dirname, "..");
    const lock = read(root, "package-lock.json") as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    const version = read(root, "package.json").version;
    expect(lock.version).toBe(version);
    expect(lock.packages[""].version).toBe(version);
  });
});

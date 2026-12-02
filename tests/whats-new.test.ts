// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  shouldShowWhatsNew,
  WHATS_NEW,
  HERO_IMAGE_URL,
  BUY_ME_A_COFFEE_URL,
  BUY_ME_A_COFFEE_IMAGE_URL,
} from "../src/utils/whats-new";

describe("shouldShowWhatsNew", () => {
  it("shows on a fresh install, where no version has been seen", () => {
    expect(shouldShowWhatsNew("1.1.0", "")).toBe(true);
  });

  it("shows after an update to a different version", () => {
    expect(shouldShowWhatsNew("1.2.0", "1.1.0")).toBe(true);
  });

  it("does not show twice for the same version", () => {
    expect(shouldShowWhatsNew("1.1.0", "1.1.0")).toBe(false);
  });

  it("does not show when the running version is unknown", () => {
    expect(shouldShowWhatsNew("", "")).toBe(false);
  });
});

describe("what's new content", () => {
  it("leads with the branch switcher and old versions of a note, the newest features", () => {
    expect(WHATS_NEW.split("\n")[0]).toContain("Switch branches");
    expect(WHATS_NEW.indexOf("Open file at this commit")).toBeLessThan(
      WHATS_NEW.indexOf("Auto-pull"),
    );
    expect(WHATS_NEW.indexOf("Auto-pull")).toBeLessThan(WHATS_NEW.indexOf("Open terminal"));
    expect(WHATS_NEW.indexOf("Open terminal")).toBeLessThan(
      WHATS_NEW.indexOf("Initialize repository"),
    );
  });

  it("no longer labels the terminal as an early release", () => {
    expect(WHATS_NEW).toMatch(/[Tt]erminal/);
    expect(WHATS_NEW).not.toMatch(/Alpha|[Bb]eta/);
  });

  it("asks for a star on the plugin's own repository", () => {
    expect(WHATS_NEW).toContain("https://github.com/chrisurf/obsidian-git-history");
    expect(WHATS_NEW).toMatch(/star/);
  });

  it("still covers the repository setup screen, the entry point for a new vault", () => {
    expect(WHATS_NEW).toMatch(/Initialize repository/);
  });

  it("covers the restore, gitignore, and branch controls", () => {
    expect(WHATS_NEW).toMatch(/Restore this file/);
    expect(WHATS_NEW).toMatch(/\.gitignore/);
    expect(WHATS_NEW).toMatch(/Merge/);
  });

  it("points at assets in this repository, so the images resolve after release", () => {
    expect(HERO_IMAGE_URL).toContain("chrisurf/obsidian-git-history");
    expect(BUY_ME_A_COFFEE_IMAGE_URL).toContain("chrisurf/obsidian-git-history");
    expect(BUY_ME_A_COFFEE_URL).toBe("https://www.buymeacoffee.com/chrisurf");
  });
});

import { describe, expect, it } from "vitest";
import { changelogSection, parseTag, verifyRelease } from "../scripts/check-release.mjs";

const changelog = `# Changelog

## [Unreleased]

## [0.2.0-rc.1] - 2026-12-20

### Added
- candidate

## [0.1.0] - 2026-12-10

### Added
- first release
`;

describe("release tag parsing (AC-17, AC-20, SR-21)", () => {
  it("accepts plain and prerelease SemVer tags and picks the npm dist-tag", () => {
    expect(parseTag("v1.2.3")).toEqual({ version: "1.2.3", prerelease: null, distTag: "latest" });
    expect(parseTag("v0.2.0-rc.1")).toEqual({ version: "0.2.0-rc.1", prerelease: "rc.1", distTag: "next" });
    expect(parseTag("v1.0.0-alpha").distTag).toBe("next");
  });

  it.each([
    "1.2.3",
    "v1.2",
    "v01.2.3",
    "v1.2.3+build",
    "v1.2.3-",
    "v1.2.3-rc..1",
    "v1.2.3\n",
    "v1.2.3; rm -rf /",
    "v1.2.3$(id)",
    'v1.2.3"',
    "refs/tags/v1.2.3",
    "",
  ])("rejects %j", (tag) => {
    expect(() => parseTag(tag)).toThrow(/SemVer/);
  });
});

describe("changelog extraction (DF-43)", () => {
  it("returns only the requested section", () => {
    expect(changelogSection(changelog, "0.1.0")).toBe("### Added\n- first release");
    expect(changelogSection(changelog, "0.2.0-rc.1")).toBe("### Added\n- candidate");
  });

  it("returns null for missing or empty sections and does not treat dots as wildcards", () => {
    expect(changelogSection(changelog, "9.9.9")).toBeNull();
    expect(changelogSection(changelog, "Unreleased")).toBeNull();
    expect(changelogSection(changelog, "0x1x0")).toBeNull();
  });
});

describe("verifyRelease (AC-17)", () => {
  const ok = { tag: "v0.1.0", packageVersion: "0.1.0", changelog, onMain: true };

  it("passes when tag, package version, ancestry and changelog agree", () => {
    expect(verifyRelease(ok)).toMatchObject({ version: "0.1.0", distTag: "latest", notes: "### Added\n- first release" });
  });

  it("fails before publishing for a version mismatch, a commit off main, or a missing changelog section", () => {
    expect(() => verifyRelease({ ...ok, tag: "v0.1.1" })).toThrow(/does not match/);
    expect(() => verifyRelease({ ...ok, onMain: false })).toThrow(/origin\/main/);
    expect(() => verifyRelease({ ...ok, tag: "v0.3.0", packageVersion: "0.3.0" })).toThrow(/CHANGELOG/);
  });
});

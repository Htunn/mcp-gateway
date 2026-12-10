// Release gatekeeping used by .github/workflows/release.yml.
// Validates the tag against a strict SemVer pattern BEFORE it is used anywhere else (SPEC-002 SR-21).
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SEMVER_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** @param {string} tag */
export function parseTag(tag) {
  const m = SEMVER_TAG.exec(tag);
  if (!m) throw new Error(`tag "${String(tag).slice(0, 40)}" is not a plain SemVer tag like v1.2.3 or v1.2.3-rc.1`);
  const prerelease = m[4] ?? null;
  const version = `${m[1]}.${m[2]}.${m[3]}${prerelease ? `-${prerelease}` : ""}`;
  return { version, prerelease, distTag: prerelease ? "next" : "latest" };
}

/**
 * Returns the body of the `## [version]` section of a Keep a Changelog file, or null.
 * @param {string} changelog
 * @param {string} version
 */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const heading = new RegExp(`^## \\[${version.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}\\](?:\\s|$)`);
  const start = lines.findIndex((l) => heading.test(l));
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end).join("\n").trim();
  return body === "" ? null : body;
}

/**
 * @param {{ tag: string, packageVersion: string, changelog: string, onMain: boolean }} input
 */
export function verifyRelease({ tag, packageVersion, changelog, onMain }) {
  const parsed = parseTag(tag);
  if (parsed.version !== packageVersion) {
    throw new Error(`tag ${tag} does not match package.json version ${packageVersion}`);
  }
  if (!onMain) throw new Error(`the tagged commit is not an ancestor of origin/main`);
  const notes = changelogSection(changelog, parsed.version);
  if (notes === null) throw new Error(`CHANGELOG.md has no non-empty "## [${parsed.version}]" section`);
  return { ...parsed, notes };
}

function isOnMain(sha) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "origin/main"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}=${value}\n`);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  const tag = dryRun ? `v${pkg.version}` : (args.find((a) => !a.startsWith("--")) ?? process.env.GITHUB_REF_NAME ?? "");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const result = verifyRelease({ tag, packageVersion: pkg.version, changelog, onMain: dryRun || isOnMain(sha) });
  writeFileSync("release-notes.md", `${result.notes}\n`);
  setOutput("version", result.version);
  setOutput("dist-tag", result.distTag);
  setOutput("prerelease", String(result.prerelease !== null));
  console.log(`release ok: ${result.version} -> npm dist-tag "${result.distTag}"${result.prerelease ? " (pre-release)" : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`::error::${e instanceof Error ? e.message : "release check failed"}`);
    process.exit(1);
  });
}

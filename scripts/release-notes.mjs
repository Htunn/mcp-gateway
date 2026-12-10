// Prints the CHANGELOG.md section for a version (used for GitHub release notes).
import { readFileSync } from "node:fs";
import { changelogSection } from "./check-release.mjs";

const version = process.argv[2] ?? JSON.parse(readFileSync("package.json", "utf8")).version;
const notes = changelogSection(readFileSync("CHANGELOG.md", "utf8"), version);
if (notes === null) {
  console.error(`CHANGELOG.md has no section for ${version}`);
  process.exit(1);
}
process.stdout.write(`${notes}\n`);

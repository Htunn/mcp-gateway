export interface ParsedTag {
  version: string;
  prerelease: string | null;
  distTag: "latest" | "next";
}
export function parseTag(tag: string): ParsedTag;
export function changelogSection(changelog: string, version: string): string | null;
export function verifyRelease(input: { tag: string; packageVersion: string; changelog: string; onMain: boolean }): ParsedTag & { notes: string };

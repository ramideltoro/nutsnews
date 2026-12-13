import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

export function isVercelFairUseBlock(stderr) {
  const lastLine = stripVTControlCharacters(stderr).trimEnd().split(/\r?\n/).at(-1);
  return lastLine?.trim() === "✗ Your Team exceeded our fair use limits and has been blocked.";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = isVercelFairUseBlock(readFileSync(process.argv[2], "utf8")) ? 0 : 1;
}

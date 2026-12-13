import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

export function isVercelFairUseBlock(stderr) {
  const lines = stripVTControlCharacters(stderr).trimEnd().split(/\r?\n/);
  const rejection = "✗ Your Team exceeded our fair use limits and has been blocked.";
  const billingHint = "Check the billing or feature requirement reported above with a team owner. Retry after that requirement is resolved.";
  const lastLine = lines.at(-1)?.trim();
  return lastLine === rejection ||
    (lastLine === billingHint && lines.at(-2)?.trim() === rejection);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = isVercelFairUseBlock(readFileSync(process.argv[2], "utf8")) ? 0 : 1;
}

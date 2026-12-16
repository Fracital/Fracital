#!/usr/bin/env tsx
// Print the Cloudflare Pages project name `cloak-<slug>` for a domain.
// Slug rule: the full domain with dots -> hyphens.
//   estheticsbyabby.com  -> cloak-estheticsbyabby-com
//   cedarlibraryfriends.org -> cloak-cedarlibraryfriends-org
//
// Usage:
//   npx tsx src/slug.ts example.org        # -> cloak-example-org
//   npx tsx src/slug.ts a.org b.com        # one project name per line
//   echo example.org | npx tsx src/slug.ts # reads domains from stdin if no args
import { readFileSync } from "node:fs";

export function projectName(domain: string): string {
  let d = domain.trim().toLowerCase();
  if (d.startsWith("http://") || d.startsWith("https://")) d = d.split("://", 2)[1];
  d = d.split("/", 1)[0].replace(/^\.+|\.+$/g, "");
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) {
    console.error(`not a plausible domain: ${JSON.stringify(domain)}`);
    process.exit(1);
  }
  return "cloak-" + d.replace(/\./g, "-");
}

function main(): void {
  const args = process.argv.slice(2);
  const domains = args.length
    ? args
    : readFileSync(0, "utf8").split(/\s+/).filter((s) => s.trim());
  if (!domains.length) {
    console.error("usage: slug.ts <domain> [<domain> ...]  (or pipe domains on stdin)");
    process.exit(1);
  }
  for (const d of domains) console.log(projectName(d));
}

main();

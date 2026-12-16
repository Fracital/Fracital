#!/usr/bin/env tsx
// Read domains from stdin; append cloakFit>=4 keepers to candidates.jsonl.
import { readFileSync } from "node:fs";
import { compact, loadLines, saveLines, score } from "./lib.js";

function main(): void {
  const { lines, existing } = loadLines();
  const source = process.argv[2] ?? "expiredorg";
  const page = process.argv[3] ?? "filter";
  const added: string[] = [];

  const stdin = readFileSync(0, "utf8");
  for (const rawLine of stdin.split("\n")) {
    const domain = rawLine.trim().toLowerCase();
    if (!domain || existing.has(domain)) continue;
    const [fit, arch] = score(domain);
    if (fit < 4) continue;
    const obj = {
      domain,
      source,
      page,
      cloakFit: fit,
      archetype: arch,
      discord: { status: "unknown", detail: "", checkedAt: "" },
      spaceship: { available: null, purchased: false, orderId: null },
      cloudflare: { zoneId: null, pagesProject: null, apex: null, www: null },
      build: { alias: null, status: "pending" },
      notes: `${page}; auto-scored`,
    };
    lines.push(compact(obj));
    existing.add(domain);
    added.push(`${domain} (${fit})`);
  }

  saveLines(lines);
  console.log(`added ${added.length} / total ${lines.length}`);
  for (const a of added) console.log(a);
}

main();

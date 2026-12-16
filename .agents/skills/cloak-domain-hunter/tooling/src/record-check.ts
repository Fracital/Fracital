#!/usr/bin/env tsx
// Parse a gn-math /check embed and update a candidate's discord fields.
// Usage: npx tsx src/record-check.ts <domain> "<raw /check embed text>"
import { classifyCheck, loadCandidates, saveCandidates } from "./lib.js";

function main(): void {
  const domain = process.argv[2];
  const raw = process.argv[3];
  if (!domain || raw === undefined) {
    console.error('usage: record-check.ts <domain> "<raw /check embed text>"');
    process.exit(1);
  }

  const r = classifyCheck(raw);
  const checkedAt = new Date().toISOString().slice(0, 10);
  const rows = loadCandidates();
  for (const c of rows) {
    if (c.domain === domain) {
      c.discord = {
        status: r.status,
        detail: r.detail,
        checkedAt,
        knownGood: r.knownGood,
        fresh: r.fresh,
        parked: r.parked,
        newReg: r.newReg,
        blocks: r.blocks,
        badCats: r.badCats,
      };
    }
  }
  saveCandidates(rows);

  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(
    `${pad(domain, 38)} -> ${pad(r.status, 14)} good=${String(r.knownGood).padStart(2)} ` +
      `parked=[${r.parked.join(", ")}] newReg=[${r.newReg.join(", ")}] blocks=${r.blocks}`,
  );
}

main();

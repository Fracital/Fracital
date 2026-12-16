#!/usr/bin/env tsx
// Bulk-fill Spaceship prices from a pasted cart blob on stdin.
//
// The parent pastes the live Spaceship cart (one line per item, e.g.
// "example.org    $11.98" or "example.org $11.98 /yr") once; this parses each
// domain+price pair and sets the price for every domain matching a candidate.
//
// Usage:
//   pbpaste | npx tsx src/price-from-cart.ts
//   npx tsx src/price-from-cart.ts < cart.txt
//   npx tsx src/price-from-cart.ts --available < cart.txt   # also set spaceship.available=true
import { readFileSync } from "node:fs";
import { setPrice } from "./set-price.js";

// domain: label.label(.label)+  — at least one dot, letters/digits/hyphens.
const DOMAIN = "(?<domain>(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,})";
// price: optional $, number with optional thousands/decimals.
const PRICE = "\\$?\\s*(?<price>\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)";
const LINE_RE = new RegExp(DOMAIN + ".*?" + PRICE, "i");

export function parseCart(blob: string): [string, number][] {
  const out: [string, number][] = [];
  const seen = new Set<string>();
  for (const raw of blob.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = LINE_RE.exec(line);
    if (!m || !m.groups) continue;
    const domain = m.groups.domain.toLowerCase();
    const price = parseFloat(m.groups.price.replace(/,/g, ""));
    if (seen.has(domain)) continue;
    seen.add(domain);
    out.push([domain, price]);
  }
  return out;
}

function main(): void {
  const setAvailable = process.argv.slice(2).includes("--available");
  const blob = readFileSync(0, "utf8");
  const pairs = parseCart(blob);
  if (!pairs.length) {
    console.error("no '<domain> ... $<price>' pairs found on stdin");
    process.exit(1);
  }

  let ok = 0;
  const skipped: string[] = [];
  for (const [domain, price] of pairs) {
    try {
      console.log(setPrice(domain, Number(price.toFixed(2)), setAvailable ? true : null));
      ok += 1;
    } catch (e) {
      // Most common: domain not in candidates.jsonl — report, don't abort.
      skipped.push(domain);
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`skip ${domain} ($${price.toFixed(2)}): ${msg}`);
    }
  }

  console.log(`\npriced ${ok}/${pairs.length} parsed line(s); skipped ${skipped.length}`);
  if (skipped.length)
    console.log("skipped (not in candidates.jsonl): " + skipped.join(", "));
}

main();

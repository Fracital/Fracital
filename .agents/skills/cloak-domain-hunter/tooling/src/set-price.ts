#!/usr/bin/env tsx
// Set a candidate's spaceship.priceUSD (and optional .available), preserving all other fields.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CANDIDATES, loadCandidates, saveCandidates } from "./lib.js";

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** Throws Error on missing file / unknown domain so callers can skip gracefully. */
export function setPrice(domain: string, price: number, available: boolean | null): string {
  if (!existsSync(CANDIDATES)) throw new Error(`missing ${CANDIDATES}`);
  const rows = loadCandidates();
  const rec = rows.find((r) => (r.domain ?? "").toLowerCase() === domain);
  if (!rec) throw new Error(`domain not found: ${domain}`);
  const ss = (rec.spaceship ??= {});
  ss.priceUSD = price;
  if (available !== null) ss.available = available;
  saveCandidates(rows);
  const avail = available === null ? "unchanged" : String(available);
  return `updated ${domain}: priceUSD=${price.toFixed(2)} available=${avail}`;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.length < 2) die("usage: set-price.ts <domain> <priceUSD> [available=true|false]");
  const domain = argv[0].trim().toLowerCase();
  const price = Number(argv[1]);
  if (!Number.isFinite(price)) die(`priceUSD must be a number, got ${JSON.stringify(argv[1])}`);
  let available: boolean | null = null;
  if (argv.length > 2) {
    const v = argv[2].trim().toLowerCase();
    if (v === "true" || v === "false") available = v === "true";
    else die("available must be 'true' or 'false'");
  }
  try {
    console.log(setPrice(domain, price, available));
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

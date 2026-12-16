#!/usr/bin/env tsx
// Rank every candidate domain by Discord quality (dominant) and Spaceship price
// (tiebreak); write TABLE.md at the skill root.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Candidate,
  loadCandidates,
  qualityScore,
  valueScore,
} from "./lib.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TABLE = resolve(__dirname, "..", "..", "TABLE.md");

interface Ranked {
  rec: Candidate;
  quality: number;
  value: number | null;
}

const STATUS_LABEL: Record<string, string> = {
  green: "GREEN",
  yellow: "YELLOW",
  blocked: "BLOCKED",
  "avoid-newreg": "AVOID",
  unknown: "UNCHECKED",
};

function statusLabel(rec: Candidate): string {
  const status = rec.discord?.status ?? "unknown";
  return STATUS_LABEL[status] ?? "UNCHECKED";
}

function tld(domain: string): string {
  return domain.includes(".") ? domain.slice(domain.lastIndexOf(".") + 1) : "";
}

function priceStr(rec: Candidate): string {
  const price = rec.spaceship?.priceUSD;
  return price !== undefined && price !== null ? `$${price.toFixed(2)}` : "-";
}

// Defensive keyword filter: a GREEN must never enter the cart if a vendor verdict
// string mentions any of these, even when the status says green.
const BAD_DETAIL_KEYWORDS = ["Gambling", "Adult", "Porn", "Parked", "DEMOTED"];

function detailDisqualifies(rec: Candidate): boolean {
  const low = (rec.discord?.detail ?? "").toLowerCase();
  return BAD_DETAIL_KEYWORDS.some((kw) => low.includes(kw.toLowerCase()));
}

/** First n vendor verdicts from discord.detail (pipe-separated). */
function detailShort(rec: Candidate, n = 3): string {
  const parts = (rec.discord?.detail ?? "")
    .split("|")
    .map((p) => p.trim())
    .filter((p) => p);
  return parts.length ? parts.slice(0, n).join(", ") : "-";
}

function enrich(rows: Candidate[]): Ranked[] {
  const out: Ranked[] = rows.map((rec) => {
    const quality = qualityScore(rec);
    return { rec, quality, value: valueScore(rec, quality) };
  });
  out.sort((a, b) => {
    if (a.quality !== b.quality) return b.quality - a.quality;
    const av = a.value ?? -1e9;
    const bv = b.value ?? -1e9;
    return bv - av;
  });
  return out;
}

function isGreen(r: Ranked): boolean {
  return r.rec.discord?.status === "green";
}

/** GREEN with no parked/blocked/newReg flags AND no disqualifying detail keyword. */
function isCleanGreen(r: Ranked): boolean {
  const d = r.rec.discord ?? {};
  return (
    d.status === "green" &&
    !(d.parked ?? []).length &&
    !(d.newReg ?? []).length &&
    !(d.blocks ?? 0) &&
    !detailDisqualifies(r.rec)
  );
}

function fmtRow(rank: number, r: Ranked): string {
  const rec = r.rec;
  const d = rec.discord ?? {};
  return (
    `| ${rank} | ${rec.domain ?? ""} | ${tld(rec.domain ?? "")} | ${statusLabel(rec)} | ` +
    `${d.knownGood ?? 0} | ${rec.cloakFit ?? ""} | ${rec.archetype ?? ""} | ` +
    `${(d.parked ?? []).length} | ${(d.newReg ?? []).length} | ${d.blocks ?? 0} | ` +
    `${priceStr(rec)} | ${r.quality.toFixed(1)} | ` +
    `${r.value !== null ? r.value.toFixed(1) : "-"} | ${detailShort(rec)} |`
  );
}

const HEADER =
  "| Rank | Domain | TLD | STATUS | knownGood | cloakFit | archetype | parked | newReg | blocks | Price | qualityScore | valueScore | discord detail |\n" +
  "|-----:|--------|-----|--------|----------:|---------:|-----------|-------:|-------:|-------:|-------|-------------:|-----------:|----------------|";

const CART_HEADER =
  "| Rank | Domain | knownGood | cloakFit | archetype | Price | note |\n" +
  "|-----:|--------|----------:|---------:|-----------|-------|------|";

const CART_SIZE = 12;

function buildCart(ranked: Ranked[]): [Ranked, boolean][] {
  const clean = ranked.filter(isCleanGreen);
  const cart: [Ranked, boolean][] = clean.slice(0, CART_SIZE).map((r) => [r, false]);
  if (cart.length < CART_SIZE) {
    const chosen = new Set(clean.slice(0, CART_SIZE));
    const fill = ranked.filter((r) => isGreen(r) && !chosen.has(r));
    for (const r of fill.slice(0, CART_SIZE - cart.length)) cart.push([r, true]);
  }
  return cart;
}

function budgetSummary(ranked: Ranked[]): string {
  const cart = buildCart(ranked);
  const prices = cart.map(([r]) => r.rec.spaceship?.priceUSD ?? null);
  const missing = prices.filter((p) => p === null).length;
  if (missing)
    return `**BUDGET SUMMARY:** total: pending prices for ${missing} domains`;
  const total = prices.reduce<number>((a, p) => a + (p ?? 0), 0);
  return `**BUDGET SUMMARY:** total: $${total.toFixed(2)} for ${prices.length} domains`;
}

function shoppingCart(ranked: Ranked[]): string {
  const cart = buildCart(ranked);
  const lines: string[] = [
    "## SHOPPING CART (tonight's dozen)",
    "",
    "Top 12 GREEN domains with no parked/blocked/newReg flags and no disqualifying vendor verdict " +
      "(Gambling/Adult/Porn/Parked/DEMOTED), highest `qualityScore` first. Rows marked `*` are fill " +
      "slots from the next-best GREENs because fewer than 12 fully-clean GREENs were available. " +
      "`Price` stays `-` until a Spaceship price is set via `tooling/src/set-price.ts`.",
    "",
  ];
  if (!cart.length) {
    lines.push("_none yet - no clean GREEN domains_", "");
    return lines.join("\n");
  }
  lines.push(CART_HEADER);
  cart.forEach(([r, isFill], i) => {
    const rec = r.rec;
    const d = rec.discord ?? {};
    lines.push(
      `| ${i + 1} | ${rec.domain ?? ""} | ${d.knownGood ?? 0} | ${rec.cloakFit ?? ""} | ` +
        `${rec.archetype ?? ""} | ${priceStr(rec)} | ${isFill ? "*" : ""} |`,
    );
  });
  lines.push("");
  return lines.join("\n");
}

function masterTable(ranked: Ranked[]): string {
  const lines: string[] = [
    "## MASTER TABLE (all domains)",
    "",
    "Every candidate, sorted by `qualityScore` descending. `knownGood` = how established/recognized the " +
      "domain is (higher = more trusted). `STATUS` is GREEN / YELLOW / BLOCKED / AVOID / UNCHECKED. " +
      "`discord detail` shows the first 3 vendor verdicts so you can eyeball why a domain ranked where it did.",
    "",
    HEADER,
  ];
  ranked.forEach((r, i) => lines.push(fmtRow(i + 1, r)));
  lines.push("");
  return lines.join("\n");
}

function main(): void {
  const ranked = enrich(loadCandidates());

  const counts: Record<string, number> = {
    GREEN: 0,
    YELLOW: 0,
    BLOCKED: 0,
    AVOID: 0,
    UNCHECKED: 0,
  };
  for (const r of ranked) counts[statusLabel(r.rec)] += 1;
  const checked = ranked.length - counts.UNCHECKED;
  const cartN = Math.min(12, ranked.filter(isCleanGreen).length);

  const order = ["GREEN", "YELLOW", "BLOCKED", "AVOID", "UNCHECKED"];
  const doc = [
    "# Cloak Domain Master Ranking",
    "",
    `Total candidates: **${ranked.length}** - Discord-checked: **${checked}**, unchecked: **${counts.UNCHECKED}**.`,
    "",
    "Status counts: " + order.map((s) => `**${counts[s]}** ${s}`).join(", ") + ".",
    "",
    "Sorted by `qualityScore` (Discord reputation dominates); `valueScore` = `qualityScore - priceUSD*0.1` " +
      "breaks ties once a Spaceship price is known.",
    "",
    budgetSummary(ranked),
    "",
    shoppingCart(ranked),
    masterTable(ranked),
  ];
  writeFileSync(TABLE, doc.join("\n").replace(/\s+$/, "") + "\n");

  console.log(`wrote ${TABLE} (${ranked.length} domains, ${checked} checked)`);
  console.log(
    "status counts: " + order.map((s) => `${counts[s]} ${s}`).join(", "),
  );
  console.log(`\nSHOPPING CART (top ${cartN} clean GREEN):`);
  console.log("rank  qualityScore  knownGood  cloakFit  domain");
  let i = 0;
  for (const r of ranked.filter(isCleanGreen)) {
    i += 1;
    if (i > 12) break;
    const d = r.rec.discord ?? {};
    console.log(
      `${String(i).padStart(4)}  ${r.quality.toFixed(1).padStart(12)}  ` +
        `${String(d.knownGood ?? 0).padStart(9)}  ${String(r.rec.cloakFit ?? 0).padStart(8)}  ${r.rec.domain ?? ""}`,
    );
  }
}

main();

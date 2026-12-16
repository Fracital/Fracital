import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** candidates.jsonl lives at the skill root, i.e. tooling/.. */
export const CANDIDATES = resolve(__dirname, "..", "..", "candidates.jsonl");

export interface Discord {
  status?: string;
  detail?: string;
  checkedAt?: string;
  knownGood?: number;
  fresh?: number;
  parked?: string[];
  newReg?: string[];
  blocks?: number;
  badCats?: string[];
}

export interface Spaceship {
  available?: boolean | null;
  purchased?: boolean;
  orderId?: string | null;
  priceUSD?: number;
}

export interface Candidate {
  domain: string;
  source?: string;
  page?: string | number;
  cloakFit?: number;
  archetype?: string;
  discord?: Discord;
  spaceship?: Spaceship;
  cloudflare?: Record<string, unknown>;
  build?: Record<string, unknown>;
  notes?: string;
  [key: string]: unknown;
}

/** Compact JSON matching Python's json.dumps(separators=(",", ":")). */
export function compact(obj: unknown): string {
  return JSON.stringify(obj);
}

export function loadCandidates(): Candidate[] {
  const rows: Candidate[] = [];
  if (existsSync(CANDIDATES)) {
    for (const line of readFileSync(CANDIDATES, "utf8").split("\n")) {
      if (line.trim()) rows.push(JSON.parse(line) as Candidate);
    }
  }
  return rows;
}

/** Load raw lines + existing domain set (score.ts needs the original text preserved). */
export function loadLines(): { lines: string[]; existing: Set<string> } {
  const lines: string[] = [];
  const existing = new Set<string>();
  if (existsSync(CANDIDATES) && statSync(CANDIDATES).size) {
    for (const line of readFileSync(CANDIDATES, "utf8").split("\n")) {
      if (!line.trim()) continue;
      lines.push(line);
      existing.add((JSON.parse(line) as Candidate).domain);
    }
  }
  return { lines, existing };
}

export function saveLines(lines: string[]): void {
  writeFileSync(CANDIDATES, lines.join("\n") + (lines.length ? "\n" : ""));
}

export function saveCandidates(rows: Candidate[]): void {
  writeFileSync(CANDIDATES, rows.map((r) => compact(r)).join("\n") + "\n");
}

// ---------------------------------------------------------------------------
// Scoring (score_and_append.py)
// ---------------------------------------------------------------------------

export const REJECT =
  /(porn|xxx|sex|adult|casino|bet(?:ting)?|poker|slots?|crypto|bitcoin|nft|token|pharma|viagra|vpn|proxy|unblock|bypass|torrent|warez|hack|crack|payday|forex|hookup)/i;

export const STEMS = [
  "foundation", "community", "library", "friends", "youth", "trust", "alliance",
  "society", "health", "school", "clinic", "garden", "craft", "museum", "archive",
  "literacy", "heritage", "wellness", "academy", "bridge", "education", "memorial",
  "family", "safety",
] as const;

const ORG_STEMS = [
  "foundation", "community", "library", "youth", "trust", "alliance",
  "society", "health", "education", "memorial",
] as const;

export function archetype(d: string): string {
  const s = d.toLowerCase();
  if (["health", "clinic", "wellness", "care"].some((x) => s.includes(x)))
    return "Community Health & Wellness Practice";
  if (["youth", "school", "education", "academy", "learn"].some((x) => s.includes(x)))
    return "Youth & Education Non-Profit";
  if (["library", "literacy", "biblioteca"].some((x) => s.includes(x)))
    return "Library Friends / Community Literacy";
  if (["museum", "archive", "history"].some((x) => s.includes(x)))
    return "Historical Archives & Research Coalition";
  return "Community Foundation / Civic Alliance";
}

/** Returns [cloakFit, archetype-or-"REJECT"]. */
export function score(raw: string): [number, string] {
  const d = raw.trim().toLowerCase();
  if (!d || REJECT.test(d)) return [0, "REJECT"];
  const sld = d.split(".")[0];
  if (/(^|\.)\d|\d{3,}/.test(sld)) return [0, "REJECT"];
  let fit = 3;
  if (STEMS.some((st) => sld.includes(st))) fit += 1;
  if (d.endsWith(".org") && ORG_STEMS.some((st) => sld.includes(st))) fit += 1;
  if (sld.includes("-")) fit -= 1;
  fit = Math.max(0, Math.min(5, fit));
  return [fit, fit ? archetype(d) : "REJECT"];
}

// ---------------------------------------------------------------------------
// Ranking (make_table.py)
// ---------------------------------------------------------------------------

export const STATUS_ADJ: Record<string, number> = {
  green: 15,
  yellow: 0,
  blocked: -100,
  "avoid-newreg": -60,
  unknown: 0,
};

export function qualityScore(rec: Candidate): number {
  const d = rec.discord ?? {};
  let s = (rec.cloakFit ?? 0) * 10;
  s += (d.knownGood ?? 0) * 6;
  s -= (d.fresh ?? 0) * 0.5;
  s -= (d.parked ?? []).length * 8;
  s -= (d.newReg ?? []).length * 20;
  s -= (d.blocks ?? 0) * 40;
  s += STATUS_ADJ[d.status ?? "unknown"] ?? 0;
  return s;
}

export function valueScore(rec: Candidate, quality: number): number | null {
  const price = rec.spaceship?.priceUSD;
  if (price === undefined || price === null) return null;
  return quality - price * 0.1;
}

// ---------------------------------------------------------------------------
// Vendor-category classifier (/check) — record_check.py
// ---------------------------------------------------------------------------

export interface CheckResult {
  status: string;
  detail: string;
  knownGood: number;
  fresh: number;
  parked: string[];
  newReg: string[];
  blocks: number;
  badCats: string[];
}

const BLOCK =
  /\b(proxy|anonymiz|vpn|malicious|phishing|malware|gambl|adult|porn|nudity|gaming|weapon|hacking|violence|suspicious|spam)\b/i;
const HARD = /\b(gambl|proxy|anonymiz|vpn|malicious|phishing|malware|adult|porn|nudity)\b/i;
const PARKED = /\bpark/i;
const NEWREG = /(newly (observed|registered)|new domain|newly-)/i;
const GOODKW =
  /(health|medic|education|self help|charitable|government|legal|business|non-?profit|organization|reference|society|community|wellness|finance|economy|shopping|information technology|saas|charit)/i;
const BENIGN_UNKNOWN =
  /(not rated|unrated|insufficient|uncategorized|non-managed|undefined|unknown|new url|categorizing|loading|other|^org$|lanschool|iboss|contentkeeper|computing|saas and b2b)/i;

const RISK_VENDORS = new Set([
  "fortiguard", "palo alto", "cisco umbrella", "securly", "sophos", "dnsfilter",
]);
const HARD_VENDORS = new Set([
  "fortiguard", "palo alto", "cisco umbrella", "securly", "sophos", "dnsfilter",
  "lightspeed", "goguardian", "iboss",
]);

/** Parse a raw gn-math /check embed into discord status + flags. */
export function classifyCheck(raw: string): CheckResult {
  const pairs: [string, string][] = [];
  const re = /([A-Za-z0-9 ]+?)\s*\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    pairs.push([m[1].trim().toLowerCase(), m[2].trim()]);
  }
  const cats = pairs.map(([, c]) => c);

  const bad = cats.filter((c) => BLOCK.test(c));
  const hardVendors = pairs
    .filter(([v, c]) => HARD.test(c) && HARD_VENDORS.has(v))
    .map(([v]) => v);
  const parkedVendors = pairs.filter(([, c]) => PARKED.test(c)).map(([v]) => v);
  const newregVendors = pairs.filter(([, c]) => NEWREG.test(c)).map(([v]) => v);
  const riskParked = parkedVendors.filter((v) => RISK_VENDORS.has(v));
  const knownGood = pairs.filter(
    ([, c]) => GOODKW.test(c) && !BLOCK.test(c) && !PARKED.test(c),
  ).length;
  const fresh = cats.filter((c) => BENIGN_UNKNOWN.test(c) && !GOODKW.test(c)).length;

  let status = "green";
  if (hardVendors.length) status = "blocked";
  else if (bad.length) status = bad.length >= 2 ? "blocked" : "yellow";
  else if (newregVendors.length) status = "avoid-newreg";
  else if (riskParked.length >= 1 && parkedVendors.length >= 2) status = "yellow";

  return {
    status,
    detail: cats.slice(0, 22).join(" | "),
    knownGood,
    fresh,
    parked: parkedVendors,
    newReg: newregVendors,
    blocks: bad.length,
    badCats: bad,
  };
}

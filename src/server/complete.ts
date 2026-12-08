/**
 * Search-box completions & trending queries: what the user's search engine would suggest for the text typed so far,
 * fetched here (the engines' suggest endpoints have no CORS) and handed back as a plain list. Any upstream trouble
 * is an empty list, never an error: the box just shows nothing extra.
 */
import type { Hono } from "hono";
import type { Env } from "./accounts";

const MAX_QUERY = 200;
const MAX_RESULTS = 8;
const MAX_TRENDING = 8;
const TTL_MS = 5 * 60_000;
const TRENDING_TTL_MS = 30 * 60_000;
const CACHE_MAX = 2000;
const TIMEOUT_MS = 2500;

/** Each engine's OpenSearch suggest endpoint: all answer `[query, [suggestions…]]`. Startpage has none, so DuckDuckGo stands in. */
const UPSTREAMS: Record<string, (q: string) => string> = {
	duckduckgo: q => `https://duckduckgo.com/ac/?q=${q}&type=list`,
	google: q => `https://suggestqueries.google.com/complete/search?client=firefox&q=${q}`,
	bing: q => `https://www.bing.com/osjson.aspx?query=${q}`,
};
UPSTREAMS.startpage = UPSTREAMS.duckduckgo;
// Brave answers every request from Node (any headers, any TLS settings) with 429, as a bot check, and
// curl from the same host with 200: so Google's completions stand in, as DuckDuckGo's do for Startpage.
UPSTREAMS.brave = UPSTREAMS.google;
const TRENDING_RSS_URL = "https://trends.google.com/trending/rss?geo=US";
/** Bing's endpoint answers 204 without a browser's User-Agent. */
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0 Safari/537.36";

const fold = (s: string) => s.normalize("NFKD").toLowerCase().replace(/\s+/g, " ").trim();

const decodeXmlEntities = (s: string) =>
	s
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'");

/** The suggestions in an OpenSearch reply, trimmed, deduped, without the query itself; [] for anything malformed. */
export function parseCompletions(json: unknown, q: string): string[] {
	if (!Array.isArray(json) || !Array.isArray(json[1])) return [];
	const fq = fold(q);
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of json[1] as unknown[]) {
		// DuckDuckGo's default shape is [{ phrase }], its list shape plain strings.
		const text = typeof item === "string" ? item : item && typeof item === "object" && typeof (item as { phrase?: unknown }).phrase === "string" ? (item as { phrase: string }).phrase : "";
		const t = text.replace(/\s+/g, " ").trim();
		const key = fold(t);
		if (!t || key === fq || seen.has(key)) continue;
		seen.add(key);
		out.push(t);
		if (out.length >= MAX_RESULTS) break;
	}
	return out;
}

/** Extracts trending search titles from Google Trends RSS XML. */
export function parseTrendingRss(xml: string): string[] {
	if (!xml || typeof xml !== "string") return [];
	const out: string[] = [];
	const seen = new Set<string>();
	const itemRe = /<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<\/item>/gi;
	let m: RegExpExecArray | null;
	while ((m = itemRe.exec(xml)) !== null) {
		const t = decodeXmlEntities(m[1]).replace(/\s+/g, " ").trim();
		const key = fold(t);
		if (!t || seen.has(key)) continue;
		seen.add(key);
		out.push(t);
		if (out.length >= MAX_TRENDING) break;
	}
	return out;
}

const cache = new Map<string, { at: number; s: string[] }>();
let trendingCache: { at: number; s: string[] } | null = null;

async function fetchUpstream(engine: string, q: string): Promise<string[]> {
	try {
		const res = await fetch(UPSTREAMS[engine](encodeURIComponent(q)), {
			headers: { Accept: "application/json", "User-Agent": USER_AGENT },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (res.ok) return parseCompletions(await res.json(), q);
	} catch {
		// Slow or down: nothing to suggest this time.
	}
	return [];
}

async function complete(engine: string, q: string): Promise<string[]> {
	const key = `${engine}|${fold(q)}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < TTL_MS) return hit.s;
	let s = await fetchUpstream(engine, q);
	// Long natural-language queries (e.g. "How to get ketchup stains") sometimes return empty on DuckDuckGo;
	// fall back to Google's suggest endpoint so sentence completions stay reliable.
	if (s.length === 0 && engine !== "google" && engine !== "brave") {
		s = await fetchUpstream("google", q);
	}
	if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
	cache.set(key, { at: Date.now(), s });
	return s;
}

async function trending(): Promise<string[]> {
	if (trendingCache && Date.now() - trendingCache.at < TRENDING_TTL_MS) return trendingCache.s;
	let s: string[] = [];
	try {
		const res = await fetch(TRENDING_RSS_URL, {
			headers: { Accept: "application/rss+xml, application/xml, text/xml", "User-Agent": USER_AGENT },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (res.ok) s = parseTrendingRss(await res.text());
	} catch {
		// Slow or unreachable: keep previous cache if any, else empty.
		if (trendingCache) return trendingCache.s;
	}
	trendingCache = { at: Date.now(), s };
	return s;
}

export function registerCompleteRoutes(app: Hono<Env>) {
	// GET /api/complete?q=<text>&e=<engine id>  →  { s: string[] }
	app.get("/api/complete", async c => {
		const q = (c.req.query("q") ?? "").replace(/\s+/g, " ").trim();
		const e = c.req.query("e") ?? "duckduckgo";
		if (!q || q.length > MAX_QUERY || !UPSTREAMS[e]) return c.json({ s: [] });
		return c.json({ s: await complete(e, q) });
	});

	// GET /api/complete/trending  →  { s: string[] }
	app.get("/api/complete/trending", async c => {
		return c.json({ s: await trending() });
	});
}

/**
 * Domain link routing (Postgres link_route -> terp.db Redis hash linkroute:v1).
 *
 * Exact wire contract with the OpenResty edge (roles/edge_relay/files/link_routes.lua):
 *   hash linkroute:v1   field = normalized domain (no leading www., lowercase, punycode)
 *                       value = fracital | stomp | abstract | holy
 *                       field __ready = unix seconds of last full sync
 */
import net from "node:net";
import { domainToASCII } from "node:url";
import { Redis } from "ioredis";
import { communityDbReady, communityQuery } from "./db.ts";

export const SITES = ["fracital", "stomp", "abstract", "holy"] as const;
export type Site = (typeof SITES)[number];
export const DEFAULT_SITE: Site = "fracital";
export const SITE_NAMES: Record<Site, string> = {
	fracital: "Fracital",
	stomp: "STomp",
	abstract: "Abstract",
	holy: "Holy Unblocker",
};

export const ROUTE_KEY = "linkroute:v1";
export const ROUTE_TMP_KEY = "linkroute:v1:tmp";
export const READY_FIELD = "__ready";
export const RESYNC_MS = 60_000;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isSite(value: unknown): value is Site {
	return typeof value === "string" && (SITES as readonly string[]).includes(value);
}

/** Normalize a domain or URL into the canonical key stored in link_route and linkroute:v1. */
export function normalizeDomain(raw: string): string | null {
	let s = String(raw || "")
		.trim()
		.toLowerCase();
	if (!s) return null;
	if (/^https?:\/\//i.test(s)) {
		try {
			s = new URL(s).hostname.toLowerCase();
		} catch {
			return null;
		}
	}
	s = s
		.replace(/\/.*$/, "")
		.replace(/:\d+$/, "")
		.replace(/\.+$/, "")
		.replace(/^www\./, "");
	if (!s || net.isIP(s) !== 0) return null;
	const ascii = domainToASCII(s).toLowerCase();
	if (!ascii || ascii.length > 253 || !ascii.includes(".")) return null;
	const labels = ascii.split(".");
	if (labels.some(l => !LABEL.test(l))) return null;
	return ascii;
}

/** Walk a domain and its parent suffixes (most specific first) to find the matching route. */
export function routeFor(routes: ReadonlyMap<string, Site>, rawHost: string): { domain: string; site: Site } | null {
	const host = normalizeDomain(rawHost);
	if (!host) return null;
	const parts = host.split(".");
	for (let i = 0; i <= parts.length - 2; i++) {
		const candidate = parts.slice(i).join(".");
		const site = routes.get(candidate);
		if (site) return { domain: candidate, site };
	}
	return null;
}

export interface LinkRouteRow {
	domain: string;
	site: Site;
	brand: string;
	addedBy: string;
}

export async function loadAllLinkRoutes(): Promise<Map<string, Site>> {
	const { rows } = await communityQuery<{ domain: string; site: string }>("SELECT domain, site FROM link_route");
	const out = new Map<string, Site>();
	for (const r of rows) {
		if (isSite(r.site)) out.set(r.domain, r.site);
	}
	return out;
}

export async function listLinkRoutes(siteFilter?: Site): Promise<LinkRouteRow[]> {
	const { rows } = siteFilter
		? await communityQuery<{ domain: string; site: string; brand: string; added_by: string }>("SELECT domain, site, brand, added_by FROM link_route WHERE site = $1 ORDER BY domain", [siteFilter])
		: await communityQuery<{ domain: string; site: string; brand: string; added_by: string }>("SELECT domain, site, brand, added_by FROM link_route ORDER BY domain");
	return rows.filter(r => isSite(r.site)).map(r => ({ domain: r.domain, site: r.site as Site, brand: r.brand, addedBy: r.added_by }));
}

export async function upsertLinkRoute(domain: string, site: Site, brand: string, addedBy: string): Promise<void> {
	await communityQuery(
		`INSERT INTO link_route (domain, site, brand, added_by, updated_at)
		 VALUES ($1, $2, $3, $4, NOW())
		 ON CONFLICT (domain) DO UPDATE SET site = EXCLUDED.site, updated_at = NOW()`,
		[domain, site, brand, addedBy],
	);
}

export async function removeLinkRoute(domain: string): Promise<boolean> {
	const res = await communityQuery("DELETE FROM link_route WHERE domain = $1", [domain]);
	return (res.rowCount ?? 0) > 0;
}

/** Atomically replaces linkroute:v1 in Redis via linkroute:v1:tmp + RENAME. */
export async function writeFullRouteTable(redis: Redis, routes: ReadonlyMap<string, Site>, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
	const entries: string[] = [READY_FIELD, String(nowSec)];
	for (const [domain, site] of routes) {
		entries.push(domain, site);
	}
	const multi = redis.multi();
	multi.del(ROUTE_TMP_KEY);
	multi.hset(ROUTE_TMP_KEY, ...entries);
	multi.rename(ROUTE_TMP_KEY, ROUTE_KEY);
	await multi.exec();
}

export interface LinkRouteSyncHandle {
	syncNow(): Promise<number>;
	pushRoute(domain: string, site: Site): Promise<void>;
	deleteRoute(domain: string): Promise<void>;
	stop(): void;
}

/** Keeps terp.db's Redis linkroute:v1 in sync with Postgres link_route every 60 s. */
export function startLinkRouteSync(redisUrl: string): LinkRouteSyncHandle | null {
	if (!redisUrl || !communityDbReady()) return null;
	const redis = new Redis(redisUrl, {
		maxRetriesPerRequest: 2,
		enableReadyCheck: true,
		lazyConnect: true,
	});
	redis.on("error", err => {
		console.error("[link-routes] redis error:", err.message);
	});

	let stopped = false;
	const syncNow = async (): Promise<number> => {
		if (stopped) return 0;
		const routes = await loadAllLinkRoutes();
		await writeFullRouteTable(redis, routes);
		return routes.size;
	};

	const runSync = () => {
		void syncNow()
			.then(count => console.log(`[link-routes] synced ${count} domain(s) to ${ROUTE_KEY}`))
			.catch(err => console.error("[link-routes] sync failed:", err instanceof Error ? err.message : err));
	};

	redis.on("ready", runSync);
	void redis.connect().catch(err => console.error("[link-routes] initial redis connect failed:", err instanceof Error ? err.message : err));

	const timer = setInterval(runSync, RESYNC_MS);
	timer.unref();

	return {
		syncNow,
		async pushRoute(domain: string, site: Site) {
			try {
				await redis.hset(ROUTE_KEY, domain, site);
			} catch (err) {
				console.error("[link-routes] hset failed:", err instanceof Error ? err.message : err);
			}
		},
		async deleteRoute(domain: string) {
			try {
				await redis.hdel(ROUTE_KEY, domain);
			} catch (err) {
				console.error("[link-routes] hdel failed:", err instanceof Error ? err.message : err);
			}
		},
		stop() {
			stopped = true;
			clearInterval(timer);
			redis.disconnect();
		},
	};
}

/** In-memory cache of link_route domains used by the /ask TLS certificate validator. */
export class RoutedDomains {
	private routes = new Map<string, Site>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly intervalMs: number;

	constructor(intervalMs = 60_000) {
		this.intervalMs = intervalMs;
	}

	get size(): number {
		return this.routes.size;
	}

	covers(host: string): boolean {
		return routeFor(this.routes, host) !== null;
	}

	async refresh(): Promise<void> {
		if (!communityDbReady()) return;
		this.routes = await loadAllLinkRoutes();
	}

	start(): void {
		void this.refresh().catch(err => console.error("[domains-validator] link_route refresh failed:", err instanceof Error ? err.message : err));
		this.timer = setInterval(() => {
			void this.refresh().catch(err => console.error("[domains-validator] link_route refresh failed:", err instanceof Error ? err.message : err));
		}, this.intervalMs);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}
